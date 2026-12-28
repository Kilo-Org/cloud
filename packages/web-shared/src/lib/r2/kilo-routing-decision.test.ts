import { after } from 'next/server';
import { PutObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import {
  KiloRoutingDecisionRecordSchema,
  type RouteFailoverAttempt,
  type ProviderRoutingDecision,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import type {
  EnkryptGuardrailReport,
  EnkryptOutputGuardrailReport,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import { invalidateAiProviderMetadataBucketCache } from '@kilocode/web-shared/lib/r2/ai-provider-metadata-bucket';
import { createAiProviderMetadataCapture } from '@kilocode/web-shared/lib/r2/kilo-routing-decision';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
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

const decision: ProviderRoutingDecision = {
  requested_model: 'moonshotai/kimi-k2.6',
  api_kind: 'chat_completions',
  owner_type: 'user',
  steps: [
    { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
    {
      step: 'kilo',
      outcome: 'selected',
      gateway: 'vercel',
      bounded_spending: false,
      kilo_ignored_providers: [],
    },
  ],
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

async function runScheduledUpload(index = 0) {
  const callback = mockedAfter.mock.calls[index]?.[0];
  if (typeof callback !== 'function') throw new Error('Expected an after callback');
  await callback();
}

function archivedRecord() {
  return KiloRoutingDecisionRecordSchema.parse(
    JSON.parse(fakeR2.objects.get(`test-provider-metadata/${USAGE_ID}.json`) ?? '')
  );
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'test-metadata-account',
    R2_AI_PROVIDER_METADATA_BUCKET_NAME: 'test-provider-metadata',
    R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID: 'test-metadata-access-key',
    R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY: 'test-metadata-secret-key',
    DEBUG_AI_PROVIDER_METADATA_ARCHIVE: 'true',
  });
  invalidateAiProviderMetadataBucketCache();
  mockedAfter.mockReset();
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  jest.mocked(errorExceptInTest).mockClear();
  fakeR2.objects.clear();
  jest.spyOn(fakeR2, 'send');
});

afterEach(() => {
  invalidateAiProviderMetadataBucketCache();
  jest.restoreAllMocks();
});

test.each([
  'R2_ACCOUNT_ID',
  'R2_AI_PROVIDER_METADATA_BUCKET_NAME',
  'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
  'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
])('does not capture without %s', name => {
  delete process.env[name];
  expect(createAiProviderMetadataCapture(USAGE_ID, null)).toBeUndefined();
  expect(mockedAfter).not.toHaveBeenCalled();
  expect(fakeR2.send).not.toHaveBeenCalled();
  expect(console.debug).toHaveBeenCalledTimes(1);
  expect(console.debug).toHaveBeenCalledWith(
    '[kilo-routing-decision] capture disabled: missing configuration',
    {
      accountConfigured: name !== 'R2_ACCOUNT_ID',
      bucketConfigured: name !== 'R2_AI_PROVIDER_METADATA_BUCKET_NAME',
      accessKeyIdConfigured: name !== 'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
      secretAccessKeyConfigured: name !== 'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
    }
  );
});

test('reports a blank selected STS access key at upload time without uploading', async () => {
  delete process.env.R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY;
  const read: ServerSecretRead = async () => '';
  read.fromSts = () => true;
  installServerSecretRead(read);
  try {
    const capture = createAiProviderMetadataCapture(USAGE_ID, null);
    expect(capture).toBeDefined();
    capture?.captureRoutingDecision(decision);
    expect(mockedAfter).toHaveBeenCalledTimes(1);

    await runScheduledUpload();
  } finally {
    globalThis.__kilocodeServerSecretRead = undefined;
  }

  expect(fakeR2.send).not.toHaveBeenCalled();
  expect(errorExceptInTest).toHaveBeenCalledTimes(1);
  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] failed to archive metadata',
    expect.objectContaining({ stage: 'upload', errorType: 'SecretUnavailableError' })
  );
});

