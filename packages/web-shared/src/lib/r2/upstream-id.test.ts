import { after } from 'next/server';
import { KiloRoutingDecisionRecordSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import {
  createUpstreamIdArchive,
  archivedKiloFacts,
  isUpstreamIdRecord,
  UpstreamIdRecordSchema,
} from '@kilocode/web-shared/lib/r2/upstream-id';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { FakeR2ClientModule } from '@kilocode/web-shared/tests/helpers/fake-r2.helper';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({ errorExceptInTest: jest.fn() }));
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
const mockedAfter = jest.mocked(after);

const USAGE_ID = '7d4a3c4e-8f1b-4f63-9a0e-2b8f6f1d5c21';
const VERCEL_REQUEST_ID = 'fra1::sfo1::abcde-1765411200000-0123456789ab';
const OBJECT_KEY = `test-provider-metadata/${USAGE_ID}.json`;

async function runScheduledUpload() {
  const callback = mockedAfter.mock.calls[0]?.[0];
  if (typeof callback !== 'function') throw new Error('Expected an after callback');
  await callback();
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'test-metadata-account',
    R2_AI_PROVIDER_METADATA_BUCKET_NAME: 'test-provider-metadata',
    R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID: 'test-metadata-access-key',
    R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY: 'test-metadata-secret-key',
  });
  mockedAfter.mockReset();
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  jest.mocked(errorExceptInTest).mockClear();
  fakeR2.objects.clear();
  jest.spyOn(fakeR2, 'send');
});

afterEach(() => jest.restoreAllMocks());

