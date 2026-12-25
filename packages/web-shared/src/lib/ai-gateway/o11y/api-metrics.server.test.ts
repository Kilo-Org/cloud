import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type * as ApiMetricsSender from './api-metrics-sender';
import { after } from 'next/server';
import type {
  GatewayGenerateContentRequest,
  GatewayMessagesRequest,
  GatewayRequest,
  GatewayResponsesRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  deriveStreamOutcome,
  emitApiMetricsForResponse,
  getToolsAvailable,
  getToolsUsed,
  type StreamUsageStats,
} from './api-metrics.server';
import { parseMessagesMicrodollarUsageFromStream } from '../processUsage.messages';
import { parseResponsesMicrodollarUsageFromStream } from '../processUsage.responses';
import type { ProviderType } from '../providers/types';

jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  O11Y_SERVICE_URL: 'https://o11y.kiloapps.io',
  STS_URL: '',
}));
jest.mock('./api-metrics-sender', () => {
  const actual = jest.requireActual<typeof ApiMetricsSender>('./api-metrics-sender');
  return {
    ...actual,
    resolveApiMetricsSender: (config: Parameters<typeof actual.resolveApiMetricsSender>[0]) =>
      actual.resolveApiMetricsSender({
        ...config,
        runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
      }),
  };
});
jest.mock('@kilocode/web-shared/lib/sts-deployment', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/sts-deployment'),
  stsIssuerOfDeployment: () => 'https://sts.kilo-sts.dev',
}));
// The sender reads only a held STS token; these tests exercise the metric body, not the mint.
jest.mock('./api-metrics-sts', () => ({
  apiMetricsToken: jest.fn(async () => ({ kind: 'token', token: 'test-token' })),
}));

function chatRequest(overrides: Partial<OpenRouterChatCompletionRequest> = {}): GatewayRequest {
  return {
    kind: 'chat_completions',
    body: {
      model: 'test-model',
      messages: [],
      ...overrides,
    },
  };
}

function responsesRequest(overrides: Partial<GatewayResponsesRequest> = {}): GatewayRequest {
  return {
    kind: 'responses',
    body: {
      model: 'test-model',
      input: [],
      ...overrides,
    },
  };
}

function messagesRequest(overrides: Partial<GatewayMessagesRequest> = {}): GatewayRequest {
  return {
    kind: 'messages',
    body: {
      model: 'test-model',
      max_tokens: 16,
      messages: [],
      ...overrides,
    },
  };
}

describe('getToolsAvailable', () => {
  test('returns empty when tools is missing', () => {
    expect(getToolsAvailable(chatRequest())).toEqual([]);
  });

  test('returns empty when tools is not an array', () => {
    expect(
      getToolsAvailable(
        chatRequest({
          tools: { type: 'function', function: { name: 'search' } } as never,
        })
      )
    ).toEqual([]);
    expect(getToolsAvailable(chatRequest({ tools: 'search' as never }))).toEqual([]);
  });

  test('labels chat completion function and custom tools', () => {
    expect(
      getToolsAvailable(
        chatRequest({
          tools: [
            null as never,
            { type: 'function', function: { name: '  search  ' } },
            { type: 'custom', custom: { name: 'browser' } },
            { type: 'function', function: { name: '' } },
          ],
        })
      )
    ).toEqual(['function:search', 'custom:browser', 'function:unknown']);
  });

  test('labels responses tools and skips malformed entries', () => {
    expect(
      getToolsAvailable(
        responsesRequest({
          tools: [
            null,
            { type: 'function', name: 'lookup' },
            { type: 'custom', name: 'browser' },
            { type: 'mcp' },
            { type: 'web_search_preview' },
            {},
            { type: 123 },
          ] as GatewayResponsesRequest['tools'],
        })
      )
    ).toEqual([
      'function:lookup',
      'custom:browser',
      'mcp:unknown',
      'web_search_preview',
      'unknown:unknown',
      'unknown:unknown',
    ]);
  });

  test('labels messages tools', () => {
    expect(
      getToolsAvailable(
        messagesRequest({
          tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
        })
      )
    ).toEqual(['function:read_file']);
  });
});

function generateContentRequest(
  overrides: Partial<GatewayGenerateContentRequest> = {}
): GatewayRequest {
  return { kind: 'generate_content', body: { model: 'test-model', contents: [], ...overrides } };
}