test('reports a failed key read as an upload failure without uploading', async () => {
  installServerSecretRead(async () => {
    throw new Error('STS unavailable');
  });
  try {
    createAiProviderMetadataCapture(USAGE_ID, null)?.captureRoutingDecision(decision);
    await runScheduledUpload();
  } finally {
    globalThis.__kilocodeServerSecretRead = undefined;
  }

  expect(fakeR2.send).not.toHaveBeenCalled();
  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] failed to archive metadata',
    expect.objectContaining({ stage: 'upload', errorType: 'Error' })
  );
});

test('uploads a route-only decision after the response, keyed by the usage id', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  expect(mockedAfter).not.toHaveBeenCalled();
  capture?.captureRoutingDecision(decision);
  expect(mockedAfter).toHaveBeenCalledTimes(1);
  expect(fakeR2.objects.size).toBe(0);
  expect(fakeR2.send).not.toHaveBeenCalled();
  expect(console.debug).toHaveBeenLastCalledWith('[kilo-routing-decision] scheduling archive', {
    usageId: USAGE_ID,
    bucket: 'test-provider-metadata',
  });

  await runScheduledUpload();

  expect(fakeR2.credentials).toEqual({
    accessKeyId: 'test-metadata-access-key',
    secretAccessKey: 'test-metadata-secret-key',
  });
  expect([...fakeR2.objects.keys()]).toEqual([`test-provider-metadata/${USAGE_ID}.json`]);
  expect(archivedRecord()).toEqual({
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    ...decision,
  });
  expect(console.debug).toHaveBeenLastCalledWith('[kilo-routing-decision] archived metadata', {
    usageId: USAGE_ID,
    bucket: 'test-provider-metadata',
  });
});

test('signs each upload with the cached key pair and picks up a rotation after invalidation', async () => {
  let accessKeyId = 'first-sts-key-id';
  const many = jest.fn(async () => [accessKeyId, 'sts-secret']);
  const read: ServerSecretRead = async () => 'sts-secret';
  read.fromSts = () => true;
  read.many = many;
  installServerSecretRead(read);
  try {
    createAiProviderMetadataCapture(USAGE_ID, null)?.captureRoutingDecision(decision);
    await runScheduledUpload(0);
    createAiProviderMetadataCapture(`${USAGE_ID}-cached`, null)?.captureRoutingDecision(decision);
    await runScheduledUpload(1);
    expect(many).toHaveBeenCalledTimes(1);
    expect(fakeR2.credentials).toEqual({
      accessKeyId: 'first-sts-key-id',
      secretAccessKey: 'sts-secret',
    });

    // One capture schedules one archive, so the rotation is observed on a later capture.
    accessKeyId = 'rotated-sts-key-id';
    invalidateAiProviderMetadataBucketCache();
    createAiProviderMetadataCapture(`${USAGE_ID}-rotated`, null)?.captureRoutingDecision(decision);
    await runScheduledUpload(2);
    expect(many).toHaveBeenCalledTimes(2);
    expect(fakeR2.credentials).toEqual({
      accessKeyId: 'rotated-sts-key-id',
      secretAccessKey: 'sts-secret',
    });
  } finally {
    globalThis.__kilocodeServerSecretRead = undefined;
  }
});

test('combines full metadata fidelity and routing fields in exactly one PutObject', async () => {
  const metadata = {
    gateway: {
      generationId: 'vercel-generation-123',
      routing: {
        modelAttempts: [
          {
            providerAttempts: [
              { provider: 'openai', success: false, error: { code: 'rate_limit' }, duration: 250 },
              { provider: 'amazon-bedrock', success: true, duration: 600 },
            ],
          },
        ],
      },
      additionalField: { retained: true },
    },
    upstream: { additionalField: 'retained', array: [null, false, 4, 'unknown'] },
  };
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureRoutingDecision({ ...decision, requested_model: 'ignored-repeat' });
  capture?.captureVercelMetadata({ provider_metadata: { superseded: true } });
  capture?.captureVercelMetadata({ providerMetadata: metadata });
  capture?.captureVercelMetadata({ choices: [] });
  expect(mockedAfter).toHaveBeenCalledTimes(1);
  expect(fakeR2.send).not.toHaveBeenCalled();

  await runScheduledUpload();

  expect(fakeR2.send).toHaveBeenCalledTimes(1);
  expect(fakeR2.send).toHaveBeenCalledWith(expect.any(PutObjectCommand));
  expect(archivedRecord()).toEqual({
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: expect.any(String),
    ...decision,
    vercel: { metadata },
  });
  expect([...fakeR2.objects.keys()]).toEqual([`test-provider-metadata/${USAGE_ID}.json`]);
});