describe('createUpstreamIdArchive', () => {
  test('archives the upstream id at <usageId>.json after the response', async () => {
    const capture = createUpstreamIdArchive(USAGE_ID, null);
    expect(capture).toBeDefined();
    expect(mockedAfter).toHaveBeenCalledTimes(1);
    expect(fakeR2.send).not.toHaveBeenCalled();

    capture?.captureUpstreamId('gen-upstream');
    await runScheduledUpload();

    expect([...fakeR2.objects.keys()]).toEqual([OBJECT_KEY]);
    expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '')).toEqual({
      schema_version: 1,
      usage_id: USAGE_ID,
      created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      kilo: { upstream_id: 'gen-upstream' },
    });
    expect(fakeR2.credentials).toEqual({
      accessKeyId: 'test-metadata-access-key',
      secretAccessKey: 'test-metadata-secret-key',
    });
  });

  describe('fallback from usage accounting', () => {
    test('is archived when nothing else captured an id', async () => {
      const capture = createUpstreamIdArchive(USAGE_ID, null);
      capture?.captureUpstreamIdFallback(Promise.resolve('gen-from-accounting'));

      await runScheduledUpload();

      expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '')).toMatchObject({
        usage_id: USAGE_ID,
        kilo: { upstream_id: 'gen-from-accounting' },
      });
    });

    test('is awaited at upload time, after the response', async () => {
      const capture = createUpstreamIdArchive(USAGE_ID, null);
      const { promise, resolve } = Promise.withResolvers<string>();
      capture?.captureUpstreamIdFallback(promise);
      const upload = runScheduledUpload();
      resolve('gen-late');
      await upload;

      expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '').kilo.upstream_id).toBe('gen-late');
    });

    test('yields to an id the rewrite captures while the fallback is pending', async () => {
      const capture = createUpstreamIdArchive(USAGE_ID, null);
      const { promise, resolve } = Promise.withResolvers<string>();
      capture?.captureUpstreamIdFallback(promise);
      const upload = runScheduledUpload();
      await new Promise(done => setImmediate(done));
      capture?.captureUpstreamId('gen-from-rewrite');
      resolve('gen-from-accounting');
      await upload;

      expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '').kilo.upstream_id).toBe(
        'gen-from-rewrite'
      );
    });

    test('yields to an id the rewrite captured, without being awaited', async () => {
      const capture = createUpstreamIdArchive(USAGE_ID, null);
      capture?.captureUpstreamId('gen-from-rewrite');
      // A fallback that never settles would hang the upload if it were awaited.
      capture?.captureUpstreamIdFallback(new Promise(() => {}));

      await runScheduledUpload();

      expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '').kilo.upstream_id).toBe(
        'gen-from-rewrite'
      );
    });

    test.each([
      ['rejects', () => Promise.reject(new Error('gen-secret-id'))],
      ['has no id', () => Promise.resolve(undefined)],
      ['has a null id', () => Promise.resolve(null)],
    ])('uploads nothing when it %s', async (_name, fallback) => {
      const capture = createUpstreamIdArchive(USAGE_ID, null);
      capture?.captureUpstreamIdFallback(fallback());

      await runScheduledUpload();

      expect(fakeR2.send).not.toHaveBeenCalled();
      expect(errorExceptInTest).not.toHaveBeenCalled();
    });

    test('a rejection nobody reads is not an unhandled rejection', async () => {
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      const capture = createUpstreamIdArchive(USAGE_ID, null);
      capture?.captureUpstreamId('gen-from-rewrite');
      capture?.captureUpstreamIdFallback(Promise.reject(new Error('boom')));
      await runScheduledUpload();
      await new Promise(resolve => setImmediate(resolve));
      process.off('unhandledRejection', unhandled);

      expect(unhandled).not.toHaveBeenCalled();
    });
  });

  test('archives the Vercel request id next to the upstream id', async () => {
    const capture = createUpstreamIdArchive(USAGE_ID, VERCEL_REQUEST_ID);
    capture?.captureUpstreamId('gen-upstream');
    await runScheduledUpload();

    expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '').kilo).toEqual({
      upstream_id: 'gen-upstream',
      vercel_request_id: VERCEL_REQUEST_ID,
    });
  });

  test('archives the function region next to the upstream id', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, VERCEL_REGION: 'fra1' });
    const capture = createUpstreamIdArchive(USAGE_ID, VERCEL_REQUEST_ID);
    capture?.captureUpstreamId('gen-upstream');
    await runScheduledUpload();

    expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '').kilo).toEqual({
      upstream_id: 'gen-upstream',
      vercel_request_id: VERCEL_REQUEST_ID,
      vercel_region: 'fra1',
    });
  });

  test('omits the Vercel request id when the request had none', async () => {
    const capture = createUpstreamIdArchive(USAGE_ID, null);
    capture?.captureUpstreamId('gen-upstream');
    await runScheduledUpload();

    expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '').kilo).toEqual({
      upstream_id: 'gen-upstream',
    });
  });

  test('archives nothing without an upstream id, even with a Vercel request id', async () => {
    createUpstreamIdArchive(USAGE_ID, VERCEL_REQUEST_ID);
    await runScheduledUpload();

    expect(fakeR2.objects.size).toBe(0);
  });

  test('archives a record that parses with the schema', async () => {
    const capture = createUpstreamIdArchive(USAGE_ID, null);
    capture?.captureUpstreamId('gen-upstream');
    await runScheduledUpload();

    expect(
      UpstreamIdRecordSchema.parse(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? ''))
    ).toMatchObject({ usage_id: USAGE_ID, kilo: { upstream_id: 'gen-upstream' } });
  });

  test('keeps the first upstream id', async () => {
    const capture = createUpstreamIdArchive(USAGE_ID, null);
    capture?.captureUpstreamId('gen-first');
    capture?.captureUpstreamId('gen-second');
    await runScheduledUpload();

    expect(fakeR2.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '').kilo.upstream_id).toBe('gen-first');
  });

  test('reads the upstream id at upload time', async () => {
    const capture = createUpstreamIdArchive(USAGE_ID, null);
    const upload = runScheduledUpload();
    capture?.captureUpstreamId('gen-late');
    await upload;

    expect(JSON.parse(fakeR2.objects.get(OBJECT_KEY) ?? '').kilo.upstream_id).toBe('gen-late');
  });

  test('uploads nothing when no upstream id was captured', async () => {
    createUpstreamIdArchive(USAGE_ID, null);
    await runScheduledUpload();

    expect(fakeR2.send).not.toHaveBeenCalled();
    expect(fakeR2.objects.size).toBe(0);
    expect(errorExceptInTest).not.toHaveBeenCalled();
  });

  test.each([
    'R2_ACCOUNT_ID',
    'R2_AI_PROVIDER_METADATA_BUCKET_NAME',
    'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
    'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
  ])('returns undefined without scheduling when %s is not configured', name => {
    delete process.env[name];

    expect(createUpstreamIdArchive(USAGE_ID, null)).toBeUndefined();
    expect(mockedAfter).not.toHaveBeenCalled();
    expect(fakeR2.send).not.toHaveBeenCalled();
  });

  test('logs a failing PutObject without the upstream id or credentials and does not throw', async () => {
    jest.spyOn(fakeR2, 'send').mockRejectedValue(new Error('sensitive upstream error text'));
    const capture = createUpstreamIdArchive(USAGE_ID, null);
    capture?.captureUpstreamId('gen-secret-upstream-id');

    await expect(runScheduledUpload()).resolves.toBeUndefined();

    expect(errorExceptInTest).toHaveBeenCalledWith('[upstream-id] failed to archive metadata', {
      usageId: USAGE_ID,
      bucket: 'test-provider-metadata',
      stage: 'upload',
      errorType: 'Error',
    });
    expect(JSON.stringify(jest.mocked(errorExceptInTest).mock.calls)).not.toMatch(
      /gen-secret-upstream-id|sensitive upstream|test-metadata-secret-key|test-metadata-access-key/
    );
  });

  test('reports a scheduling failure without throwing', () => {
    mockedAfter.mockImplementation(() => {
      throw new Error('after unavailable');
    });

    expect(() => createUpstreamIdArchive(USAGE_ID, null)).not.toThrow();
    expect(errorExceptInTest).toHaveBeenCalledWith(
      '[upstream-id] failed to archive metadata',
      expect.objectContaining({ usageId: USAGE_ID, stage: 'registration' })
    );
  });
});

