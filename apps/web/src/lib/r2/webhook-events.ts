import 'server-only';

import { DeleteObjectsCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2ClientReader } from '@kilocode/web-shared/lib/r2/create-client-reader';
import { readServerSecrets } from '@kilocode/web-shared/lib/server-secret';

/** DeleteObjects accepts at most this many keys per request. */
const DELETE_OBJECTS_MAX_KEYS = 1000;
/** User deletion awaits these requests while it holds row locks, so each is bounded. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The bucket holding `{ payload, headers }` of GitHub and GitLab `webhook_events_v2` rows, or
 * undefined when unset, which turns storing them off (local development and tests). Its lifecycle
 * rule deletes objects 60 days after upload, matching the table's partition retention, so code only
 * deletes the objects of released events and deleted users. Deletion uses the same setting, so it
 * must stay set to the same bucket for 60 days after the last upload.
 */
export function webhookEventsBucketName(): string | undefined {
  return getEnvVariable('R2_WEBHOOK_EVENTS_BUCKET_NAME') || undefined;
}

/** `YYYY/MM/DD/<id>.json`, using the UTC date of the row's `created_at`. */
export function webhookEventObjectKey({
  id,
  createdAt,
}: {
  id: string;
  createdAt: string;
}): string {
  const date = new Date(createdAt).toISOString().slice(0, 10).replaceAll('-', '/');
  return `${date}/${id}.json`;
}

async function webhookEventsCredentials() {
  // One read, so a rotation never pairs an old key ID with a new secret.
  const [accessKeyId, secretAccessKey] = await readServerSecrets([
    'R2_WEBHOOK_EVENTS_ACCESS_KEY_ID',
    'R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY',
  ]);
  if (!accessKeyId) {
    throw new Error('R2_WEBHOOK_EVENTS_ACCESS_KEY_ID environment variable is required');
  }
  if (!secretAccessKey) {
    throw new Error('R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY environment variable is required');
  }
  return { accessKeyId, secretAccessKey };
}

const getWebhookEventsClient = createR2ClientReader(webhookEventsCredentials);

function requireBucketName(): string {
  const bucket = webhookEventsBucketName();
  if (!bucket) {
    throw new Error('R2_WEBHOOK_EVENTS_BUCKET_NAME environment variable is required');
  }
  return bucket;
}

export async function putWebhookEventObject(key: string, body: string): Promise<void> {
  const bucket = requireBucketName();
  const client = await getWebhookEventsClient();
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: 'application/json; charset=utf-8',
    }),
    { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
  );
}

/** Thrown when R2 did not confirm the deletion of every requested object. */
export class WebhookEventObjectsDeleteError extends Error {
  override name = 'WebhookEventObjectsDeleteError';
}

/** Deletes the objects, ignoring missing keys. Does nothing when the bucket is not configured. */
export async function deleteWebhookEventObjects(keys: readonly string[]): Promise<void> {
  const bucket = webhookEventsBucketName();
  if (!bucket || keys.length === 0) return;
  try {
    await deleteInBatches(bucket, keys);
  } catch (error) {
    if (error instanceof WebhookEventObjectsDeleteError) throw error;
    throw new WebhookEventObjectsDeleteError('Failed to delete webhook event objects', {
      cause: error,
    });
  }
}

async function deleteInBatches(bucket: string, keys: readonly string[]): Promise<void> {
  const client = await getWebhookEventsClient();
  for (let start = 0; start < keys.length; start += DELETE_OBJECTS_MAX_KEYS) {
    const result = await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: keys.slice(start, start + DELETE_OBJECTS_MAX_KEYS).map(Key => ({ Key })),
          Quiet: true,
        },
      }),
      { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
    );
    // DeleteObjects answers 200 even when some keys failed; it lists those in Errors.
    const failed = result.Errors ?? [];
    if (failed.length > 0) {
      throw new WebhookEventObjectsDeleteError(
        `Failed to delete ${failed.length} webhook event object(s): ${failed[0]?.Code ?? 'unknown'}`
      );
    }
  }
}