describe('generate_content tools', () => {
  test('labels function declarations and built-in tools as available', () => {
    expect(
      getToolsAvailable(
        generateContentRequest({
          tools: [
            null as never,
            {
              functionDeclarations: [{ name: '  search  ' }, { name: 'fetch' }, null as never],
            },
            { googleSearch: {} },
            { codeExecution: {} },
            {},
          ],
        })
      )
    ).toEqual([
      'function:search',
      'function:fetch',
      'googleSearch',
      'codeExecution',
      'unknown:unknown',
    ]);
  });

  test('returns empty when tools are missing', () => {
    expect(getToolsAvailable(generateContentRequest())).toEqual([]);
  });

  test('labels built-in tools a Tool object enables next to its function declarations', () => {
    expect(
      getToolsAvailable(
        generateContentRequest({
          tools: [{ functionDeclarations: [{ name: 'fetch' }], googleSearch: {} }],
        })
      )
    ).toEqual(['function:fetch', 'googleSearch']);
  });

  test('labels code execution as used', () => {
    expect(
      getToolsUsed(
        generateContentRequest({
          contents: [{ role: 'model', parts: [{ executableCode: { code: 'print(1)' } }] }],
        })
      )
    ).toEqual(['codeExecution']);
  });

  test('labels function calls of model turns as used', () => {
    expect(
      getToolsUsed(
        generateContentRequest({
          contents: [
            null as never,
            { role: 'user', parts: [{ functionCall: { name: 'ignored' } }] },
            {
              role: 'model',
              parts: [
                { text: 'hi' },
                { functionCall: { name: 'search' } },
                { functionCall: { name: 'fetch' } },
                null as never,
              ],
            },
            { role: 'model' },
          ],
        })
      )
    ).toEqual(['function:search', 'function:fetch']);
  });

  test('returns empty when contents is not an array', () => {
    expect(getToolsUsed(generateContentRequest({ contents: 'x' as never }))).toEqual([]);
    expect(getToolsUsed(generateContentRequest({ contents: undefined }))).toEqual([]);
  });
});

describe('getToolsUsed', () => {
  test('returns empty when chat messages are missing', () => {
    expect(getToolsUsed(chatRequest({ messages: undefined as never }))).toEqual([]);
  });

  test('labels chat completion tool calls', () => {
    expect(
      getToolsUsed(
        chatRequest({
          messages: [
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: '1', type: 'function', function: { name: 'search', arguments: '{}' } },
                { id: '2', type: 'custom', custom: { name: 'browser', input: '{}' } },
              ],
            },
          ],
        })
      )
    ).toEqual(['function:search', 'custom:browser']);
  });

  test('ignores non-array chat completion tool_calls', () => {
    expect(
      getToolsUsed(
        chatRequest({
          messages: [
            {
              role: 'assistant',
              content: null,
              tool_calls: { id: '1', type: 'function' } as never,
            },
          ],
        })
      )
    ).toEqual([]);
  });

  test('tolerates responses tool calls with missing names', () => {
    expect(
      getToolsUsed(
        responsesRequest({
          input: [
            { type: 'function_call', call_id: '1', name: 'search', arguments: '{}' },
            { type: 'function_call', call_id: '2' },
            { type: 'custom_tool_call', call_id: '3', name: 'browser', input: '{}' },
            { type: 'custom_tool_call', call_id: '4' },
          ] as GatewayResponsesRequest['input'],
        })
      )
    ).toEqual(['function:search', 'function:unknown', 'custom:browser', 'custom:unknown']);
  });

  test('labels messages tool_use blocks', () => {
    expect(
      getToolsUsed(
        messagesRequest({
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: '1', name: 'read_file', input: {} }],
            },
          ],
        })
      )
    ).toEqual(['function:read_file']);
  });
});

