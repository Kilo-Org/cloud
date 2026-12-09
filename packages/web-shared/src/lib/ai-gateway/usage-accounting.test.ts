import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { captureException, captureMessage } from '@sentry/nextjs';
import { after } from 'next/server';
import * as sharedUsage from './processUsage.shared';
import type { MicrodollarUsageContext, MicrodollarUsageStats } from './processUsage.types';
import { createMockUsageContext } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import type { Provider } from './providers/types';
import { createUserOpenRouterProvider } from './providers/definitions/openrouter';
import { createUserVercelAiGatewayProvider } from './providers/definitions/vercel';
import {
  countAndStoreFimUsage,
  countAndStoreEmbeddingUsage,
  countAndStoreTranscriptionUsage,
  parseEmbeddingUsageFromResponse,
  parseTranscriptionUsageFromResponse,
} from './usage-accounting';
import { createControlledClock } from '@kilocode/web-shared/tests/helpers/timed-body.helper';

// `countAndStoreFimUsage` schedules the usage write through `next/server`'s
// `after()` post-response hook, which only works in a request context. Replace
// it with an immediate invocation so the test can await the work synchronously.
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn((work: Promise<unknown> | (() => Promise<unknown>)) => {
    void (typeof work === 'function' ? work() : work);
  }),
}));

// Capture writes that would otherwise hit the database. The helper passes
// the final, post-zeroing `usageStats` to the billing wrapper, so spying
// here lets us assert on the persisted billing shape directly.
const mockedLogMicrodollarUsage = jest.fn(
  async (_stats: MicrodollarUsageStats, _ctx: MicrodollarUsageContext) => null
);
const mockedProcessTokenData = jest.fn(
  async (
    _stats: MicrodollarUsageStats | null,
    _ctx: MicrodollarUsageContext,
    _servingProvider?: Provider
  ) => {}
);
jest.mock('./processUsage', () => ({
  ...(jest.requireActual('./processUsage') as Record<string, unknown>),
  logMicrodollarUsageAndReportToBouncer: (
    stats: MicrodollarUsageStats,
    ctx: MicrodollarUsageContext
  ) => mockedLogMicrodollarUsage(stats, ctx),
  processTokenData: (
    stats: MicrodollarUsageStats | null,
    ctx: MicrodollarUsageContext,
    servingProvider?: Provider
  ) => mockedProcessTokenData(stats, ctx, servingProvider),
}));

jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

jest.mock('./processUsage.shared', () => {
  const actual = jest.requireActual<typeof sharedUsage>('./processUsage.shared');
  return {
    ...actual,
    computeOpenRouterCostFields: jest.fn(actual.computeOpenRouterCostFields),
    selectUsageCostFields: jest.fn(actual.selectUsageCostFields),
  };
});

const clock = createControlledClock();

const waitForUsageWrite = () => new Promise(resolve => setImmediate(resolve));