test('archives the final stream error reported after the ChatGPT routing decision', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision({
    ...decision,
    api_kind: 'responses',
    requested_model: 'openai/gpt-4o',
    steps: [{ step: 'chatgpt', outcome: 'selected' }],
    result: {
      kind: 'provider',
      route: 'chatgpt',
      provider_type: 'openai-chatgpt',
      byok_provider_ids: [],
      payer: 'chatgpt-subscription',
      is_free: false,
    },
  });
  capture?.captureUpstreamErrorCode('subscription_sharing_usage_limit_exceeded');
  await runScheduledUpload();
  const record = archivedRecord();
  expect(record.upstream_error_code).toBe('subscription_sharing_usage_limit_exceeded');
  expect(record.byok_failover_attempts).toBeUndefined();
});

test('adds the Enkrypt guardrail report read at upload time', async () => {
  const enkrypt: EnkryptGuardrailReport = {
    settings: {
      status: 'ready',
      detectors: [{ detector: 'injection_attack', action: 'block' }],
    },
    verdict: 'block',
    unavailable_reason: null,
    added_latency_ms: 412,
    scans: [
      {
        scan: 'blocking',
        part: 'conversation',
        detectors_enabled: ['injection_attack'],
        detectors_blocking: ['injection_attack'],
        verdict_cache: 'hit',
        total_characters: 9_000,
        total_segments: 12,
        cached_characters: 8_000,
        cached_segments: 10,
        omitted_attachments: 1,
        scanned_characters: 3_000,
        decision: 'blocked',
        error: null,
        detectors_fired: ['injection_attack'],
        attempts: 1,
        credits_cost: 3,
        latency_ms: 400,
        verdict_cache_write: 'skipped',
        chunks: 1,
      },
    ],
  };
  const report = jest.fn(async () => enkrypt);
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureEnkryptReport(report);
  capture?.captureRoutingDecision(decision);
  expect(report).not.toHaveBeenCalled();

  await runScheduledUpload();

  expect(archivedRecord()).toEqual({
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: expect.any(String),
    ...decision,
    enkrypt,
  });
});

test('still parses Enkrypt output guardrail reports archived before output support was removed', () => {
  const enkryptOutput: EnkryptOutputGuardrailReport = {
    settings: {
      status: 'ready',
      detectors: [{ detector: 'pii', action: 'block' }],
    },
    held_back: true,
    held_bytes: 4_096,
    held_ms: 8_200,
    upstream_read_failed: false,
    output_characters: 1_200,
    not_scanned_reason: null,
    verdict: 'block',
    unavailable_reason: null,
    added_latency_ms: 310,
    scans: [
      {
        scan: 'blocking',
        part: 'response',
        detectors_enabled: ['pii'],
        detectors_blocking: ['pii'],
        verdict_cache: 'off',
        total_characters: 1_200,
        total_segments: 1,
        cached_characters: 0,
        cached_segments: 0,
        omitted_attachments: 0,
        scanned_characters: 1_200,
        decision: 'blocked',
        error: null,
        detectors_fired: ['pii'],
        attempts: 1,
        credits_cost: 2,
        latency_ms: 300,
      },
    ],
  };

  expect(
    KiloRoutingDecisionRecordSchema.parse({
      schema_version: 1,
      usage_id: USAGE_ID,
      created_at: new Date().toISOString(),
      ...decision,
      enkrypt_output: enkryptOutput,
    }).enkrypt_output
  ).toEqual(enkryptOutput);
});

