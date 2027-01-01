import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import Worker from '../src/index';
import { ADMIN_ROUTES, O11Y_STS_AUDIENCE } from '../src/admin-middleware';
import { stsServiceToken } from '@kilocode/sts-contracts/testing';
import { API_METRICS_MAX_BATCH_RECORDS } from '@kilocode/app-shared/observability';
import { stsBundle } from './sts-bundle-fixture';
import { STS_ENV, o11yBearer, stsOnlyFetch } from './sts-request-auth';

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

beforeEach(() => {
  vi.stubGlobal('fetch', stsOnlyFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeWriteDataPointSpy() {
  return { writeDataPoint: vi.fn<(event?: AnalyticsEngineDataPoint) => void>() };
}

function makePipelineSpy() {
  return { send: vi.fn<(records: Record<string, unknown>[]) => Promise<void>>(async () => {}) };
}

function makeKvMock(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async () => {}),
    list: vi.fn(async () => ({ keys: [], list_complete: true, cacheStatus: null })),
    getWithMetadata: vi.fn(async () => ({ value: null, metadata: null, cacheStatus: null })),
  } as unknown as KVNamespace;
}

function makeAlertConfigDOMock(): Env['ALERT_CONFIG_DO'] {
  return {
    idFromName: vi.fn(() => 'mock-do-id' as unknown as DurableObjectId),
    get: vi.fn(() => ({
      list: vi.fn(async () => []),
      get: vi.fn(async () => null),
      upsert: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    })),
  } as unknown as Env['ALERT_CONFIG_DO'];
}

function makeTestEnv(overrides?: Partial<Env>): Env {
  return {
    ...STS_ENV,
    STS: stsBundle({
      CF_ANALYTICS_ENGINE_TOKEN: 'test-ae-token',
      O11Y_SLACK_WEBHOOK_PAGE: 'https://hooks.slack.com/test-page',
      O11Y_SLACK_WEBHOOK_TICKET: 'https://hooks.slack.com/test-ticket',
    }),
    O11Y_API_METRICS: makeWriteDataPointSpy(),
    O11Y_SESSION_METRICS: makeWriteDataPointSpy(),
    API_METRICS_STREAM: makePipelineSpy(),
    SESSION_METRICS_STREAM: makePipelineSpy(),
    O11Y_ALERT_STATE: makeKvMock(),
    ALERT_CONFIG_DO: makeAlertConfigDOMock(),
    O11Y_CF_ACCOUNT_ID: 'test-account-id' as never,
    O11Y_API_BASE_URL: 'https://api.kilo.ai',
    ...overrides,
  };
}

function makeValidApiMetricsBody(overrides?: Record<string, unknown>) {
  return {
    kiloUserId: 'user_123',
    organizationId: 'org_456',
    isAnonymous: false,
    isStreaming: true,
    userByok: false,
    mode: 'build',
    provider: 'openai',
    inferenceProvider: 'openai',
    requestedModel: 'kilo-auto/frontier',
    resolvedModel: 'anthropic/claude-sonnet-4.5',
    toolsAvailable: ['function:get_weather', 'function:searchDocs'],
    toolsUsed: ['function:searchDocs'],
    ttfbMs: 45,
    completeRequestMs: 123,
    statusCode: 200,
    tokens: {
      inputTokens: 10,
      outputTokens: 20,
      cacheWriteTokens: 0,
      cacheHitTokens: 3,
      totalTokens: 30,
    },
    ...overrides,
  };
}

/** Helper to invoke the worker's fetch handler with a given env (unit-style). */
async function workerFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const instance = new Worker(ctx, env);
  return instance.fetch(request);
}

/**
 * Capture the promises the worker schedules with waitUntil, so a test can settle the
 * background export write itself.
 */
function trackWaitUntil(ctx: ExecutionContext): Promise<unknown>[] {
  const scheduled: Promise<unknown>[] = [];
  const waitUntil = ctx.waitUntil.bind(ctx);
  ctx.waitUntil = promise => {
    scheduled.push(promise);
    waitUntil(promise);
  };
  return scheduled;
}

