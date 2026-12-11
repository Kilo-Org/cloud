import { describe, expect, test, beforeAll, beforeEach, afterEach } from '@jest/globals';
import { randomUUID } from 'crypto';
import { inArray } from 'drizzle-orm';
import { microdollar_usage, microdollar_usage_metadata, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { FakeR2ClientModule } from '@kilocode/web-shared/tests/helpers/fake-r2.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getRequestLogDetails, readRequestLogMetadata } from './request-log-queries';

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

function archive(body: string, usageId = USAGE_ID) {
  fakeR2.objects.set(`test-provider-metadata/${usageId}.json`, body);
}

function useMetadataBucket() {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'test-metadata-account',
    R2_AI_PROVIDER_METADATA_BUCKET_NAME: 'test-provider-metadata',
    R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID: 'test-metadata-access-key',
    R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY: 'test-metadata-secret-key',
  });
}

describe('readRequestLogMetadata', () => {
  beforeEach(() => {
    useMetadataBucket();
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
        kilo: { upstream_id: 'gen-upstream' },
      })
    );

    await expect(readRequestLogMetadata(USAGE_ID)).resolves.toEqual({ status: 'not-found' });
  });

  test('returns not-found when no object exists', async () => {
    await expect(readRequestLogMetadata(USAGE_ID)).resolves.toEqual({ status: 'not-found' });
  });

  test('returns the routing of a routing record without exposing the upstream id', async () => {
    archive(JSON.stringify({ ...routingRecord, kilo: { upstream_id: 'gen-upstream' } }));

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

describe('getRequestLogDetails upstream_id', () => {
  let user: User;
  const usageIds: string[] = [];

  beforeAll(async () => {
    user = await insertTestUser({ google_user_name: 'Request Log Upstream Id User' });
  });

  beforeEach(() => {
    useMetadataBucket();
    jest.spyOn(console, 'debug').mockImplementation(() => {});
    fakeR2.objects.clear();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (usageIds.length === 0) return;
    await db
      .delete(microdollar_usage_metadata)
      .where(inArray(microdollar_usage_metadata.id, usageIds));
    await db.delete(microdollar_usage).where(inArray(microdollar_usage.id, usageIds));
    usageIds.length = 0;
  });

  async function insertRequest(provider: string, isUserByok: boolean | null) {
    const id = randomUUID();
    usageIds.push(id);
    await db.insert(microdollar_usage).values({
      id,
      kilo_user_id: user.id,
      organization_id: null,
      cost: 1000,
      input_tokens: 100,
      output_tokens: 50,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      provider,
      model: 'anthropic/claude-sonnet-4.6',
      requested_model: 'anthropic/claude-sonnet-4.6',
      inference_provider: 'anthropic',
    });
    if (isUserByok !== null) {
      await db
        .insert(microdollar_usage_metadata)
        .values({ id, message_id: `msg-${id}`, is_user_byok: isUserByok });
    }
    return id;
  }

  function archiveUpstreamId(usageId: string, upstreamId = 'gen-upstream') {
    archive(
      JSON.stringify({
        schema_version: 1,
        usage_id: usageId,
        created_at: '2026-12-10T12:00:00.000Z',
        kilo: { upstream_id: upstreamId, vercel_request_id: 'fra1::sfo1::request-id' },
      }),
      usageId
    );
  }

  async function upstreamIdOf(usageId: string) {
    const details = await getRequestLogDetails({ kind: 'personal', kiloUserId: user.id }, usageId);
    expect(details).not.toBeNull();
    return details?.upstream_id;
  }

  test.each(['direct-byok', 'openrouter'])(
    'returns the upstream id of a user BYOK request on provider %s',
    async provider => {
      const id = await insertRequest(provider, true);
      archiveUpstreamId(id);

      await expect(upstreamIdOf(id)).resolves.toBe('gen-upstream');
    }
  );

  test('reads the upstream id from a routing record, which still yields its routing', async () => {
    const id = await insertRequest('direct-byok', true);
    archive(
      JSON.stringify({
        ...routingRecord,
        usage_id: id,
        kilo: { upstream_id: 'gen-routing', vercel_request_id: 'fra1::sfo1::request-id' },
      }),
      id
    );

    const details = await getRequestLogDetails({ kind: 'personal', kiloUserId: user.id }, id);

    expect(details?.upstream_id).toBe('gen-routing');
    expect(details?.metadata).toMatchObject({ status: 'available' });
  });

  test('reads the upstream id from a standalone record, which has no routing', async () => {
    const id = await insertRequest('direct-byok', true);
    archiveUpstreamId(id, 'gen-standalone');

    const details = await getRequestLogDetails({ kind: 'personal', kiloUserId: user.id }, id);

    expect(details?.upstream_id).toBe('gen-standalone');
    expect(details?.metadata).toEqual({ status: 'not-found' });
  });

  test.each([
    ['BYOK through vercel', 'vercel', true],
    ['an openai-chatgpt subscription', 'openai-chatgpt', true],
    ['a claude-billing subscription', 'claude-billing', true],
    ['a request that is not BYOK', 'openrouter', false],
    ['a request without metadata', 'openrouter', null],
  ])('returns no upstream id for %s', async (_name, provider, isUserByok) => {
    const id = await insertRequest(provider, isUserByok);
    archiveUpstreamId(id);

    await expect(upstreamIdOf(id)).resolves.toBeNull();
  });

  test('returns no upstream id when no object was archived', async () => {
    const id = await insertRequest('direct-byok', true);

    await expect(upstreamIdOf(id)).resolves.toBeNull();
  });

  test('returns no upstream id when the bucket is not configured', async () => {
    delete process.env.R2_AI_PROVIDER_METADATA_BUCKET_NAME;
    const id = await insertRequest('direct-byok', true);
    archiveUpstreamId(id);

    await expect(upstreamIdOf(id)).resolves.toBeNull();
  });

  test.each([
    ['a routing record of a request that is not BYOK', 'vercel', false, true],
    ['a standalone record', 'direct-byok', true, false],
  ])('returns the gateway region from %s', async (_name, provider, isUserByok, routing) => {
    const id = await insertRequest(provider, isUserByok);
    archive(
      JSON.stringify(
        routing
          ? { ...routingRecord, usage_id: id, kilo: { vercel_region: 'sfo1' } }
          : {
              schema_version: 1,
              usage_id: id,
              created_at: '2026-12-10T12:00:00.000Z',
              kilo: { upstream_id: 'gen-upstream', vercel_region: 'sfo1' },
            }
      ),
      id
    );

    const details = await getRequestLogDetails({ kind: 'personal', kiloUserId: user.id }, id);

    expect(details?.gateway_region).toBe('sfo1');
  });

  test('returns no gateway region when none was archived', async () => {
    const id = await insertRequest('direct-byok', true);
    archiveUpstreamId(id);

    const details = await getRequestLogDetails({ kind: 'personal', kiloUserId: user.id }, id);

    expect(details?.gateway_region).toBeNull();
  });

  test('returns no upstream id for a record that holds only the Vercel request id', async () => {
    const id = await insertRequest('direct-byok', true);
    archive(
      JSON.stringify({
        ...routingRecord,
        usage_id: id,
        kilo: { vercel_request_id: 'fra1::sfo1::request-id' },
      }),
      id
    );

    await expect(upstreamIdOf(id)).resolves.toBeNull();
  });
});