test('still archives the routing decision when the Enkrypt report fails', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureEnkryptReport(async () => {
    throw new RangeError('Maximum call stack size exceeded');
  });
  capture?.captureRoutingDecision(decision);

  await runScheduledUpload();

  expect(archivedRecord()).toEqual({
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: expect.any(String),
    ...decision,
  });
  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] Enkrypt report failed; archived without it',
    { usageId: USAGE_ID, errorType: 'RangeError' }
  );
});

test('omits the Enkrypt entry when no guardrail applied', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureEnkryptReport(async () => null);
  capture?.captureRoutingDecision(decision);

  await runScheduledUpload();

  expect(archivedRecord()).not.toHaveProperty('enkrypt');
});

test('adds the route failover attempts', async () => {
  const attempts: RouteFailoverAttempt[] = [
    {
      provider_type: 'vercel',
      byok_provider_ids: ['openai'],
      status: 429,
      error_code: 'insufficient_quota',
      duration_ms: 412,
      outcome: 'failed-over',
    },
    {
      provider_type: 'openrouter',
      byok_provider_ids: ['openrouter'],
      status: 200,
      duration_ms: 903,
      outcome: 'served',
    },
  ];
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureRouteFailoverAttempts(Promise.resolve(attempts));

  await runScheduledUpload();

  expect(archivedRecord()).toEqual({
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: expect.any(String),
    ...decision,
    byok_failover_attempts: attempts,
  });
});

test('awaits the route failover attempts at upload time', async () => {
  const attempts = Promise.withResolvers<RouteFailoverAttempt[]>();
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureRouteFailoverAttempts(attempts.promise);
  expect(fakeR2.send).not.toHaveBeenCalled();

  const upload = runScheduledUpload();
  await Promise.resolve();
  expect(fakeR2.send).not.toHaveBeenCalled();
  attempts.resolve([
    {
      provider_type: 'vercel',
      byok_provider_ids: ['openai'],
      status: 429,
      error_code: 'rate_limit_error',
      duration_ms: 120,
      outcome: 'failed-over',
    },
  ]);
  await upload;

  expect(archivedRecord().byok_failover_attempts).toEqual([
    expect.objectContaining({ status: 429, error_code: 'rate_limit_error' }),
  ]);
});

test('archives without the route failover attempts when they fail to resolve', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureRouteFailoverAttempts(Promise.reject(new Error('upstream error text')));

  await runScheduledUpload();

  expect(archivedRecord()).toEqual({
    schema_version: 1,
    usage_id: USAGE_ID,
    created_at: expect.any(String),
    ...decision,
  });
  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] route failover attempts failed; archived without it',
    { usageId: USAGE_ID, errorType: 'Error' }
  );
  expect(JSON.stringify(jest.mocked(errorExceptInTest).mock.calls)).not.toMatch(
    /upstream error text/
  );
});

test.each([
  { name: 'none were captured', attempts: undefined },
  { name: 'an empty list was captured', attempts: Promise.resolve([]) },
])('omits the route failover attempts when $name', async ({ attempts }) => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  if (attempts) capture?.captureRouteFailoverAttempts(attempts);

  await runScheduledUpload();

  expect(archivedRecord()).not.toHaveProperty('byok_failover_attempts');
});

test('does not register an archive from metadata or parser settlement without routing', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureVercelMetadata({ provider_metadata: { captured: true } });
  capture?.waitFor(Promise.resolve());
  await Promise.resolve();
  expect(mockedAfter).not.toHaveBeenCalled();
  expect(fakeR2.send).not.toHaveBeenCalled();
});