describe('o11y worker', () => {
  it('accepts valid /ingest/api-metrics and returns 204', async () => {
    const env = makeTestEnv();
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody({ statusCode: 429 })),
    });

    const response = await workerFetch(request, env, createExecutionContext());
    expect(response.status).toBe(204);
  });

  it('accepts provider names built from letters, digits, dot, underscore and hyphen', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody({ provider: ' custom-public.v2_beta ' })),
    });

    const response = await workerFetch(request, env, createExecutionContext());
    expect(response.status).toBe(204);
    expect(aeSpy.writeDataPoint.mock.calls[0][0].blobs[0]).toBe('custom-public.v2_beta');
  });

  it.each([
    ['an exclamation mark', 'custom!public'],
    ['a slash', 'custom/public'],
    ['a space', 'open router'],
    ['more than 64 characters', 'a'.repeat(65)],
    ['uppercase letters', 'OpenRouter'],
  ])('rejects a provider name with %s', async (_label, provider) => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody({ provider })),
    });

    const response = await workerFetch(request, env, createExecutionContext());
    expect(response.status).toBe(400);
    expect(aeSpy.writeDataPoint).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ error: 'Invalid request body' });
  });

  it('writes data point to Analytics Engine and Pipeline on successful ingest', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });

    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody({ statusCode: 200 })),
    });

    const ctx = createExecutionContext();
    await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(aeSpy.writeDataPoint).toHaveBeenCalledOnce();
    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.indexes).toEqual(['anthropic/claude-sonnet-4.5']);
    expect(call.blobs).toEqual([
      'openai',
      'anthropic/claude-sonnet-4.5',
      'ai-gateway',
      '0',
      'openai',
      '0',
      '80fba0ae1c48e3978e43e4efc365e14e12ea0c830ba8ba5b9a2dafc7e3f2ab8b',
      '',
      'organization',
      'kilo-auto/frontier',
      'build',
      '1',
      '0',
      '["function:get_weather","function:searchDocs"]',
      '["function:searchDocs"]',
    ]);
    expect(call.doubles).toEqual([45, 123, 200, 2, 1, 10, 20, 0, 3, 30]);

    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    expect(pipelineSpy.send.mock.calls[0][0]).toEqual([
      {
        provider: 'openai',
        resolved_model: 'anthropic/claude-sonnet-4.5',
        client_name: 'ai-gateway',
        is_error: false,
        inference_provider: 'openai',
        user_byok: false,
        kilo_user_id: '',
        ttfb_ms: 45,
        complete_request_ms: 123,
        status_code: 200,
        created_at: expect.any(Number) as number,
        organization_id: undefined,
        requested_model: 'kilo-auto/frontier',
        mode: 'build',
        is_streaming: true,
        is_anonymous: false,
        stream_outcome: undefined,
        tools_available: '["function:get_weather","function:searchDocs"]',
        tools_used: '["function:searchDocs"]',
        tools_available_count: 2,
        tools_used_count: 1,
        input_tokens: 10,
        output_tokens: 20,
        cache_write_tokens: 0,
        cache_hit_tokens: 3,
        total_tokens: 30,
      },
    ]);
  });

  it('accepts a bounded batch and coalesces Pipeline sends while preserving every point and record', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const bodies = [
      makeValidApiMetricsBody({ kiloUserId: 'batch-user-1', statusCode: 200 }),
      makeValidApiMetricsBody({ kiloUserId: 'batch-user-2', statusCode: 404 }),
      makeValidApiMetricsBody({
        kiloUserId: 'batch-user-3',
        statusCode: 502,
        streamOutcome: 'upstream_error',
      }),
    ];
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(bodies),
    });

    const ctx = createExecutionContext();
    const response = await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(204);
    expect(aeSpy.writeDataPoint).toHaveBeenCalledTimes(3);
    const aePoints = aeSpy.writeDataPoint.mock.calls.map(([point]) => [
      point.blobs?.[2],
      point.blobs?.[3],
      point.doubles?.[2],
    ]);
    expect(aePoints).toEqual([
      ['ai-gateway', '0', 200],
      ['ai-gateway', '1', 404],
      ['ai-gateway', '1', 502],
    ]);
    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    const records = pipelineSpy.send.mock.calls[0][0];
    expect(records).toHaveLength(3);
    expect(records.map(record => record.kilo_user_id)).toEqual(['', '', '']);
    const serializedBatch = JSON.stringify(records);
    expect(serializedBatch).not.toContain('batch-user-1');
    expect(serializedBatch).not.toContain('batch-user-2');
    expect(serializedBatch).not.toContain('batch-user-3');
    expect(serializedBatch).not.toContain('org_456');
    expect(records.map(record => record.status_code)).toEqual([200, 404, 502]);
    expect(records.map(record => record.is_error)).toEqual([false, true, true]);
    expect(aeSpy.writeDataPoint.mock.calls.map(([point]) => point.blobs?.[13])).toEqual(
      records.map(record => record.tools_available)
    );
  });

  it('attributes every record in a batch to the verified workload', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const bearer = await stsServiceToken({
      workload: 'web',
      audience: O11Y_STS_AUDIENCE,
      scope: ADMIN_ROUTES.apiMetricsWrite.scope,
    });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify([
        makeValidApiMetricsBody({ clientName: 'spoofed', kiloUserId: 'batch-1' }),
        makeValidApiMetricsBody({ clientName: 'spoofed', kiloUserId: 'batch-2' }),
      ]),
    });

    const ctx = createExecutionContext();
    const response = await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(204);
    expect(aeSpy.writeDataPoint.mock.calls.map(([point]) => point.blobs?.[2])).toEqual([
      'web',
      'web',
    ]);
    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    expect(pipelineSpy.send.mock.calls[0][0].map(record => record.client_name)).toEqual([
      'web',
      'web',
    ]);
  });

  it('rejects an entire batch when any member is invalid without writing', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify([
        makeValidApiMetricsBody(),
        makeValidApiMetricsBody({ statusCode: 600 }),
      ]),
    });

    const ctx = createExecutionContext();
    const response = await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'Invalid request body' });
    expect(aeSpy.writeDataPoint).not.toHaveBeenCalled();
    expect(pipelineSpy.send).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty array', []],
    [
      'more records than the batch limit',
      Array.from({ length: API_METRICS_MAX_BATCH_RECORDS + 1 }, () => makeValidApiMetricsBody()),
    ],
  ])('rejects %s without writing', async (_label, body) => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(body),
    });

    const ctx = createExecutionContext();
    const response = await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'Invalid request body' });
    expect(aeSpy.writeDataPoint).not.toHaveBeenCalled();
    expect(pipelineSpy.send).not.toHaveBeenCalled();
  });

  it('attributes api metrics to the verified web STS workload', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const bearer = await stsServiceToken({
      workload: 'web',
      audience: O11Y_STS_AUDIENCE,
      scope: ADMIN_ROUTES.apiMetricsWrite.scope,
    });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody()),
    });

    const ctx = createExecutionContext();
    const response = await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(204);
    expect(aeSpy.writeDataPoint.mock.calls[0][0].blobs[2]).toBe('web');
    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    expect(pipelineSpy.send.mock.calls[0][0][0].client_name).toBe('web');
  });

  it('normalizes omitted optional API metrics attributes in AE and stream records', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const {
      organizationId: _organizationId,
      mode: _mode,
      tokens: _tokens,
      ...body
    } = makeValidApiMetricsBody({ isStreaming: false, isAnonymous: true });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(body),
    });

    const ctx = createExecutionContext();
    await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(aeSpy.writeDataPoint).toHaveBeenCalledOnce();
    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.blobs).toEqual([
      'openai',
      'anthropic/claude-sonnet-4.5',
      'ai-gateway',
      '0',
      'openai',
      '0',
      '80fba0ae1c48e3978e43e4efc365e14e12ea0c830ba8ba5b9a2dafc7e3f2ab8b',
      '',
      '',
      'kilo-auto/frontier',
      '',
      '0',
      '1',
      '["function:get_weather","function:searchDocs"]',
      '["function:searchDocs"]',
    ]);
    expect(call.doubles).toEqual([45, 123, 200, 2, 1, -1, -1, -1, -1, -1]);

    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    const [record] = pipelineSpy.send.mock.calls[0][0];
    expect(record).toMatchObject({
      requested_model: 'kilo-auto/frontier',
      is_streaming: false,
      is_anonymous: true,
      tools_available: '["function:get_weather","function:searchDocs"]',
      tools_used: '["function:searchDocs"]',
      tools_available_count: 2,
      tools_used_count: 1,
    });
    expect(record.organization_id).toBeUndefined();
    expect(record.mode).toBeUndefined();
    expect(record.stream_outcome).toBeUndefined();
    expect(record.kilo_user_id).toBe('');
    expect(record.input_tokens).toBeUndefined();
    expect(record.output_tokens).toBeUndefined();
    expect(record.cache_write_tokens).toBeUndefined();
    expect(record.cache_hit_tokens).toBeUndefined();
    expect(record.total_tokens).toBeUndefined();
  });

  it('returns 204 and logs a rejected Pipeline send for api metrics', async () => {
    const pipelineSpy = makePipelineSpy();
    pipelineSpy.send.mockRejectedValueOnce(new Error('stream unavailable after 120s'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = makeTestEnv({
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody()),
    });

    const ctx = createExecutionContext();
    const scheduled = trackWaitUntil(ctx);
    const response = await workerFetch(request, env, ctx);
    expect(response.status).toBe(204);
    expect(scheduled).toHaveLength(1);
    await Promise.all(scheduled);

    expect(JSON.parse(errorLog.mock.calls[0][0] as string)).toMatchObject({
      event: 'o11y_metrics_export_failed',
      stream: 'api_metrics',
      durationMs: expect.any(Number) as number,
      errorClass: 'Error',
    });
  });

  it('redacts synthetic canary user and organization markers from the API metrics stream', async () => {
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(
        makeValidApiMetricsBody({
          kiloUserId: 'canary-user-marker',
          organizationId: 'canary-org-marker',
        })
      ),
    });

    const ctx = createExecutionContext();
    const response = await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(204);
    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    const exported = pipelineSpy.send.mock.calls[0][0][0];
    expect(exported.kilo_user_id).toBe('');
    expect(exported.organization_id).toBeUndefined();
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('canary-user-marker');
    expect(serialized).not.toContain('canary-org-marker');
  });

  it('defaults inferenceProvider to empty string', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const { inferenceProvider: _ignored, ...body } = makeValidApiMetricsBody();

    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(body),
    });

    const response = await workerFetch(request, env, createExecutionContext());
    expect(response.status).toBe(204);

    expect(aeSpy.writeDataPoint).toHaveBeenCalledOnce();
    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.blobs[4]).toBe('');
    expect(call.blobs[5]).toBe('0');
  });

  it.each([
    ['normalizes mixed-case and padded inferenceProvider', '  OpenAI  ', 'openai'],
    ['maps a provider display name to its canonical key', 'Amazon Bedrock', 'bedrock'],
    ['normalizes internal whitespace in an unknown provider', 'open router', 'open-router'],
    ['collapses an overlong inferenceProvider to empty', 'a'.repeat(65), ''],
    ['collapses disallowed inferenceProvider characters to empty', 'bad/provider?secret=1', ''],
  ])('%s in AE and Pipeline records', async (_label, inferenceProvider, expected) => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      API_METRICS_STREAM: pipelineSpy as unknown as Env['API_METRICS_STREAM'],
    });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody({ inferenceProvider })),
    });

    const ctx = createExecutionContext();
    const response = await workerFetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(204);
    expect(aeSpy.writeDataPoint).toHaveBeenCalledOnce();
    expect(aeSpy.writeDataPoint.mock.calls[0][0].blobs[4]).toBe(expected);
    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    expect(pipelineSpy.send.mock.calls[0][0][0].inference_provider).toBe(expected);
  });

  it('marks errors correctly in AE data point (statusCode >= 400)', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset });

    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody({ statusCode: 500 })),
    });

    await workerFetch(request, env, createExecutionContext());

    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.blobs[3]).toBe('1'); // isError
    expect(call.doubles[2]).toBe(500);
  });

  it('writes streamOutcome to blob8 without shifting earlier blobs', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(
        makeValidApiMetricsBody({ statusCode: 502, streamOutcome: 'upstream_error' })
      ),
    });

    const response = await workerFetch(request, env, createExecutionContext());
    expect(response.status).toBe(204);
    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.blobs).toEqual([
      'openai',
      'anthropic/claude-sonnet-4.5',
      'ai-gateway',
      '1',
      'openai',
      '0',
      '80fba0ae1c48e3978e43e4efc365e14e12ea0c830ba8ba5b9a2dafc7e3f2ab8b',
      'upstream_error',
      'organization',
      'kilo-auto/frontier',
      'build',
      '1',
      '0',
      '["function:get_weather","function:searchDocs"]',
      '["function:searchDocs"]',
    ]);
    expect(call.doubles).toEqual([45, 123, 502, 2, 1, 10, 20, 0, 3, 30]);
  });

  it('rejects an unknown streamOutcome', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_API_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify(makeValidApiMetricsBody({ streamOutcome: 'melted' })),
    });

    const response = await workerFetch(request, env, createExecutionContext());
    expect(response.status).toBe(400);
    expect(aeSpy.writeDataPoint).not.toHaveBeenCalled();
  });

  it('requires admin token for api-metrics ingest', async () => {
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeValidApiMetricsBody()),
    });

    const response = await workerFetch(request, makeTestEnv(), createExecutionContext());
    expect(response.status).toBe(401);
  });

  it('rejects missing params in /ingest/api-metrics', async () => {
    const request = new IncomingRequest('https://example.com/ingest/api-metrics', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${await o11yBearer('apiMetricsWrite')}`,
      },
      body: JSON.stringify({}),
    });

    const response = await workerFetch(request, makeTestEnv(), createExecutionContext());
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json).toMatchObject({ error: 'Invalid request body' });
  });
});

describe('session metrics RPC', () => {
  function makeValidSessionMetrics() {
    return {
      kiloUserId: 'user_123',
      organizationId: 'org_456',
      sessionId: 'ses_01234567890123456789012345',
      platform: 'cli',
      sessionDurationMs: 60000,
      timeToFirstResponseMs: 1500,
      totalTurns: 5,
      totalSteps: 12,
      toolCallsByType: { read_file: 3, write_file: 2 },
      toolErrorsByType: { write_file: 1 },
      totalErrors: 2,
      errorsByType: { APIError: 1, UnknownError: 1 },
      stuckToolCallCount: 0,
      totalTokens: {
        input: 10000,
        output: 5000,
        reasoning: 2000,
        cacheRead: 3000,
        cacheWrite: 1000,
      },
      totalCost: 0.15,
      compactionCount: 1,
      autoCompactionCount: 1,
      terminationReason: 'completed' as const,
      model: 'anthropic/claude-sonnet-4',
      ingestVersion: 1,
    };
  }

  it('writes metrics for session-ingest only', async () => {
    const spy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_SESSION_METRICS: spy as unknown as AnalyticsEngineDataset });
    const call = (props: unknown) => {
      const ctx = createExecutionContext();
      Object.defineProperty(ctx, 'props', { value: props });
      return new Worker(ctx, env).ingestSessionMetrics(makeValidSessionMetrics());
    };

    await expect(call({ caller: 'cloud-agent-next' })).rejects.toThrow('caller is not allowed');
    expect(spy.writeDataPoint).not.toHaveBeenCalled();

    await call({ caller: 'session-ingest' });
    // The deployed session-ingest binding names no caller until its own deploy.
    await call({});
    expect(spy.writeDataPoint).toHaveBeenCalledTimes(2);
  });

  it('resolves after the Analytics Engine write without waiting for the Pipeline send', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    let finishSend!: () => void;
    pipelineSpy.send.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishSend = resolve;
        })
    );
    const env = makeTestEnv({
      O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
    });
    const ctx = createExecutionContext();
    const scheduled = trackWaitUntil(ctx);
    const instance = new Worker(ctx, env);

    // This await returns while the send is still pending; it would hang if the RPC waited
    // for the Pipeline write.
    await expect(instance.ingestSessionMetrics(makeValidSessionMetrics())).resolves.toBeUndefined();
    expect(aeSpy.writeDataPoint).toHaveBeenCalledOnce();
    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    expect(scheduled).toHaveLength(1);

    finishSend();
    await Promise.all(scheduled);
    expect(pipelineSpy.send.mock.calls[0][0][0]).toMatchObject({
      platform: 'cli',
      kilo_user_id: '',
    });
  });

  it('does not reject the RPC when the Pipeline send rejects, and logs it without identifiers', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    pipelineSpy.send.mockRejectedValueOnce(new TypeError('stream unavailable after 120s'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = makeTestEnv({
      O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
    });
    const ctx = createExecutionContext();
    const scheduled = trackWaitUntil(ctx);
    const instance = new Worker(ctx, env);

    await expect(instance.ingestSessionMetrics(makeValidSessionMetrics())).resolves.toBeUndefined();
    expect(scheduled).toHaveLength(1);
    await Promise.all(scheduled);

    expect(aeSpy.writeDataPoint).toHaveBeenCalledOnce();
    expect(JSON.parse(errorLog.mock.calls[0][0] as string)).toMatchObject({
      event: 'o11y_metrics_export_failed',
      stream: 'session_metrics',
      durationMs: expect.any(Number) as number,
      errorClass: 'TypeError',
    });
    const logged = errorLog.mock.calls.map(([line]) => String(line)).join('\n');
    for (const privateValue of [
      'user_123',
      'org_456',
      'ses_01234567890123456789012345',
      'stream unavailable after 120s',
    ]) {
      expect(logged).not.toContain(privateValue);
    }
  });

  it('replaces an identifier-shaped error name with a generic error class', async () => {
    const pipelineSpy = makePipelineSpy();
    const sendError = new Error('stream unavailable');
    sendError.name = 'ses_01234567890123456789012345';
    pipelineSpy.send.mockRejectedValueOnce(sendError);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = makeTestEnv({
      SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
    });
    const ctx = createExecutionContext();
    const scheduled = trackWaitUntil(ctx);
    const instance = new Worker(ctx, env);

    await instance.ingestSessionMetrics(makeValidSessionMetrics());
    await Promise.all(scheduled);

    const line = String(errorLog.mock.calls[0][0]);
    expect(JSON.parse(line)).toMatchObject({
      event: 'o11y_metrics_export_failed',
      stream: 'session_metrics',
      errorClass: 'Error',
    });
    expect(line).not.toContain('ses_01234567890123456789012345');
  });

  it('logs a slow Pipeline send with its duration and no identifiers', async () => {
    const pipelineSpy = makePipelineSpy();
    let finishSend!: () => void;
    pipelineSpy.send.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishSend = resolve;
        })
    );
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = makeTestEnv({
      SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
    });
    const ctx = createExecutionContext();
    const scheduled = trackWaitUntil(ctx);
    const instance = new Worker(ctx, env);

    await instance.ingestSessionMetrics(makeValidSessionMetrics());
    now += 30_000;
    finishSend();
    await Promise.all(scheduled);

    expect(JSON.parse(warnLog.mock.calls[0][0] as string)).toEqual({
      event: 'o11y_metrics_export_slow',
      stream: 'session_metrics',
      durationMs: 30_000,
    });
  });

  it('logs a slow Pipeline send that is still pending at the threshold, once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const pipelineSpy = makePipelineSpy();
      let finishSend!: () => void;
      pipelineSpy.send.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finishSend = resolve;
          })
      );
      const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const env = makeTestEnv({
        SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
      });
      const ctx = createExecutionContext();
      const scheduled = trackWaitUntil(ctx);
      const instance = new Worker(ctx, env);

      await instance.ingestSessionMetrics(makeValidSessionMetrics());
      await vi.advanceTimersByTimeAsync(5_000);

      expect(JSON.parse(warnLog.mock.calls[0][0] as string)).toEqual({
        event: 'o11y_metrics_export_slow',
        stream: 'session_metrics',
        durationMs: 5_000,
      });
      expect(scheduled).toHaveLength(1);

      finishSend();
      await Promise.all(scheduled);
      expect(warnLog).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes session metrics to Analytics Engine and Pipeline', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
    });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    await instance.ingestSessionMetrics(makeValidSessionMetrics());
    await waitOnExecutionContext(ctx);

    expect(aeSpy.writeDataPoint).toHaveBeenCalledOnce();
    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.indexes).toEqual(['cli']);
    expect(call.blobs).toEqual(['completed', 'cli', 'organization', '', 'anthropic']);
    expect(call.doubles).toEqual([60000, 1500, 5, 12, 2, 21000, 0.15, 1, 0, 1, 1, 0]);

    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    expect(pipelineSpy.send.mock.calls[0][0]).toEqual([
      {
        platform: 'cli',
        termination_reason: 'completed',
        organization_id: 'org_456',
        kilo_user_id: '',
        model: 'anthropic/claude-sonnet-4',
        session_duration_ms: 60000,
        time_to_first_response_ms: 1500,
        total_turns: 5,
        total_steps: 12,
        total_errors: 2,
        total_tokens: 21000,
        total_cost: 0.15,
        compaction_count: 1,
        stuck_tool_call_count: 0,
        auto_compaction_count: 1,
        metrics_bounded: false,
        ingest_version: 1,
        created_at: expect.any(Number) as number,
      },
    ]);
  });

  it('redacts synthetic canary user and session markers from exported stream records', async () => {
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
    });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    await instance.ingestSessionMetrics({
      ...makeValidSessionMetrics(),
      kiloUserId: 'canary-user-marker',
      sessionId: 'canary-session-marker',
      organizationId: 'org_456',
    });
    await waitOnExecutionContext(ctx);

    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    const exported = pipelineSpy.send.mock.calls[0][0][0];
    expect(exported.kilo_user_id).toBe('');
    expect(exported).not.toHaveProperty('session_id');
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('canary-user-marker');
    expect(serialized).not.toContain('canary-session-marker');
  });

  it('uses empty string for missing organizationId in AE', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    const params = makeValidSessionMetrics();
    delete (params as Record<string, unknown>).organizationId;
    await instance.ingestSessionMetrics(params);

    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.blobs[2]).toBe('');
  });

  it('uses -1 for missing timeToFirstResponseMs', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    const params = makeValidSessionMetrics();
    delete (params as Record<string, unknown>).timeToFirstResponseMs;
    await instance.ingestSessionMetrics(params);

    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.doubles[1]).toBe(-1);
  });

  it('marks a record whose counted figures cover only part of the session', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
    });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    await instance.ingestSessionMetrics({
      ...makeValidSessionMetrics(),
      metricsBounded: true,
    });
    await waitOnExecutionContext(ctx);

    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.doubles[11]).toBe(1);
    expect(pipelineSpy.send).toHaveBeenCalledOnce();
    expect(pipelineSpy.send.mock.calls[0][0][0]).toMatchObject({
      metrics_bounded: true,
    });
  });

  it('defaults ingestVersion to 0 when omitted', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    const params = makeValidSessionMetrics();
    delete (params as Record<string, unknown>).ingestVersion;
    await instance.ingestSessionMetrics(params);

    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.doubles[10]).toBe(0);
  });

  it('uses empty string for missing model in AE', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({ O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    const params = makeValidSessionMetrics();
    delete (params as Record<string, unknown>).model;
    await instance.ingestSessionMetrics(params);

    const call = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(call.blobs[4]).toBe('');
  });

  it('bounds the Analytics Engine platform index to known platforms and unknown', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const pipelineSpy = makePipelineSpy();
    const env = makeTestEnv({
      O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
      SESSION_METRICS_STREAM: pipelineSpy as unknown as Env['SESSION_METRICS_STREAM'],
    });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    await instance.ingestSessionMetrics({
      ...makeValidSessionMetrics(),
      platform: '  VSCODE  ',
    });
    await waitOnExecutionContext(ctx);

    const normalizedCall = aeSpy.writeDataPoint.mock.calls[0][0];
    expect(normalizedCall.indexes).toEqual(['vscode']);
    // The Analytics Engine label is bounded to the canonical platform; the stream keeps raw input.
    expect(normalizedCall.blobs[1]).toBe('vscode');
    expect(pipelineSpy.send.mock.calls[0][0][0]).toMatchObject({ platform: '  VSCODE  ' });

    const arbitraryPlatforms = [
      '__proto__',
      'constructor',
      'toString',
      'x'.repeat(256),
      'client-a',
      'client-b',
    ];
    for (const platform of arbitraryPlatforms) {
      await instance.ingestSessionMetrics({ ...makeValidSessionMetrics(), platform });
    }
    await waitOnExecutionContext(ctx);

    const arbitraryIndexes = aeSpy.writeDataPoint.mock.calls
      .slice(1)
      .map(call => call[0].indexes[0]);
    expect(arbitraryIndexes).toEqual(arbitraryPlatforms.map(() => 'unknown'));
    expect(new Set(arbitraryIndexes).size).toBe(1);
  });

  it('bounds all Analytics Engine string labels across arbitrary platforms, identifiers, and models', async () => {
    const aeSpy = makeWriteDataPointSpy();
    const env = makeTestEnv({
      O11Y_SESSION_METRICS: aeSpy as unknown as AnalyticsEngineDataset,
    });
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    const platforms = [
      '__proto__',
      'constructor',
      '  VSCODE  ',
      'client-a',
      'client-b',
      'x'.repeat(256),
    ];
    const organizations = ['org_1', 'org_2', 'org_3', '   ', '', 'org_6'];
    const users = ['user_1', 'user_2', 'user_3', 'canary-user-marker', 'user_5', 'user_6'];
    const models = [
      'anthropic/claude-sonnet-4',
      'vendor-a/private-model',
      'custom-slug',
      'OTHER/router',
      '',
      'custom-router/model',
    ];

    for (let i = 0; i < platforms.length; i++) {
      await instance.ingestSessionMetrics({
        ...makeValidSessionMetrics(),
        platform: platforms[i],
        organizationId: organizations[i],
        kiloUserId: users[i],
        model: models[i],
      });
    }
    await waitOnExecutionContext(ctx);

    const calls = aeSpy.writeDataPoint.mock.calls.flatMap(([event]) => (event ? [event] : []));
    expect(calls).toHaveLength(platforms.length);
    const platformLabels = calls.map(call => call.indexes?.[0]);
    const platformBlobs = calls.map(call => call.blobs?.[1]);
    expect(new Set(platformLabels).size).toBeLessThanOrEqual(2);
    expect(new Set(platformBlobs).size).toBeLessThanOrEqual(2);
    for (const label of [...platformLabels, ...platformBlobs]) {
      expect(['vscode', 'unknown']).toContain(label);
    }
    expect(new Set(calls.map(call => call.blobs?.[2])).size).toBeLessThanOrEqual(2);
    for (const call of calls) {
      expect(['', 'organization']).toContain(call.blobs?.[2]);
      expect(call.blobs?.[3]).toBe('');
      expect(['', 'anthropic', 'other']).toContain(call.blobs?.[4]);
    }
    const serialized = JSON.stringify(calls);
    for (const raw of [
      'org_1',
      'org_2',
      'user_1',
      'canary-user-marker',
      'vendor-a/private-model',
      'custom-slug',
    ]) {
      expect(serialized).not.toContain(raw);
    }
  });

  it('rejects invalid session metrics', async () => {
    const env = makeTestEnv();
    const ctx = createExecutionContext();
    const instance = new Worker(ctx, env);

    await expect(instance.ingestSessionMetrics({} as never)).rejects.toThrow();
  });
});