describe('isUpstreamIdRecord', () => {
  const record = {
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: '2026-12-10T12:00:00.000Z',
    kilo: { upstream_id: 'gen-upstream' },
  };

  test('is true for an upstream id record', () => {
    expect(isUpstreamIdRecord(JSON.stringify(record))).toBe(true);
  });

  test('is false for a routing decision record, with or without an upstream id', () => {
    const routing = {
      schema_version: 1,
      usage_id: USAGE_ID,
      created_at: '2026-12-10T12:00:00.000Z',
      requested_model: 'moonshotai/kimi-k2.6',
      api_kind: 'chat_completions',
      owner_type: 'user',
      steps: [],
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

    for (const body of [routing, { ...routing, kilo: { upstream_id: 'gen-upstream' } }]) {
      expect(KiloRoutingDecisionRecordSchema.safeParse(body).success).toBe(true);
      expect(isUpstreamIdRecord(JSON.stringify(body))).toBe(false);
    }
  });

  test.each([
    ['invalid JSON', '{not json'],
    ['an empty body', ''],
    ['a JSON array', '[]'],
    ['a missing kilo object', JSON.stringify({ ...record, kilo: undefined })],
    ['a missing upstream id', JSON.stringify({ ...record, kilo: {} })],
    [
      'a top-level upstream id only',
      JSON.stringify({ ...record, kilo: undefined, upstream_id: 'gen-upstream' }),
    ],
    ['a non-UUID usage id', JSON.stringify({ ...record, usage_id: 'not-a-uuid' })],
    ['an unknown schema version', JSON.stringify({ ...record, schema_version: 2 })],
  ])('is false for %s', (_name, body) => {
    expect(isUpstreamIdRecord(body)).toBe(false);
  });
});

describe('archivedKiloFacts', () => {
  const routing = {
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: '2026-12-10T12:00:00.000Z',
    requested_model: 'moonshotai/kimi-k2.6',
  };
  const standalone = {
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: '2026-12-10T12:00:00.000Z',
  };

  test('reads the facts of a routing record', () => {
    const kilo = {
      upstream_id: 'gen-routing',
      vercel_request_id: 'fra1::a',
      vercel_region: 'fra1',
      routing_candidates: [
        {
          model: 'example/model',
          variant: null,
          accuracy: 0.9,
          avgCostUsd: 0.01,
          estimatedRequestCostUsd: null,
        },
      ],
    };
    expect(archivedKiloFacts(JSON.stringify({ ...routing, kilo }))).toEqual(kilo);
  });

  test('keeps the upstream id and region when the Auto ranking is malformed', () => {
    const kilo = { upstream_id: 'gen-routing', vercel_region: 'sfo1', routing_candidates: [{}] };
    const facts = archivedKiloFacts(JSON.stringify({ ...routing, kilo }));
    expect(facts).toEqual({ upstream_id: 'gen-routing', vercel_region: 'sfo1' });
  });

  test('reads the facts of a standalone record', () => {
    const kilo = { upstream_id: 'gen-standalone', vercel_region: 'sfo1' };
    expect(archivedKiloFacts(JSON.stringify({ ...standalone, kilo }))).toEqual(kilo);
  });

  test.each([
    ['invalid JSON', '{not json'],
    ['an empty body', ''],
    ['a record without kilo', JSON.stringify(routing)],
    ['a top-level upstream id', JSON.stringify({ ...routing, upstream_id: 'gen-old' })],
    ['a non-string upstream id', JSON.stringify({ ...routing, kilo: { upstream_id: 1 } })],
    ['a non-string region', JSON.stringify({ ...routing, kilo: { vercel_region: 1 } })],
  ])('is null for %s', (_name, body) => {
    expect(archivedKiloFacts(body)).toBeNull();
  });
});