test('defers serialization until the raw parser installed after routing settles', async () => {
  const parsing = Promise.withResolvers<unknown>();
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  const toJSON = jest.fn(() => ({ complete: true }));
  capture?.captureRoutingDecision(decision);
  capture?.waitFor(parsing.promise);
  capture?.captureVercelMetadata({ provider_metadata: { toJSON } });
  expect(toJSON).not.toHaveBeenCalled();

  const upload = runScheduledUpload();
  await Promise.resolve();
  expect(fakeR2.send).not.toHaveBeenCalled();
  expect(toJSON).not.toHaveBeenCalled();
  capture?.captureVercelMetadata({});
  parsing.resolve({ billing: 'unchanged' });
  await upload;

  expect(toJSON).toHaveBeenCalledTimes(1);
  expect(archivedRecord().vercel).toEqual({ metadata: { complete: true } });
  await expect(parsing.promise).resolves.toEqual({ billing: 'unchanged' });
});

test('normalizes rejected parsing without changing its rejection or dropping partial metadata', async () => {
  const parsing = Promise.withResolvers<unknown>();
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.waitFor(parsing.promise);
  capture?.captureVercelMetadata({ provider_metadata: { partial: true } });
  const upload = runScheduledUpload();
  const error = new Error('sensitive parsing failure');
  parsing.reject(error);

  await expect(upload).resolves.toBeUndefined();
  await expect(parsing.promise).rejects.toBe(error);
  expect(archivedRecord().vercel).toEqual({ metadata: { partial: true } });
  expect(errorExceptInTest).not.toHaveBeenCalled();
});

test('handles an already rejected parsing promise without creating an unhandled rejection', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.waitFor(Promise.reject(new Error('parsing failed')));

  await expect(runScheduledUpload()).resolves.toBeUndefined();
  expect(archivedRecord()).not.toHaveProperty('vercel');
});

test.each([
  { api_kind: 'chat_completions', terminal: '[DONE]' },
  { api_kind: 'chat_completions', terminal: { error: { message: 'failed' } } },
  { api_kind: 'messages', terminal: { type: 'message_stop' } },
  { api_kind: 'messages', terminal: { type: 'error' } },
  { api_kind: 'responses', terminal: { type: 'response.completed' } },
  { api_kind: 'responses', terminal: { type: 'response.failed' } },
  { api_kind: 'responses', terminal: { type: 'response.incomplete' } },
  { api_kind: 'responses', terminal: { type: 'error' } },
] as const)(
  'archives on $api_kind terminal $terminal while raw parsing remains pending',
  async ({ api_kind, terminal }) => {
    const parsing = Promise.withResolvers<unknown>();
    const capture = createAiProviderMetadataCapture(USAGE_ID, null);
    capture?.captureRoutingDecision({ ...decision, api_kind });
    capture?.waitFor(parsing.promise);
    capture?.captureVercelMetadata({ provider_metadata: { before: true } });
    const upload = runScheduledUpload();
    await Promise.resolve();
    expect(fakeR2.send).not.toHaveBeenCalled();

    capture?.captureVercelMetadata(
      typeof terminal === 'string'
        ? terminal
        : { ...terminal, provider_metadata: { terminal: true } }
    );
    capture?.captureVercelMetadata({ provider_metadata: { ignored: true } });
    await upload;

    expect(archivedRecord().vercel).toEqual(
      typeof terminal === 'string'
        ? { metadata: { before: true } }
        : { metadata: { terminal: true } }
    );
    expect(fakeR2.send).toHaveBeenCalledTimes(1);
    parsing.reject(new Error('later accounting failure'));
    await Promise.resolve();
    expect(errorExceptInTest).not.toHaveBeenCalled();
  }
);

test('omits the Vercel envelope when metadata is invalid', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  for (const metadata of [undefined, null, false, 42, 'invalid', []]) {
    capture?.captureVercelMetadata({ provider_metadata: metadata });
  }
  await runScheduledUpload();

  expect(archivedRecord()).not.toHaveProperty('vercel');
});

test('archives metadata without a response id', async () => {
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureVercelMetadata({ provider_metadata: {} });
  await runScheduledUpload();

  expect(archivedRecord().vercel).toEqual({ metadata: {} });
});

