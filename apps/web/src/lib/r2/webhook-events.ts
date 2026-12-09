import 'server-only';

import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2ClientReader } from '@kilocode/web-shared/lib/r2/create-client-reader';
import { readServerSecrets } from '@kilocode/web-shared/lib/server-secret';

/** Bounds an upload so it cannot hold the function open after the response. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The bucket holding `{ payload, headers }` of GitHub and GitLab `webhook_events_v2` rows, or
 * undefined when unset, which turns storing them off (local development and tests).
 *
 * Code only writes objects and never deletes them. The bucket's R2 lifecycle rule must delete
 * objects 60 days after upload: it matches the table's 60-day partition retention, and it is the
 * only deletion for the objects of released events and of deleted users. See `apps/web/AGENTS.md`.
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