describe('countAndStoreEmbeddingUsage', () => {
  beforeEach(() => {
    mockedLogMicrodollarUsage.mockClear();
    mockedProcessTokenData.mockClear();
    jest.mocked(after).mockClear();
    jest.mocked(sharedUsage.selectUsageCostFields).mockClear();
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();
  });

  describe.each(['openrouter', 'vercel'] as const)('%s generation recovery', provider => {
    const servingProvider =
      provider === 'openrouter'
        ? createUserOpenRouterProvider('test-openrouter-key')
        : createUserVercelAiGatewayProvider('test-vercel-key');

    it.each([
      { name: 'missing body', body: () => null },
      { name: 'invalid JSON', body: () => 'invalid JSON' },
      { name: 'unexpected shape', body: () => '{"usage":[]}' },
      {
        name: 'read interruption',
        body: () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
      },
    ])(
      'passes $name to generation accounting with the header id and response status',
      async ({ body }) => {
        const context: MicrodollarUsageContext = {
          ...createMockUsageContext('embedding-user', 'unused@example.com', 0),
          api_kind: 'embeddings',
          provider,
          requested_model: 'test/embedding',
          status_code: 200,
          user_byok: true,
        };
        countAndStoreEmbeddingUsage(
          new Response(body(), {
            status: 202,
            headers: { 'x-generation-id': 'embedding-generation' },
          }),
          context,
          undefined,
          servingProvider
        );
        await waitForUsageWrite();

        expect(mockedProcessTokenData).toHaveBeenCalledTimes(1);
        expect(mockedProcessTokenData).toHaveBeenCalledWith(
          expect.objectContaining({
            messageId: 'embedding-generation',
            status_code: 202,
            hasError: true,
            model: null,
            responseContent: '',
            inputTokens: 0,
            outputTokens: 0,
            cacheHitTokens: 0,
            cacheWriteTokens: 0,
            cost_mUsd: 0,
            is_byok: null,
          }),
          context,
          servingProvider
        );
        expect(mockedProcessTokenData.mock.calls[0][2]).toBe(servingProvider);
        expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
        expect(sharedUsage.selectUsageCostFields).not.toHaveBeenCalled();
      }
    );

    it('does not swallow generation-accounting failures after parse recovery', async () => {
      const accountingError = new Error('generation accounting failed');
      mockedProcessTokenData.mockRejectedValueOnce(accountingError);
      countAndStoreEmbeddingUsage(
        new Response('invalid JSON', { headers: { 'x-generation-id': 'embedding-generation' } }),
        {
          ...createMockUsageContext('embedding-user', 'unused@example.com', 0),
          api_kind: 'embeddings',
          provider,
        },
        undefined
      );

      await expect(jest.mocked(after).mock.calls[0][0]).rejects.toBe(accountingError);
      expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
    });

    it('keeps successfully parsed embeddings on the direct pricing path', async () => {
      const context: MicrodollarUsageContext = {
        ...createMockUsageContext('embedding-user', 'unused@example.com', 0),
        api_kind: 'embeddings',
        provider,
        requested_model: 'test/embedding',
      };
      const upstreamCost =
        provider === 'openrouter'
          ? { usage: { prompt_tokens: 10, cost: 0.001, is_byok: false } }
          : {
              usage: { prompt_tokens: 10 },
              providerMetadata: { gateway: { cost: '0.001', marketCost: '0.001' } },
            };
      countAndStoreEmbeddingUsage(
        Response.json({ id: 'embedding-body-id', model: 'test/embedding', ...upstreamCost }),
        context,
        undefined,
        servingProvider
      );
      await waitForUsageWrite();

      expect(mockedLogMicrodollarUsage).toHaveBeenCalledTimes(1);
      expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'embedding-body-id',
          status_code: 200,
          hasError: false,
          inputTokens: 10,
          outputTokens: 0,
          cost_mUsd: 1000,
          market_cost: 1000,
        }),
        context
      );
      expect(mockedProcessTokenData).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  it('hands the read body and the billed stats to the response', async () => {
    const usageContext: MicrodollarUsageContext = {
      ...createMockUsageContext('user-id', 'embedding@example.com', 0),
      api_kind: 'embeddings',
      requested_model: 'test/embedding',
    };
    const text = JSON.stringify({
      id: 'embedding-id',
      model: 'test/embedding',
      usage: { prompt_tokens: 10, cost: 0.001, is_byok: false },
    });

    const accounting = countAndStoreEmbeddingUsage(new Response(text), usageContext, undefined);
    await accounting.usagePromise;

    await expect(accounting.bodyPromise).resolves.toEqual({
      text,
      json: { value: JSON.parse(text) },
    });
    const billed = await accounting.pricedStatsPromise;
    expect(billed).toMatchObject({ cost_mUsd: 1000, market_cost: 1000 });
    expect(mockedLogMicrodollarUsage.mock.calls[0]?.[0]).toBe(billed);
  });

  it('rejects the read body and prices nothing when the body cannot be read', async () => {
    const readError = new TypeError('terminated');
    const accounting = countAndStoreEmbeddingUsage(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(readError);
          },
        })
      ),
      {
        ...createMockUsageContext('user-id', 'embedding@example.com', 0),
        api_kind: 'embeddings',
      },
      undefined
    );
    await accounting.usagePromise;

    await expect(accounting.bodyPromise).rejects.toBe(readError);
    await expect(accounting.pricedStatsPromise).resolves.toBeNull();
    expect(mockedProcessTokenData).toHaveBeenCalledTimes(1);
  });

  it.each([400, 429])(
    'records an upstream %i error body as errored usage without reporting it',
    async status => {
      const usageContext: MicrodollarUsageContext = {
        ...createMockUsageContext('user-id', 'embedding@example.com', 0),
        api_kind: 'embeddings',
        requested_model: 'test/embedding',
        status_code: status,
      };
      const response = new Response(
        JSON.stringify({ error: { code: status, message: 'upstream rejected the request' } }),
        { status }
      );

      countAndStoreEmbeddingUsage(response, usageContext, undefined);
      await new Promise(resolve => setImmediate(resolve));

      expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          hasError: true,
          model: null,
          inputTokens: 0,
          cost_mUsd: 0,
          status_code: status,
        }),
        usageContext
      );
      expect(captureMessage).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['an empty body', ''],
    ['an HTML error page', '<html><body>502 Bad Gateway</body></html>'],
  ])('records an upstream error with %s as errored usage without reporting it', async (_, body) => {
    const usageContext: MicrodollarUsageContext = {
      ...createMockUsageContext('user-id', 'embedding@example.com', 0),
      api_kind: 'embeddings',
      requested_model: 'test/embedding',
      status_code: 502,
    };

    countAndStoreEmbeddingUsage(new Response(body, { status: 502 }), usageContext, undefined);
    await new Promise(resolve => setImmediate(resolve));

    expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
      expect.objectContaining({ hasError: true, inputTokens: 0, cost_mUsd: 0, status_code: 502 }),
      usageContext
    );
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('reports a successful response without usage', async () => {
    const usageContext: MicrodollarUsageContext = {
      ...createMockUsageContext('user-id', 'embedding@example.com', 0),
      api_kind: 'embeddings',
      requested_model: 'test/embedding',
      status_code: 200,
    };
    const response = new Response(JSON.stringify({ id: 'embedding-id', model: 'test/embedding' }));

    countAndStoreEmbeddingUsage(response, usageContext, undefined);
    await new Promise(resolve => setImmediate(resolve));

    expect(captureMessage).toHaveBeenCalledWith(
      'SUSPICIOUS: No embedding usage information',
      expect.anything()
    );
  });

  it.each([
    { is_free: false, user_byok: false, expectedCost: 1000 },
    { is_free: true, user_byok: false, expectedCost: 0 },
    { is_free: false, user_byok: true, expectedCost: 0 },
  ])('uses the free/BYOK snapshots for embedding cost: %j', async testCase => {
    const usageContext: MicrodollarUsageContext = {
      ...createMockUsageContext('user-id', 'embedding@example.com', 0),
      api_kind: 'embeddings',
      requested_model: 'test/embedding',
      is_free: testCase.is_free,
      user_byok: testCase.user_byok,
    };
    const response = new Response(
      JSON.stringify({
        id: 'embedding-id',
        model: 'test/embedding',
        usage: { prompt_tokens: 10, cost: 0.001 },
      })
    );

    countAndStoreEmbeddingUsage(response, usageContext, undefined);
    await new Promise(resolve => setImmediate(resolve));

    expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
      expect.objectContaining({ cost_mUsd: testCase.expectedCost, market_cost: 1000 }),
      usageContext
    );
  });
});