test('contains upload failures without logging the decision or the upstream error text', async () => {
  jest.spyOn(fakeR2, 'send').mockRejectedValue(new Error('sensitive upstream error text'));
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureVercelMetadata({ provider_metadata: { private: 'private metadata' } });

  await expect(runScheduledUpload()).resolves.toBeUndefined();

  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] failed to archive metadata',
    {
      usageId: USAGE_ID,
      bucket: 'test-provider-metadata',
      stage: 'upload',
      errorType: 'Error',
    }
  );
  expect(JSON.stringify(jest.mocked(errorExceptInTest).mock.calls)).not.toMatch(
    /sensitive upstream|kimi|private metadata|test-metadata-secret-key/
  );
});

test('includes safe S3 diagnostics without logging the raw service error', async () => {
  jest.spyOn(fakeR2, 'send').mockRejectedValue(
    new S3ServiceException({
      name: 'AccessDenied',
      $fault: 'client',
      $metadata: { httpStatusCode: 403, requestId: 'test-r2-request', attempts: 1 },
      message: 'sensitive upstream error text',
    })
  );
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureVercelMetadata({ provider_metadata: { private: 'private metadata' } });

  await expect(runScheduledUpload()).resolves.toBeUndefined();

  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] failed to archive metadata',
    {
      usageId: USAGE_ID,
      bucket: 'test-provider-metadata',
      stage: 'upload',
      errorType: 'AccessDenied',
      httpStatusCode: 403,
      requestId: 'test-r2-request',
      attempts: 1,
    }
  );
  expect(JSON.stringify(jest.mocked(errorExceptInTest).mock.calls)).not.toMatch(
    /sensitive upstream|private metadata|test-metadata-secret-key|test-metadata-access-key/
  );
});

test('includes sanitized non-S3 error code and status without logging URLs, payloads, headers, or credentials', async () => {
  const failure = Object.assign(
    new Error(
      'sensitive https://account.r2.cloudflarestorage.com/bucket/key?X-Amz-Signature=secret-signature'
    ),
    {
      code: 'ECONNRESET',
      statusCode: 503,
      request: {
        headers: { authorization: 'Bearer secret-header' },
        body: 'secret-payload',
      },
    }
  );
  jest.spyOn(fakeR2, 'send').mockRejectedValue(failure);
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureVercelMetadata({ provider_metadata: { private: 'private metadata' } });

  await expect(runScheduledUpload()).resolves.toBeUndefined();

  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] failed to archive metadata',
    {
      usageId: USAGE_ID,
      bucket: 'test-provider-metadata',
      stage: 'upload',
      errorType: 'Error',
      errorCode: 'ECONNRESET',
      httpStatusCode: 503,
    }
  );
  expect(JSON.stringify(jest.mocked(errorExceptInTest).mock.calls)).not.toMatch(
    /sensitive|secret|https|X-Amz|Bearer|private metadata|test-metadata/
  );
});

test('drops a URL-shaped error code from archive failure diagnostics', async () => {
  jest.spyOn(fakeR2, 'send').mockRejectedValue(
    Object.assign(new Error('R2 unavailable'), {
      code: 'https://account.r2.cloudflarestorage.com/signed?X-Amz-Signature=secret-signature',
    })
  );
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);

  await expect(runScheduledUpload()).resolves.toBeUndefined();

  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] failed to archive metadata',
    {
      usageId: USAGE_ID,
      bucket: 'test-provider-metadata',
      stage: 'upload',
      errorType: 'Error',
    }
  );
  expect(JSON.stringify(jest.mocked(errorExceptInTest).mock.calls)).not.toMatch(
    /https|X-Amz|secret-signature/
  );
});

test('contains deferred serialization failures without sending an object', async () => {
  const metadata: Record<string, unknown> = {};
  metadata.circular = metadata;
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  capture?.captureRoutingDecision(decision);
  capture?.captureVercelMetadata({ provider_metadata: metadata });

  await expect(runScheduledUpload()).resolves.toBeUndefined();

  expect(fakeR2.send).not.toHaveBeenCalled();
  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] failed to archive metadata',
    expect.objectContaining({ stage: 'upload', errorType: 'TypeError' })
  );
});