describe('emitApiMetricsForResponse', () => {
  const originalFetch = globalThis.fetch;
  const mockedFetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  const params = {
    kiloUserId: 'user-1',
    isAnonymous: false,
    isStreaming: true,
    userByok: false,
    provider: 'openrouter',
    requestedModel: 'test-model',
    resolvedModel: 'test-model',
    toolsAvailable: [],
    toolsUsed: [],
    ttfbMs: 10,
    statusCode: 200,
  };

  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue(new Response(null, { status: 204 }));
    globalThis.fetch = mockedFetch;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.fetch = originalFetch;
    jest.mocked(after).mockReset();
  });

  test('registers an eager promise and measures parse completion, not deferred callback execution', async () => {
    const stats = Promise.withResolvers<{ inference_provider: string }>();
    const now = jest.spyOn(performance, 'now').mockReturnValue(100);
    emitApiMetricsForResponse(params, stats.promise, 50);

    const [task] = jest.mocked(after).mock.calls[0] ?? [];
    expect(task).toBeInstanceOf(Promise);
    expect(mockedFetch).not.toHaveBeenCalled();

    now.mockReturnValue(275);
    stats.resolve({ inference_provider: 'Fireworks' });
    await task;

    now.mockReturnValue(1000);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockedFetch.mock.calls[0];
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-token');
    const body = init?.body as string;
    expect(JSON.parse(body)).toMatchObject({
      inferenceProvider: 'fireworks',
      completeRequestMs: 225,
    });
    expect(JSON.parse(body)).not.toHaveProperty('clientSecret');
    expect(body).not.toContain('test-token');
  });

  test.each([
    {
      kind: 'messages',
      provider: 'openrouter',
      inferenceProvider: 'Anthropic',
      expected: 'anthropic',
    },
    {
      kind: 'messages',
      provider: 'openrouter',
      inferenceProvider: 'Amazon Bedrock',
      expected: 'bedrock',
    },
    { kind: 'messages', provider: 'vercel', inferenceProvider: 'bedrock', expected: 'bedrock' },
    {
      kind: 'responses',
      provider: 'vercel',
      inferenceProvider: 'anthropic',
      expected: 'anthropic',
    },
  ] satisfies {
    kind: string;
    provider: ProviderType;
    inferenceProvider: string;
    expected: string;
  }[])(
    'reports $kind stream provider from $provider usage parsing without cloning',
    async ({ kind, provider, inferenceProvider, expected }) => {
      const clone = jest.spyOn(Response.prototype, 'clone');
      const now = jest.spyOn(performance, 'now').mockReturnValue(150);
      const encoder = new TextEncoder();
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        },
      });
      const metadata = { gateway: { routing: { finalProvider: inferenceProvider } } };
      const frames =
        kind === 'messages'
          ? [
              {
                type: 'message_start',
                message: {
                  id: 'msg-1',
                  model: 'test-model',
                  ...(provider === 'openrouter'
                    ? { provider: inferenceProvider }
                    : { provider_metadata: metadata }),
                  usage: { input_tokens: 2, output_tokens: 0 },
                },
              },
              {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
                usage: { output_tokens: 1 },
              },
              { type: 'message_stop' },
            ]
          : [
              {
                type: 'response.created',
                response: { id: 'resp-1', model: 'test-model', provider_metadata: metadata },
              },
              {
                type: 'response.completed',
                response: {
                  id: 'resp-1',
                  model: 'test-model',
                  status: 'completed',
                  usage: { input_tokens: 2, output_tokens: 1 },
                },
              },
            ];
      if (!controller) throw new Error('Expected stream controller');
      controller.enqueue(
        encoder.encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
      );
      const parse =
        kind === 'messages'
          ? parseMessagesMicrodollarUsageFromStream
          : parseResponsesMicrodollarUsageFromStream;
      const statsPromise = parse(stream, 'user-1', undefined, provider, 200, false, 100);

      emitApiMetricsForResponse({ ...params, provider }, statsPromise, 100);
      expect(mockedFetch).not.toHaveBeenCalled();
      now.mockReturnValue(350);
      controller.close();

      const [task] = jest.mocked(after).mock.calls[0] ?? [];
      expect(task).toBeInstanceOf(Promise);
      await task;

      expect(clone).not.toHaveBeenCalled();
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      const [, init] = mockedFetch.mock.calls[0];
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-token');
      const body = init?.body as string;
      expect(JSON.parse(body)).toMatchObject({
        inferenceProvider: expected,
        completeRequestMs: 250,
      });
      expect(JSON.parse(body)).not.toHaveProperty('clientSecret');
      expect(body).not.toContain('test-token');
    }
  );

  test.each([
    {
      name: 'in-stream 502 overwrites the initial HTTP 200',
      stats: {
        status_code: 502,
        hasError: true,
        finish_reason: null,
        responseContent: '',
        cancelled: null,
      },
      expected: { statusCode: 502, streamOutcome: 'upstream_error' },
    },
    {
      name: 'out-of-range in-stream 999 keeps the HTTP status but flags upstream_error',
      stats: {
        status_code: 999,
        hasError: true,
        finish_reason: null,
        responseContent: '',
        cancelled: null,
      },
      expected: { statusCode: 200, streamOutcome: 'upstream_error' },
    },
    {
      name: 'non-integer in-stream status keeps the HTTP status but flags upstream_error',
      stats: {
        status_code: 502.5,
        hasError: true,
        finish_reason: null,
        responseContent: '',
        cancelled: null,
      },
      expected: { statusCode: 200, streamOutcome: 'upstream_error' },
    },

    {
      name: 'error finish reason keeps the HTTP status',
      stats: {
        status_code: 200,
        hasError: true,
        finish_reason: 'content_filter',
        responseContent: '',
        cancelled: null,
      },
      expected: { statusCode: 200, streamOutcome: 'error_finish' },
    },
    {
      name: 'cancelled stream is aborted',
      stats: {
        status_code: 200,
        hasError: true,
        finish_reason: null,
        responseContent: 'partial',
        cancelled: true,
      },
      expected: { statusCode: 200, streamOutcome: 'aborted' },
    },
    {
      // The real stream-parser shape for a client abort: parsers hardcode
      // `cancelled: null` and surface the abort via `wasAborted`.
      name: 'wasAborted parser stats are aborted, not an upstream error',
      stats: {
        status_code: 200,
        hasError: true,
        finish_reason: null,
        responseContent: 'partial',
        cancelled: null,
        wasAborted: true,
      },
      expected: { statusCode: 200, streamOutcome: 'aborted' },
    },
    {
      name: 'no content and no finish reason is empty',
      stats: {
        status_code: 200,
        hasError: false,
        finish_reason: null,
        responseContent: '',
        cancelled: null,
      },
      expected: { statusCode: 200, streamOutcome: 'empty' },
    },
    {
      name: 'content with a stop finish is completed',
      stats: {
        status_code: 200,
        hasError: false,
        finish_reason: 'stop',
        responseContent: 'hello',
        cancelled: null,
      },
      expected: { statusCode: 200, streamOutcome: 'completed' },
    },
    {
      name: 'reported error without a numeric code is an upstream error',
      stats: {
        status_code: 200,
        hasError: true,
        finish_reason: null,
        responseContent: '',
        cancelled: null,
      },
      expected: { statusCode: 200, streamOutcome: 'upstream_error' },
    },
  ])('stream outcome: $name', async ({ stats, expected }) => {
    const fullStats: StreamUsageStats = { inference_provider: 'Fireworks', ...stats };
    expect(deriveStreamOutcome(fullStats, params.statusCode, params.isStreaming)).toEqual(expected);

    emitApiMetricsForResponse(params, Promise.resolve(fullStats), performance.now());
    await jest.mocked(after).mock.calls[0]?.[0];

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockedFetch.mock.calls[0][1]?.body as string)).toMatchObject(expected);
  });

  test('stream outcome: missing stats keep the HTTP status and omit the outcome', () => {
    expect(deriveStreamOutcome(null, 429, true)).toEqual({ statusCode: 429 });
  });

  test('stream outcome: non-streamed responses omit the outcome instead of reporting empty', async () => {
    // Embeddings/transcriptions succeed with no response text and no finish reason.
    const stats: StreamUsageStats = {
      inference_provider: 'Fireworks',
      status_code: 200,
      hasError: false,
      finish_reason: null,
      responseContent: '',
      cancelled: null,
    };
    expect(deriveStreamOutcome(stats, params.statusCode, false)).toEqual({ statusCode: 200 });

    emitApiMetricsForResponse(
      { ...params, isStreaming: false },
      Promise.resolve(stats),
      performance.now()
    );
    await jest.mocked(after).mock.calls[0]?.[0];

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(mockedFetch.mock.calls[0][1]?.body as string);
    expect(body).toMatchObject({ statusCode: 200, isStreaming: false });
    expect(body).not.toHaveProperty('streamOutcome');
  });

  test('emits metrics for a missing body with the schema-defaulted provider', async () => {
    emitApiMetricsForResponse(params, Promise.resolve(null), performance.now());
    await jest.mocked(after).mock.calls[0]?.[0];

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockedFetch.mock.calls[0][1]?.body as string)).toMatchObject({
      inferenceProvider: '',
    });
  });

  test('emits metrics without a provider when usage parsing fails', async () => {
    const stats = Promise.withResolvers<null>();
    jest.spyOn(performance, 'now').mockReturnValue(400);
    emitApiMetricsForResponse(params, stats.promise, 100);
    const [task] = jest.mocked(after).mock.calls[0] ?? [];

    stats.reject(new Error('Usage parse failed'));
    await expect(task).resolves.toBeUndefined();

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(mockedFetch.mock.calls[0][1]?.body as string);
    expect(body).toMatchObject({
      statusCode: 200,
      ttfbMs: 10,
      completeRequestMs: 300,
      inferenceProvider: '',
    });
  });

  test('sends nothing for an endpoint that is not https or loopback', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      O11Y_SERVICE_URL: 'http://o11y.example.test',
      STS_URL: '',
    }));
    // The endpoint is read when the module loads, so the check needs a second module instance.
    const moduleWithRejectedEndpoint = await import('./api-metrics.server');
    jest.dontMock('@kilocode/web-shared/lib/config.server');

    moduleWithRejectedEndpoint.emitApiMetricsForResponse(params, Promise.resolve(null), 100);
    moduleWithRejectedEndpoint.emitGatewayApiMetrics({ ...params, completeRequestMs: 20 });
    await new Promise(resolve => setImmediate(resolve));

    // Run whatever the emitters deferred, so a missing guard would reach the fetch mock.
    const { after: afterForLoadedModule } = jest.requireMock('next/server') as { after: jest.Mock };
    const deferred = afterForLoadedModule.mock.calls.map(([task]) =>
      Promise.resolve(typeof task === 'function' ? (task as () => unknown)() : task)
    );
    await Promise.all(deferred);
    await new Promise(resolve => setImmediate(resolve));

    expect(deferred).toHaveLength(0);
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});
