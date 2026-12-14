import { UpstreamIdRecordSchema } from '@kilocode/web-shared/lib/r2/upstream-id';
import type { FakeR2Client } from '@kilocode/web-shared/tests/helpers/fake-r2.helper';

export const UPSTREAM_ID_BUCKET = 'test-upstream-id';

/** The usage id format `createUsageId` mints: a UUIDv7. */
export const USAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Environment that switches the AI provider metadata bucket on, for `jest.replaceProperty`. */
export function upstreamIdArchiveEnv(): Record<string, string> {
  return {
    R2_ACCOUNT_ID: 'test-upstream-id-account',
    R2_AI_PROVIDER_METADATA_BUCKET_NAME: UPSTREAM_ID_BUCKET,
    R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID: 'test-upstream-id-access-key',
    R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY: 'test-upstream-id-secret-key',
  };
}

/** The upstream id record archived for a usage id, or undefined when none was uploaded. */
export function archivedUpstreamIdRecord(fakeR2: FakeR2Client, usageId: string) {
  const body = fakeR2.objects.get(`${UPSTREAM_ID_BUCKET}/${usageId}.json`);
  return body === undefined ? undefined : UpstreamIdRecordSchema.parse(JSON.parse(body));
}

/** Runs the function callbacks registered with a mocked `after()`, as the runtime does after the response. */
export async function runAfterCallbacks(calls: Array<[(() => unknown) | PromiseLike<unknown>]>) {
  for (const [work] of calls) {
    if (typeof work === 'function') await work();
  }
}