describe.each([
  {
    apiKind: 'embeddings' as const,
    countUsage: countAndStoreEmbeddingUsage,
    recordedStats: () => mockedLogMicrodollarUsage.mock.calls[0]?.[0],
    chunks: [
      [500, '{"id":"embedding-timed","model":"test/embedding",'],
      [540, '"usage":{"prompt_tokens":10,"cost":0.001,"is_byok":false}}'],
    ] satisfies [number, string][],
  },
  {
    apiKind: 'audio_transcriptions' as const,
    countUsage: countAndStoreTranscriptionUsage,
    recordedStats: () => mockedProcessTokenData.mock.calls[0]?.[0],
    chunks: [
      [500, '{"id":"transcription-timed","model":"test/transcribe",'],
      [540, '"text":"hello","usage":{"cost":0.001,"is_byok":false}}'],
    ] satisfies [number, string][],
  },
])('$apiKind response timing', ({ apiKind, countUsage, recordedStats, chunks }) => {
  beforeEach(() => {
    mockedLogMicrodollarUsage.mockClear();
    mockedProcessTokenData.mockClear();
  });

  it('measures the response from the request start', async () => {
    const clockSpy = clock.install();
    try {
      countUsage(
        new Response(clock.bodyArrivingAt(chunks)),
        {
          ...createMockUsageContext('timing-user', 'unused@example.com', 0),
          api_kind: apiKind,
          requested_model: 'test/model',
          requestStartedAt: 200,
        },
        undefined
      );
      await waitForUsageWrite();
    } finally {
      clockSpy.mockRestore();
    }

    expect(recordedStats()).toMatchObject({ latency: 300, generation_time: 40 });
  });
});

describe.each(['openrouter', 'vercel'] as const)(
  'countAndStoreTranscriptionUsage %s credentials',
  provider => {
    beforeEach(() => {
      mockedProcessTokenData.mockClear();
    });

    it.each([
      { name: 'parse recovery', body: 'invalid JSON', hasError: true, inputTokens: 0 },
      {
        name: 'successful parsing',
        body: JSON.stringify({
          text: 'transcription',
          usage: { input_tokens: 10, output_tokens: 4, cost: 0, is_byok: true },
        }),
        hasError: false,
        inputTokens: 10,
      },
    ])(
      'forwards the exact serving provider after $name',
      async ({ body, hasError, inputTokens }) => {
        const servingProvider =
          provider === 'openrouter'
            ? createUserOpenRouterProvider('test-openrouter-key')
            : createUserVercelAiGatewayProvider('test-vercel-key');
        const context: MicrodollarUsageContext = {
          ...createMockUsageContext('audio-user', 'unused@example.com', 0),
          api_kind: 'audio_transcriptions',
          provider,
          user_byok: true,
        };
        countAndStoreTranscriptionUsage(
          new Response(body, { status: 202, headers: { 'x-generation-id': 'audio-generation' } }),
          context,
          undefined,
          servingProvider
        );
        await waitForUsageWrite();

        expect(mockedProcessTokenData).toHaveBeenCalledTimes(1);
        expect(mockedProcessTokenData).toHaveBeenCalledWith(
          expect.objectContaining({
            messageId: 'audio-generation',
            status_code: 202,
            hasError,
            inputTokens,
          }),
          context,
          servingProvider
        );
        expect(mockedProcessTokenData.mock.calls[0][2]).toBe(servingProvider);
      }
    );
  }
);

