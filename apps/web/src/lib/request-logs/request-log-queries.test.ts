import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import type { FakeR2ClientModule } from '@kilocode/web-shared/tests/helpers/fake-r2.helper';
import { readRequestLogMetadata } from './request-log-queries';

jest.mock('@kilocode/web-shared/lib/r2/create-client', () =>
  jest
    .requireActual<{
      createFakeR2ClientModule: () => FakeR2ClientModule;
    }>('@kilocode/web-shared/tests/helpers/fake-r2.helper')
    .createFakeR2ClientModule()
);

const { fakeR2 } = jest.requireMock<FakeR2ClientModule>(
  '@kilocode/web-shared/lib/r2/create-client'
);

const USAGE_ID = '7d4a3c4e-8f1b-4f63-9a0e-2b8f6f1d5c21';

const routingRecord = {
  schema_version: 1,
  usage_id: USAGE_ID,
  created_at: '2026-12-10T12:00:00.000Z',
  requested_model: 'moonshotai/kimi-k2.6',
  api_kind: 'chat_completions',
  owner_type: 'user',
  steps: [{ step: 'custom-llm', outcome: 'skipped', reason: 'no-match' }],
  byok_candidates: [],
  result: {
    kind: 'provider',
    route: 'kilo',
    provider_type: 'vercel',
    byok_provider_ids: [],
    payer: 'kilo',
    is_free: false,
  },
};

function archive(body: string) {
  fakeR2.objects.set(`test-provider-metadata/${USAGE_ID}.json`, body);
}

describe('readRequestLogMetadata', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      R2_ACCOUNT_ID: 'test-metadata-account',
      R2_AI_PROVIDER_METADATA_BUCKET_NAME: 'test-provider-metadata',
      R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID: 'test-metadata-access-key',
      R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY: 'test-metadata-secret-key',
    });
    jest.spyOn(console, 'debug').mockImplementation(() => {});
    fakeR2.objects.clear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('returns not-found for an object that holds only the upstream id', async () => {
    archive(
      JSON.stringify({
        schema_version: 1,
        usage_id: USAGE_ID,
        created_at: '2026-12-10T12:00:00.000Z',
        upstream_id: 'gen-upstream',
      })
    );

    await expect(readRequestLogMetadata(USAGE_ID)).resolves.toEqual({ status: 'not-found' });
  });

  test('returns not-found when no object exists', async () => {
    await expect(readRequestLogMetadata(USAGE_ID)).resolves.toEqual({ status: 'not-found' });
  });

  test('returns the routing of a routing record without exposing the upstream id', async () => {
    archive(JSON.stringify({ ...routingRecord, upstream_id: 'gen-upstream' }));

    const metadata = await readRequestLogMetadata(USAGE_ID);

    expect(metadata).toMatchObject({
      status: 'available',
      routing: { requested_model: 'moonshotai/kimi-k2.6', api_kind: 'chat_completions' },
    });
    expect(JSON.stringify(metadata)).not.toContain('gen-upstream');
  });

  test('returns unreadable for an object that is not JSON', async () => {
    archive('{not json');

    await expect(readRequestLogMetadata(USAGE_ID)).resolves.toEqual({ status: 'unreadable' });
  });
});