test('reports a scheduling failure once without throwing or retrying registration', () => {
  mockedAfter.mockImplementation(() => {
    throw new Error('after unavailable');
  });
  const capture = createAiProviderMetadataCapture(USAGE_ID, null);
  expect(() => capture?.captureRoutingDecision(decision)).not.toThrow();
  expect(() => capture?.captureRoutingDecision(decision)).not.toThrow();
  capture?.captureVercelMetadata({ provider_metadata: {} });
  expect(mockedAfter).toHaveBeenCalledTimes(1);
  expect(errorExceptInTest).toHaveBeenCalledTimes(1);
  expect(fakeR2.send).not.toHaveBeenCalled();
  expect(errorExceptInTest).toHaveBeenCalledWith(
    '[kilo-routing-decision] failed to archive metadata',
    {
      usageId: USAGE_ID,
      bucket: 'test-provider-metadata',
      stage: 'registration',
      errorType: 'Error',
    }
  );
});

describe('upstream id', () => {
  test('is archived with the routing decision, and the first id wins', async () => {
    const capture = createAiProviderMetadataCapture(USAGE_ID, null);
    capture?.captureRoutingDecision(decision);
    capture?.captureUpstreamId('gen-first');
    capture?.captureUpstreamId('gen-second');

    await runScheduledUpload();

    expect(fakeR2.send).toHaveBeenCalledTimes(1);
    expect(archivedRecord()).toEqual({
      schema_version: 1,
      usage_id: USAGE_ID,
      created_at: expect.any(String),
      ...decision,
      kilo: { upstream_id: 'gen-first' },
    });
  });

  test('is archived when it was captured before the routing decision', async () => {
    const capture = createAiProviderMetadataCapture(USAGE_ID, null);
    capture?.captureUpstreamId('gen-early');
    capture?.captureRoutingDecision(decision);

    await runScheduledUpload();

    expect(archivedRecord().kilo?.upstream_id).toBe('gen-early');
  });

  test('is read at upload time, after the response', async () => {
    const capture = createAiProviderMetadataCapture(USAGE_ID, null);
    capture?.captureRoutingDecision(decision);
    const upload = runScheduledUpload();
    capture?.captureUpstreamId('gen-late');
    await upload;

    expect(archivedRecord().kilo?.upstream_id).toBe('gen-late');
  });

  test('is omitted when none was captured', async () => {
    const capture = createAiProviderMetadataCapture(USAGE_ID, null);
    capture?.captureRoutingDecision(decision);

    await runScheduledUpload();

    expect(archivedRecord()).not.toHaveProperty('kilo');
  });

  describe('fallback from usage accounting', () => {
    test('is archived when nothing else captured an id', async () => {
      const capture = createAiProviderMetadataCapture(USAGE_ID, null);
      capture?.captureRoutingDecision(decision);
      capture?.captureUpstreamIdFallback(Promise.resolve('gen-from-accounting'));

      await runScheduledUpload();

      expect(archivedRecord().kilo?.upstream_id).toBe('gen-from-accounting');
    });

    test('yields to an id the rewrite captured, without being awaited', async () => {
      const capture = createAiProviderMetadataCapture(USAGE_ID, null);
      capture?.captureRoutingDecision(decision);
      capture?.captureUpstreamId('gen-from-rewrite');
      // A fallback that never settles would hang the upload if it were awaited.
      capture?.captureUpstreamIdFallback(new Promise(() => {}));

      await runScheduledUpload();

      expect(archivedRecord().kilo?.upstream_id).toBe('gen-from-rewrite');
    });

    test.each([
      ['rejects', () => Promise.reject(new Error('gen-secret-id'))],
      ['has no id', () => Promise.resolve(null)],
      ['has an empty id', () => Promise.resolve('')],
    ])('archives the decision without an upstream id when it %s', async (_name, fallback) => {
      const capture = createAiProviderMetadataCapture(USAGE_ID, null);
      capture?.captureRoutingDecision(decision);
      capture?.captureUpstreamIdFallback(fallback());

      await runScheduledUpload();

      expect(archivedRecord()).not.toHaveProperty('kilo');
      expect(errorExceptInTest).not.toHaveBeenCalled();
    });
  });

  test('does not by itself schedule an archive', () => {
    createAiProviderMetadataCapture(USAGE_ID, null)?.captureUpstreamId('gen-only');

    expect(mockedAfter).not.toHaveBeenCalled();
    expect(fakeR2.send).not.toHaveBeenCalled();
  });

  test('is archived next to the Vercel metadata', async () => {
    const capture = createAiProviderMetadataCapture(USAGE_ID, null);
    capture?.captureRoutingDecision(decision);
    capture?.captureVercelMetadata({ provider_metadata: { gateway: { generationId: 'gen-v' } } });
    capture?.captureUpstreamId('gen-v');

    await runScheduledUpload();

    expect(archivedRecord()).toEqual({
      schema_version: 1,
      usage_id: USAGE_ID,
      created_at: expect.any(String),
      ...decision,
      kilo: { upstream_id: 'gen-v' },
      vercel: { metadata: { gateway: { generationId: 'gen-v' } } },
    });
  });
});

