import 'server-only';

import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2ClientReader } from '@kilocode/web-shared/lib/r2/create-client-reader';
import { readServerSecrets } from '@kilocode/web-shared/lib/server-secret';

/** Bounds an upload so it cannot hold the function open after the response. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The bucket holding `{ payload, headers }` of GitHub and GitLab `webhook_events_v2` rows, or
 * undefined when unset. Until it is set, the payload and headers are stored in the row instead.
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

/**
 * The bucket is set but its access key is not configured yet: STS does not serve it (`missing` or
 * `not_granted`), or it is unset where secrets come from the environment. Unlike an R2 or STS
 * outage, this lasts until someone provisions the key, so callers store the payload elsewhere.
 */
export class WebhookEventsCredentialsNotConfiguredError extends Error {
  override name = 'WebhookEventsCredentialsNotConfiguredError';
}

/** Read structurally, so the secrets client stays out of this bundle. */
function isUnconfiguredSecret(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'SecretUnavailableError' &&
    'reason' in error &&
    (error.reason === 'missing' || error.reason === 'not_granted')
  );
}

async function webhookEventsCredentials() {
  let accessKeyId: string | undefined;
  let secretAccessKey: string | undefined;
  try {
    // One read, so a rotation never pairs an old key ID with a new secret.
    [accessKeyId, secretAccessKey] = await readServerSecrets([
      'R2_WEBHOOK_EVENTS_ACCESS_KEY_ID',
      'R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY',
    ]);
  } catch (error) {
    if (!isUnconfiguredSecret(error)) throw error;
    throw new WebhookEventsCredentialsNotConfiguredError(
      'The webhook events R2 access key is not served by STS yet',
      { cause: error }
    );
  }
  if (!accessKeyId) {
    throw new WebhookEventsCredentialsNotConfiguredError(
      'R2_WEBHOOK_EVENTS_ACCESS_KEY_ID environment variable is required'
    );
  }
  if (!secretAccessKey) {
    throw new WebhookEventsCredentialsNotConfiguredError(
      'R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY environment variable is required'
    );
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