describe('countAndStoreFimUsage', () => {
  function makeUsageContext(
    overrides: Partial<MicrodollarUsageContext> = {}
  ): MicrodollarUsageContext {
    return {
      api_kind: 'fim_completions',
      kiloUserId: 'user-fim-test',
      provider: 'mistral',
      requested_model: 'mistralai/codestral-2508',
      promptInfo: { system_prompt_length: 0, system_prompt_kind: null },
      max_tokens: 100,
      fraudHeaders: {},
      isStreaming: false,
      organizationId: undefined,
      prior_microdollar_usage: 0,
      posthog_distinct_id: undefined,
      project_id: null,
      status_code: 200,
      editor_name: null,
      machine_id: null,
      user_byok: false,
      is_free: false,
      has_tools: false,
      feature: null,
      session_id: null,
      mode: null,
      auto_model: null,
      reasoning_setting: null,
      inference_region: null,
      ttfb_ms: null,
      ...overrides,
    } as MicrodollarUsageContext;
  }

  function makeUpstreamResponse(): Response {
    return new Response(
      JSON.stringify({
        id: 'fim-test',
        model: 'codestral-2508',
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 100,
          total_tokens: 1_100,
        },
        choices: [{ text: 'completion' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }

  beforeEach(() => {
    mockedLogMicrodollarUsage.mockClear();
    mockedLogMicrodollarUsage.mockResolvedValue(null);
  });

  it('bills the Codestral model', async () => {
    countAndStoreFimUsage(makeUpstreamResponse(), makeUsageContext(), undefined);

    await new Promise(resolve => setImmediate(resolve));

    const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
    expect(stats.cost_mUsd).toBe(390);
    expect(stats.market_cost).toBe(390);
  });

  it.each([
    { user_byok: true, is_free: false },
    { user_byok: false, is_free: true },
  ])('does not bill BYOK or free requests: %j', async overrides => {
    countAndStoreFimUsage(makeUpstreamResponse(), makeUsageContext(overrides), undefined);

    await new Promise(resolve => setImmediate(resolve));

    const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
    expect(stats.cost_mUsd).toBe(0);
    expect(stats.market_cost).toBe(390);
  });

  it('accounts for a malformed successful response instead of dropping the request', async () => {
    jest.mocked(captureException).mockClear();
    const response = new Response('not JSON');

    countAndStoreFimUsage(response, makeUsageContext(), undefined);
    await waitForUsageWrite();

    expect(captureException).toHaveBeenCalledWith(
      new Error('Unable to read or parse upstream usage response'),
      expect.objectContaining({
        tags: { source: 'usage_response_parsing', api_kind: 'fim_completions' },
      })
    );
    expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
      expect.objectContaining({ hasError: true, cost_mUsd: 0, status_code: 200 }),
      expect.anything()
    );
  });

  const rootZodIssue = { errorName: 'ZodError', issues: [{ path: '', code: 'invalid_type' }] };
  it.each([
    ['not JSON containing private-response-content', { errorName: 'SyntaxError' }],
    ['null', rootZodIssue],
    ['false', rootZodIssue],
    ['[]', rootZodIssue],
    ['42', rootZodIssue],
    [
      '{"usage":{"prompt_tokens":"private-response-content","completion_tokens":1}}',
      { errorName: 'ZodError', issues: [{ path: 'usage.prompt_tokens', code: 'invalid_type' }] },
    ],
    [
      '{"choices":{"text":"private-response-content"}}',
      { errorName: 'ZodError', issues: [{ path: 'choices', code: 'invalid_type' }] },
    ],
    [
      '{"choices":[{"delta":[]}]}',
      { errorName: 'ZodError', issues: [{ path: 'choices.0.delta', code: 'invalid_type' }] },
    ],
  ])('retains later FIM usage after a malformed event: %s', async (malformedEvent, readError) => {
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();
    countAndStoreFimUsage(
      new Response(
        `data: ${malformedEvent}\n\n` +
          'data: {"id":"fim-recovered","model":"codestral-2508","choices":[{"text":"completion"}],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\n' +
          'data: [DONE]\n\n'
      ),
      makeUsageContext({ isStreaming: true }),
      undefined
    );
    await waitForUsageWrite();

    expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        hasError: true,
        messageId: 'fim-recovered',
        responseContent: 'completion',
        inputTokens: 1000,
        outputTokens: 100,
        cost_mUsd: 390,
      }),
      expect.anything()
    );
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith('Malformed upstream usage SSE events', {
      level: 'error',
      tags: { source: 'usage_stream_parsing' },
      extra: {
        messageId: 'fim-recovered',
        model: 'codestral-2508',
        malformedEventCount: 1,
        ...readError,
      },
    });
    expect(captureException).not.toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(captureMessage).mock.calls)).not.toContain(
      'private-response-content'
    );
  });

  it('does not treat a null stream error as a failure', async () => {
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();
    countAndStoreFimUsage(
      new Response(
        'data: {"error":null}\n\n' +
          'data: {}\n\n' +
          'data: {"id":"fim-ok","model":"codestral-2508","error":null,"usage":{"prompt_tokens":1000,"completion_tokens":100},"choices":[]}\n\n'
      ),
      makeUsageContext({ isStreaming: true }),
      undefined
    );
    await waitForUsageWrite();

    expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
      expect.objectContaining({ hasError: false, cost_mUsd: 390 }),
      expect.anything()
    );
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    { error: { code: 429, message: 'rate limited' }, userByok: false, captured: false },
    { error: { code: 503, message: 'overloaded' }, userByok: false, captured: false },
    { error: { type: 'server_error', message: 'failed' }, userByok: false, captured: false },
    { error: { code: 401, message: 'invalid key' }, userByok: false, captured: true },
    { error: { type: 'billing_error', message: 'no credit' }, userByok: false, captured: true },
    { error: { code: 401, message: 'invalid key' }, userByok: true, captured: false },
    { error: { type: 'billing_error', message: 'no credit' }, userByok: true, captured: false },
  ])('filters upstream FIM stream errors: %j', async ({ error, userByok, captured }) => {
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      countAndStoreFimUsage(
        new Response(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`),
        makeUsageContext({ isStreaming: true, user_byok: userByok }),
        undefined
      );
      await waitForUsageWrite();

      expect(captureException).toHaveBeenCalledTimes(captured ? 1 : 0);
      expect(warn).toHaveBeenCalledTimes(captured ? 0 : 1);
      expect(captureMessage).not.toHaveBeenCalled();
      expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
        expect.objectContaining({ hasError: true, cost_mUsd: 0, status_code: error.code ?? 200 }),
        expect.anything()
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('preserves partial usage when an upstream FIM stream fails', async () => {
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();
    countAndStoreFimUsage(
      new Response(
        'data: {"id":"fim-partial","model":"codestral-2508","choices":[{"text":"partial"}],"usage":{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100}}\n\n' +
          'data: {"error":{"code":503,"message":"overloaded"}}\n\n'
      ),
      makeUsageContext({ isStreaming: true }),
      undefined
    );
    await waitForUsageWrite();

    expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        hasError: true,
        messageId: 'fim-partial',
        responseContent: 'partial',
        inputTokens: 1000,
        outputTokens: 100,
        cost_mUsd: 390,
        status_code: 503,
      }),
      expect.anything()
    );
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('still reports a successful FIM stream without usage', async () => {
    jest.mocked(captureMessage).mockClear();
    countAndStoreFimUsage(
      new Response('data: {"model":"codestral-2508","choices":[]}\n\n'),
      makeUsageContext({ isStreaming: true }),
      undefined
    );
    await waitForUsageWrite();

    expect(captureMessage).toHaveBeenCalledWith(
      'SUSPICIOUS: No usage info in FIM stream',
      expect.anything()
    );
  });

  describe('response timing', () => {
    let clockSpy: ReturnType<typeof clock.install>;

    beforeEach(() => {
      clockSpy = clock.install();
      jest.mocked(captureMessage).mockClear();
    });

    afterEach(() => {
      clockSpy.mockRestore();
    });

    it('measures a JSON response from the request start', async () => {
      const body = clock.bodyArrivingAt([
        [400, '{"id":"fim-test","model":"codestral-2508",'],
        [450, '"usage":{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100},'],
        [460, '"choices":[{"text":"completion"}]}'],
      ]);

      countAndStoreFimUsage(
        new Response(body),
        makeUsageContext({ requestStartedAt: 100 }),
        undefined
      );
      await waitForUsageWrite();

      const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
      expect(stats).toMatchObject({
        latency: 300,
        generation_time: 60,
        cost_mUsd: 390,
      });
    });

    it('measures a streamed response by its SSE events', async () => {
      const body = clock.bodyArrivingAt([
        [300, ': keep-alive\n\n'],
        [
          350,
          'data: {"id":"fim-test","model":"codestral-2508","choices":[{"delta":{"content":"comp"}}]}\n\n',
        ],
        [
          700,
          'data: {"id":"fim-test","model":"codestral-2508","choices":[{"delta":{"content":"letion"}}],"usage":{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100}}\n\n',
        ],
        [720, 'data: [DONE]\n\n'],
      ]);

      countAndStoreFimUsage(
        new Response(body),
        makeUsageContext({
          provider: 'mistral',
          requested_model: 'mistralai/codestral-2508',
          isStreaming: true,
          requestStartedAt: 50,
        }),
        undefined
      );
      await waitForUsageWrite();

      const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
      expect(stats).toMatchObject({
        responseContent: 'completion',
        hasError: false,
        latency: 300,
        generation_time: 370,
        cost_mUsd: 390,
      });
    });

    it('times a streamed response from its first generated token', async () => {
      const body = clock.bodyArrivingAt([
        [
          100,
          'data: {"id":"fim-test","model":"codestral-2508","choices":[{"delta":{"role":"assistant","content":""}}]}\n\n',
        ],
        [
          2_000,
          'data: {"id":"fim-test","model":"codestral-2508","choices":[{"delta":{"content":"completion"}}]}\n\n',
        ],
        [
          2_100,
          'data: {"id":"fim-test","model":"codestral-2508","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100}}\n\n',
        ],
      ]);

      countAndStoreFimUsage(
        new Response(body),
        makeUsageContext({ provider: 'mistral', isStreaming: true, requestStartedAt: 0 }),
        undefined
      );
      await waitForUsageWrite();

      const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
      expect(stats).toMatchObject({ latency: 2_000, generation_time: 100 });
    });

    it('reports no timing for a streamed response without generated tokens', async () => {
      const body = clock.bodyArrivingAt([
        [
          100,
          'data: {"id":"fim-test","model":"codestral-2508","choices":[{"delta":{"role":"assistant","content":""}}]}\n\n',
        ],
        [
          300,
          'data: {"id":"fim-test","model":"codestral-2508","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":0,"total_tokens":1000}}\n\n',
        ],
      ]);

      countAndStoreFimUsage(
        new Response(body),
        makeUsageContext({ provider: 'mistral', isStreaming: true, requestStartedAt: 0 }),
        undefined
      );
      await waitForUsageWrite();

      const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
      expect(stats).toMatchObject({ latency: null, generation_time: null });
    });

    it('records an interrupted stream as an error', async () => {
      const body = clock.bodyArrivingAt(
        [
          [
            200,
            'data: {"id":"fim-test","model":"codestral-2508","choices":[{"delta":{"content":"comp"}}]}\n\n',
          ],
        ],
        new TypeError('terminated')
      );

      countAndStoreFimUsage(
        new Response(body),
        makeUsageContext({ provider: 'mistral', isStreaming: true, requestStartedAt: 0 }),
        undefined
      );
      await waitForUsageWrite();

      const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
      expect(stats).toMatchObject({
        hasError: true,
        latency: 200,
        generation_time: 0,
        cost_mUsd: 0,
      });
      expect(captureMessage).not.toHaveBeenCalled();
    });
  });
});

describe.each<{
  apiKind: MicrodollarUsageContext['api_kind'];
  countUsage: typeof countAndStoreFimUsage;
}>([
  { apiKind: 'fim_completions', countUsage: countAndStoreFimUsage },
  { apiKind: 'embeddings', countUsage: countAndStoreEmbeddingUsage },
  { apiKind: 'audio_transcriptions', countUsage: countAndStoreTranscriptionUsage },
])('$apiKind upstream error accounting', ({ apiKind, countUsage }) => {
  beforeEach(() => {
    mockedLogMicrodollarUsage.mockClear();
    mockedProcessTokenData.mockClear();
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();
  });

  it.each([400, 401, 402, 403, 429, 502])(
    'does not re-report HTTP %i error bodies',
    async status => {
      const context = {
        ...createMockUsageContext('user-id', 'user@example.com', 0),
        api_kind: apiKind,
        provider: 'mistral',
        status_code: status,
      } satisfies MicrodollarUsageContext;

      for (const body of [
        JSON.stringify({ error: { message: 'rejected' } }),
        '',
        '<html>error</html>',
      ]) {
        countUsage(new Response(body, { status }), context, undefined);
        await waitForUsageWrite();
      }

      const storeUsage =
        apiKind === 'audio_transcriptions' ? mockedProcessTokenData : mockedLogMicrodollarUsage;
      expect(storeUsage).toHaveBeenCalledTimes(3);
      expect(storeUsage.mock.calls.at(-1)).toEqual([
        expect.objectContaining({ hasError: true, cost_mUsd: 0, status_code: status }),
        context,
        ...(apiKind === 'audio_transcriptions' ? [undefined] : []),
      ]);
      expect(captureException).not.toHaveBeenCalled();
      expect(captureMessage).not.toHaveBeenCalled();
    }
  );

  it.each(['missing', 'unreadable'])('accounts for a %s HTTP error body', async kind => {
    const body =
      kind === 'missing'
        ? null
        : new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error('upstream disconnected'));
            },
          });
    countUsage(
      new Response(body, { status: 429 }),
      {
        ...createMockUsageContext('user-id', 'user@example.com', 0),
        api_kind: apiKind,
        status_code: 429,
      },
      undefined
    );
    await waitForUsageWrite();

    const storeUsage =
      apiKind === 'audio_transcriptions' || apiKind === 'embeddings'
        ? mockedProcessTokenData
        : mockedLogMicrodollarUsage;
    expect(storeUsage.mock.calls[0]).toEqual([
      expect.objectContaining({ hasError: true, cost_mUsd: 0, status_code: 429 }),
      expect.anything(),
      ...(apiKind === 'audio_transcriptions' || apiKind === 'embeddings' ? [undefined] : []),
    ]);
    if (apiKind === 'embeddings') expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(
      new Error('Unable to read or parse upstream usage response'),
      expect.objectContaining({ tags: { source: 'usage_response_parsing', api_kind: apiKind } })
    );
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('still reports a malformed successful response', async () => {
    countUsage(
      new Response('not JSON'),
      {
        ...createMockUsageContext('user-id', 'user@example.com', 0),
        api_kind: apiKind,
        status_code: 200,
      },
      undefined
    );
    await waitForUsageWrite();

    expect(captureException).toHaveBeenCalledWith(
      new Error('Unable to read or parse upstream usage response'),
      expect.objectContaining({ tags: { source: 'usage_response_parsing', api_kind: apiKind } })
    );
    expect(captureMessage).not.toHaveBeenCalled();
  });
});

describe.each<{
  apiKind: MicrodollarUsageContext['api_kind'];
  countUsage: typeof countAndStoreFimUsage;
}>([
  { apiKind: 'fim_completions', countUsage: countAndStoreFimUsage },
  { apiKind: 'embeddings', countUsage: countAndStoreEmbeddingUsage },
  { apiKind: 'audio_transcriptions', countUsage: countAndStoreTranscriptionUsage },
])('$apiKind usage recovery', ({ apiKind, countUsage }) => {
  const makeContext = (): MicrodollarUsageContext => ({
    ...createMockUsageContext('usage-user', 'unused@example.com', 0),
    api_kind: apiKind,
    provider: 'mistral',
    status_code: 200,
    usageId: 'usage-recovery-id',
    organizationId: 'usage-organization',
    promptInfo: { system_prompt_length: 14, system_prompt_kind: null },
  });

  const validPayload = {
    model: 'test/model',
    text: 'transcription',
    choices: [{ text: 'completion', message: { content: 'edit' } }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 100,
      input_tokens: 10,
      output_tokens: 4,
      cost: 0.001,
      is_byok: false,
    },
    error: null,
  };

  beforeEach(() => {
    mockedLogMicrodollarUsage.mockClear();
    mockedProcessTokenData.mockClear();
    jest.mocked(after).mockClear();
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();
  });

  const rootZodIssue = { errorName: 'ZodError', issues: [{ path: '', code: 'invalid_type' }] };
  const invalidTokenPath =
    apiKind === 'audio_transcriptions' ? 'usage.input_tokens' : 'usage.prompt_tokens';

  it.each([
    { name: 'missing body', body: () => null, error: { errorName: 'Error' } },
    {
      name: 'read interruption',
      body: () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new TypeError('terminated private-response-content'));
          },
        }),
      error: { errorName: 'TypeError' },
    },
    {
      name: 'invalid JSON',
      body: () => 'invalid JSON private-response-content',
      error: { errorName: 'SyntaxError' },
    },
    { name: 'null', body: () => 'null', error: rootZodIssue },
    { name: 'array', body: () => '[]', error: rootZodIssue },
    { name: 'primitive', body: () => '42', error: rootZodIssue },
    {
      name: 'unexpected object',
      body: () => '{"unrecognized":"private-response-content"}',
      error: { errorName: 'Error' },
    },
    {
      name: 'invalid model type',
      body: () =>
        JSON.stringify({ ...validPayload, model: { secret: 'private-response-content' } }),
      error: { errorName: 'ZodError', issues: [{ path: 'model', code: 'invalid_type' }] },
    },
    {
      name: 'invalid token type',
      body: () =>
        JSON.stringify({
          ...validPayload,
          usage: {
            ...validPayload.usage,
            prompt_tokens: 'private-response-content',
            input_tokens: 'private-response-content',
          },
        }),
      error: {
        errorName: 'ZodError',
        issues: [{ path: invalidTokenPath, code: 'invalid_type' }],
      },
    },
  ])('persists errored usage for $name with sanitized diagnostics', async ({ body, error }) => {
    const context = makeContext();
    countUsage(
      new Response(body(), { headers: { 'x-generation-id': 'generation-recovery' } }),
      context,
      undefined
    );
    await waitForUsageWrite();

    const storeUsage =
      apiKind === 'audio_transcriptions' || apiKind === 'embeddings'
        ? mockedProcessTokenData
        : mockedLogMicrodollarUsage;
    expect(storeUsage).toHaveBeenCalledTimes(1);
    expect(storeUsage.mock.calls[0]).toEqual([
      expect.objectContaining({
        messageId: 'generation-recovery',
        hasError: true,
        inputTokens: 0,
        outputTokens: 0,
        cacheHitTokens: 0,
        cacheWriteTokens: 0,
        cost_mUsd: 0,
        status_code: 200,
      }),
      context,
      ...(apiKind === 'audio_transcriptions' || apiKind === 'embeddings' ? [undefined] : []),
    ]);
    if (apiKind === 'embeddings') expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      new Error('Unable to read or parse upstream usage response'),
      {
        tags: { source: 'usage_response_parsing', api_kind: apiKind },
        extra: {
          usageId: 'usage-recovery-id',
          kiloUserId: context.kiloUserId,
          organizationId: context.organizationId,
          provider: 'mistral',
          messageId: 'generation-recovery',
          ...error,
        },
      }
    );
    expect(JSON.stringify(jest.mocked(captureException).mock.calls)).not.toContain('private-');
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    { id: undefined, expectedId: 'generation-header' },
    { id: 'generation-body', expectedId: 'generation-body' },
  ])('uses the generation id $expectedId on successful usage', async ({ id, expectedId }) => {
    const context = makeContext();
    countUsage(
      new Response(JSON.stringify({ ...validPayload, id }), {
        headers: { 'x-generation-id': 'generation-header' },
      }),
      context,
      undefined
    );
    await waitForUsageWrite();

    const storeUsage =
      apiKind === 'audio_transcriptions' ? mockedProcessTokenData : mockedLogMicrodollarUsage;
    expect(storeUsage.mock.calls[0]).toEqual([
      expect.objectContaining({ messageId: expectedId, hasError: false }),
      context,
      ...(apiKind === 'audio_transcriptions' ? [undefined] : []),
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it('keeps the reported usage of a body without a model', async () => {
    const context = makeContext();
    const { model: _model, ...payloadWithoutModel } = validPayload;
    countUsage(new Response(JSON.stringify(payloadWithoutModel)), context, undefined);
    await waitForUsageWrite();

    const storeUsage =
      apiKind === 'audio_transcriptions' ? mockedProcessTokenData : mockedLogMicrodollarUsage;
    const stats = storeUsage.mock.calls[0]?.[0];
    expect(stats?.inputTokens).toBeGreaterThan(0);
    // Transcriptions fall back to the requested model; the others record the missing model as an error.
    if (apiKind !== 'audio_transcriptions') {
      expect(stats).toMatchObject({ model: null, hasError: true });
    }
    expect(captureException).not.toHaveBeenCalled();
  });

  it('does not recover from persistence failures', async () => {
    const accountingError = new Error('usage persistence failed');
    if (apiKind === 'audio_transcriptions') {
      mockedProcessTokenData.mockRejectedValueOnce(accountingError);
    } else {
      mockedLogMicrodollarUsage.mockRejectedValueOnce(accountingError);
    }

    countUsage(new Response(JSON.stringify(validPayload)), makeContext(), undefined);

    await expect(jest.mocked(after).mock.calls[0][0]).rejects.toBe(accountingError);
    expect(captureException).not.toHaveBeenCalled();
  });

  if (apiKind === 'embeddings' || apiKind === 'audio_transcriptions') {
    it('does not recover from pricing failures', async () => {
      const accountingError = new Error('usage pricing failed');
      const pricing =
        apiKind === 'embeddings'
          ? sharedUsage.selectUsageCostFields
          : sharedUsage.computeOpenRouterCostFields;
      jest.mocked(pricing).mockImplementationOnce(() => {
        throw accountingError;
      });
      countUsage(new Response(JSON.stringify(validPayload)), makeContext(), undefined);

      await expect(jest.mocked(after).mock.calls[0][0]).rejects.toBe(accountingError);
      expect(captureException).not.toHaveBeenCalled();
      expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
      expect(mockedProcessTokenData).not.toHaveBeenCalled();
    });
  }
});

describe('parseEmbeddingUsageFromResponse', () => {
  function makeResponse(overrides: Record<string, unknown> = {}) {
    return JSON.stringify({
      id: 'embd-123',
      object: 'list',
      model: 'text-embedding-3-small',
      usage: { prompt_tokens: 100, total_tokens: 100 },
      data: [{ object: 'embedding', embedding: [0.1, 0.2], index: 0 }],
      ...overrides,
    });
  }

  it('should use upstream cost field when available', () => {
    const response = makeResponse({
      usage: { prompt_tokens: 100, total_tokens: 100, cost: 0.00005 },
    });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.cost_mUsd).toBe(50);
  });

  it('should default to 0 cost when upstream cost field is absent', () => {
    const response = makeResponse({
      usage: { prompt_tokens: 1000, total_tokens: 1000 },
    });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.cost_mUsd).toBe(0);
  });

  it('should extract id as messageId', () => {
    const response = makeResponse({ id: 'embd-abc' });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.messageId).toBe('embd-abc');
  });

  it('should set messageId to null when id is absent', () => {
    const response = makeResponse({});
    const parsed = JSON.parse(response);
    delete parsed.id;

    const result = parseEmbeddingUsageFromResponse(JSON.stringify(parsed), 200, 'openrouter');

    expect(result.messageId).toBeNull();
  });

  it('should set hasError to true when model is empty', () => {
    const response = makeResponse({ model: '' });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.hasError).toBe(true);
  });

  it('should set hasError to false when model is present', () => {
    const response = makeResponse({ model: 'text-embedding-3-small' });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.hasError).toBe(false);
  });

  it('should always set outputTokens to 0 and streamed/cancelled to false', () => {
    const response = makeResponse();

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.outputTokens).toBe(0);
    expect(result.streamed).toBe(false);
    expect(result.cancelled).toBe(false);
  });

  it('should extract prompt_tokens as inputTokens', () => {
    const response = makeResponse({
      usage: { prompt_tokens: 42, total_tokens: 42 },
    });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.inputTokens).toBe(42);
  });

  it('extracts the inference provider OpenRouter reports', () => {
    const result = parseEmbeddingUsageFromResponse(
      makeResponse({ provider: 'OpenAI' }),
      200,
      'openrouter'
    );

    expect(result.inference_provider).toBe('OpenAI');
  });

  it('sets the inference provider to null when the response has none', () => {
    const result = parseEmbeddingUsageFromResponse(makeResponse(), 200, 'openrouter');

    expect(result.inference_provider).toBeNull();
  });
});

describe('parseEmbeddingUsageFromResponse upstream cost shapes', () => {
  it('bills the upstream inference cost of a BYOK-served OpenRouter embedding', () => {
    const response = JSON.stringify({
      id: 'gen-emb-123',
      object: 'list',
      model: 'codestral-embed-2505',
      usage: {
        prompt_tokens: 3000,
        total_tokens: 3000,
        cost: 0.0000225,
        is_byok: true,
        cost_details: { upstream_inference_cost: 0.00045 },
      },
      provider: 'Mistral',
    });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.cost_mUsd).toBe(450);
    expect(result.is_byok).toBe(true);
  });

  it('reads Vercel AI Gateway cost and credential type from providerMetadata', () => {
    const response = JSON.stringify({
      object: 'list',
      model: 'mistral/codestral-embed',
      usage: { prompt_tokens: 3000, total_tokens: 3000 },
      providerMetadata: {
        gateway: {
          routing: {
            modelAttempts: [
              {
                success: true,
                providerAttempts: [{ provider: 'mistral', credentialType: 'byok', success: true }],
              },
            ],
          },
          cost: '0',
          marketCost: '0.00045',
        },
      },
    });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'vercel');

    expect(result.cost_mUsd).toBe(450);
    expect(result.is_byok).toBe(true);
  });

  it('reads Vercel AI Gateway cost from snake_case provider_metadata, as the response does', () => {
    const response = JSON.stringify({
      object: 'list',
      model: 'mistral/codestral-embed',
      usage: { prompt_tokens: 3000, total_tokens: 3000 },
      provider_metadata: { gateway: { cost: '0.00045', marketCost: '0.00045' } },
    });

    const result = parseEmbeddingUsageFromResponse(response, 200, 'openrouter');

    expect(result.cost_mUsd).toBe(450);
  });
});

describe('parseTranscriptionUsageFromResponse', () => {
  function makeResponse(overrides: Record<string, unknown> = {}) {
    return JSON.stringify({
      id: 'stt-123',
      model: 'openai/gpt-4o-mini-transcribe',
      text: 'hello world',
      usage: {
        seconds: 2.5,
        input_tokens: 10,
        output_tokens: 4,
        total_tokens: 14,
        cost: 0.00002,
        is_byok: false,
      },
      ...overrides,
    });
  }

  it('uses upstream cost and token fields', () => {
    const result = parseTranscriptionUsageFromResponse(
      makeResponse(),
      200,
      'openai/gpt-4o-mini-transcribe',
      'openrouter',
      null
    );

    expect(result.cost_mUsd).toBe(20);
    expect(result.inputTokens).toBe(10);
    expect(result.outputTokens).toBe(4);
  });

  it('uses BYOK upstream inference cost when present', () => {
    const result = parseTranscriptionUsageFromResponse(
      makeResponse({
        usage: {
          seconds: 2.5,
          input_tokens: 10,
          output_tokens: 4,
          total_tokens: 14,
          cost: 0,
          is_byok: true,
          cost_details: { upstream_inference_cost: 0.00004 },
        },
      }),
      200,
      'openai/gpt-4o-mini-transcribe',
      'openrouter',
      null
    );

    expect(result.cost_mUsd).toBe(40);
    expect(result.is_byok).toBe(true);
  });

  it('does not store the audio duration as generation time', () => {
    const result = parseTranscriptionUsageFromResponse(
      makeResponse(),
      200,
      'openai/gpt-4o-mini-transcribe',
      'openrouter',
      null
    );

    expect(result.generation_time).toBeNull();
  });

  it('falls back to requested model when response model is absent', () => {
    const parsed = JSON.parse(makeResponse());
    delete parsed.model;

    const result = parseTranscriptionUsageFromResponse(
      JSON.stringify(parsed),
      200,
      'openai/whisper-1',
      'openrouter',
      null
    );

    expect(result.model).toBe('openai/whisper-1');
  });

  it('marks non-text responses as errors', () => {
    const parsed = JSON.parse(makeResponse());
    delete parsed.text;

    const result = parseTranscriptionUsageFromResponse(
      JSON.stringify(parsed),
      200,
      'openai/gpt-4o-mini-transcribe',
      'openrouter',
      null
    );

    expect(result.hasError).toBe(true);
  });

  describe('OpenRouter response without BYOK status', () => {
    // Shape OpenRouter returns for a BYOK-served whisper-1 transcription: `cost`
    // is only the 5% BYOK fee, and neither is_byok nor cost_details is present.
    const openRouterWhisperResponse = JSON.stringify({
      text: 'This is a short transcription test.',
      usage: { seconds: 2, cost: 0.00001 },
    });

    beforeEach(() => {
      jest.mocked(captureMessage).mockClear();
    });

    it('uses the x-generation-id header so the generation lookup can resolve the cost', () => {
      const result = parseTranscriptionUsageFromResponse(
        openRouterWhisperResponse,
        200,
        'openai/whisper-1',
        'openrouter',
        'gen-stt-123'
      );

      expect(result.messageId).toBe('gen-stt-123');
      expect(captureMessage).not.toHaveBeenCalled();
    });

    it('reports the unresolvable cost when there is no generation id', () => {
      const result = parseTranscriptionUsageFromResponse(
        openRouterWhisperResponse,
        200,
        'openai/whisper-1',
        'openrouter',
        null
      );

      expect(result.messageId).toBeNull();
      expect(captureMessage).toHaveBeenCalledWith(
        "SUSPICIOUS: openrouters cost accounting doesn't make sense",
        expect.anything()
      );
    });
  });
});