describe('requested token limit', () => {
  test('can be the only Kilo request fact', async () => {
    createAiProviderMetadataCapture(USAGE_ID, null, 4096)?.captureRoutingDecision(decision);
    await runScheduledUpload();
    expect(archivedRecord().kilo).toEqual({ max_tokens: 4096 });
  });

  test.each([null, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, 'invalid'])(
    'omits an absent or unrepresentable limit (%s) without losing the upstream id',
    async limit => {
      const capture = createAiProviderMetadataCapture(USAGE_ID, null, limit);
      capture?.captureRoutingDecision(decision);
      capture?.captureUpstreamId('gen-first');
      await runScheduledUpload();
      expect(archivedRecord().kilo).toEqual({ upstream_id: 'gen-first' });
    }
  );
});

describe('Vercel request id', () => {
  const VERCEL_REQUEST_ID = 'fra1::sfo1::abcde-1765411200000-0123456789ab';

  test('is archived under kilo next to the upstream id', async () => {
    const capture = createAiProviderMetadataCapture(USAGE_ID, VERCEL_REQUEST_ID);
    capture?.captureRoutingDecision(decision);
    capture?.captureUpstreamId('gen-first');

    await runScheduledUpload();

    expect(archivedRecord()).toEqual({
      schema_version: 1,
      usage_id: USAGE_ID,
      created_at: expect.any(String),
      ...decision,
      kilo: { upstream_id: 'gen-first', vercel_request_id: VERCEL_REQUEST_ID },
    });
  });

  test('is archived when no upstream id was captured', async () => {
    const capture = createAiProviderMetadataCapture(USAGE_ID, VERCEL_REQUEST_ID);
    capture?.captureRoutingDecision(decision);

    await runScheduledUpload();

    const record = archivedRecord();
    expect(record.kilo).toEqual({ vercel_request_id: VERCEL_REQUEST_ID });
    expect(record.kilo).not.toHaveProperty('upstream_id');
  });

  test('is archived with the function region, also without an upstream id', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, VERCEL_REGION: 'sfo1' });
    const capture = createAiProviderMetadataCapture(USAGE_ID, VERCEL_REQUEST_ID);
    capture?.captureRoutingDecision(decision);

    await runScheduledUpload();

    expect(archivedRecord().kilo).toEqual({
      vercel_request_id: VERCEL_REQUEST_ID,
      vercel_region: 'sfo1',
    });
  });

  test('is omitted when the request had none', async () => {
    const capture = createAiProviderMetadataCapture(USAGE_ID, null);
    capture?.captureRoutingDecision(decision);
    capture?.captureUpstreamId('gen-first');

    await runScheduledUpload();

    expect(archivedRecord().kilo).toEqual({ upstream_id: 'gen-first' });
  });
});
