import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { applyTrackingIds } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import type OpenAI from 'openai';
import type { GatewayRequest, OpenRouterChatCompletionRequest } from '../openrouter/types';
import { getDirectByokModelChatApis } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getAiSdkProvider } from '../model-settings';
import type { DirectByokTransformRequestContext } from './types';
import { UPSTREAM_DURATION_BUDGET_MS, upstreamRequest } from '../upstream-request';
import type { Provider } from '../types';
import openCodeGo from './opencode-go';

import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

const reportCompatHackMock = jest.mocked(reportCompatHack);

beforeEach(() => {
  reportCompatHackMock.mockClear();
});

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));

describe('OpenCode Go session headers', () => {
  const requests: Exclude<GatewayRequest, { kind: 'generate_content' }>[] = [
    { kind: 'chat_completions', body: { model: 'qwen3.7-plus', messages: [] } },
    { kind: 'messages', body: { model: 'qwen3.7-plus', messages: [], max_tokens: 100 } },
    { kind: 'responses', body: { model: 'qwen3.7-plus', input: 'Hello' } },
  ];

  function createContext(
    overrides: Partial<DirectByokTransformRequestContext> = {}
  ): DirectByokTransformRequestContext {
    return {
      provider: {
        type: 'direct-byok',
        apiUrl: 'https://opencode.ai/zen/go/v1',
        apiUrlOverrides: {},
        disableUrlSuffix: false,
        apiKey: 'test-api-key',
        apiKeyHeader: null,
        supportedChatApis: ['chat_completions', 'messages', 'responses'],
        responseTransforms: null,
        async transformRequest() {},
      },
      model: 'opencode-go/qwen3.7-plus',
      directByokModel: { id: 'qwen3.7-plus' },
      request: requests[0],
      originalHeaders: EmptyFraudDetectionHeaders,
      extraHeaders: {},
      userByok: null,
      kilo_user_id: 'oauth/test-user',
      organization_id: null,
      session_id: 'conversation-1',
      ...overrides,
    };
  }

  test.each(requests)('adds a stable conversation header for $kind', request => {
    const first = createContext({ request });
    const next = createContext({ request });
    const otherApi = createContext();

    openCodeGo.transformRequest(first);
    openCodeGo.transformRequest(next);
    openCodeGo.transformRequest(otherApi);

    const session = first.extraHeaders['x-opencode-session'];
    expect(session).toEqual(expect.any(String));
    expect(session).not.toBe('');
    expect(session).not.toContain(first.kilo_user_id);
    expect(next.extraHeaders['x-opencode-session']).toBe(session);
    expect(otherApi.extraHeaders['x-opencode-session']).toBe(session);
    expect(first.extraHeaders['x-api-key']).toBe(
      request.kind === 'messages' ? 'test-api-key' : undefined
    );
  });

  test.each([{ session_id: 'conversation-2' }, { kilo_user_id: 'oauth/another-user' }])(
    'isolates sessions when the conversation or user changes: %j',
    overrides => {
      const first = createContext();
      const other = createContext(overrides);

      openCodeGo.transformRequest(first);
      openCodeGo.transformRequest(other);

      expect(other.extraHeaders['x-opencode-session']).not.toBe(
        first.extraHeaders['x-opencode-session']
      );
    }
  );

  test.each(requests.filter(request => request.kind !== 'messages'))(
    'matches the existing prompt cache key for $kind',
    request => {
      const trackedRequest = structuredClone(request);
      const context = createContext({ request: trackedRequest });
      applyTrackingIds(trackedRequest, context.provider, context.kilo_user_id, context.session_id);
      const promptCacheKey = trackedRequest.body.prompt_cache_key;

      openCodeGo.transformRequest(context);

      expect(promptCacheKey).toEqual(expect.any(String));
      expect(context.extraHeaders['x-opencode-session']).toBe(promptCacheKey);
    }
  );

  test('removes user tracking fields from Chat Completions requests', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'qwen3.7-plus', messages: [] },
    };
    const context = createContext({ request });
    applyTrackingIds(request, context.provider, context.kilo_user_id, context.session_id);

    openCodeGo.transformRequest(context);

    expect(request.body).not.toHaveProperty('prompt_cache_key');
    expect(request.body).not.toHaveProperty('safety_identifier');
    expect(request.body).not.toHaveProperty('user');
    expect(context.extraHeaders['x-opencode-session']).toEqual(expect.any(String));
  });

  test('removes message names from Chat Completions requests', () => {
    const toolMessageFromClient = {
      role: 'tool',
      name: 'read',
      tool_call_id: 'call-1',
      content: 'ok',
    };
    const body: OpenRouterChatCompletionRequest = {
      model: 'glm-5.3-flash',
      messages: [
        { role: 'user', name: 'alice', content: 'Read a' },
        {
          role: 'assistant',
          name: 'agent',
          content: '',
          tool_calls: [
            { id: 'call-1', type: 'function', function: { name: 'read', arguments: '{}' } },
          ],
        },
        toolMessageFromClient as OpenAI.Chat.ChatCompletionToolMessageParam,
      ],
    };

    openCodeGo.transformRequest(createContext({ request: { kind: 'chat_completions', body } }));

    expect(body.messages).toEqual([
      { role: 'user', content: 'Read a' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'read', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call-1', content: 'ok' },
    ]);
  });

  test('forwards Muse Responses requests without rewriting the body', () => {
    const body = {
      model: 'muse-spark-1.3-contributor',
      input: 'Hello',
      reasoning: { effort: 'high' as const },
    };
    const request: GatewayRequest = { kind: 'responses', body: structuredClone(body) };
    const context = createContext({ model: 'opencode-go/muse-spark-1.3-contributor', request });

    openCodeGo.transformRequest(context);

    expect(request.body).toEqual(body);
    expect(context.extraHeaders['x-opencode-session']).toEqual(expect.any(String));
    expect(context.extraHeaders).not.toHaveProperty('x-api-key');
  });

  test('keeps the header stable when the model, API key, or request body changes', () => {
    const first = createContext();
    const next = createContext({
      model: 'opencode-go/minimax-m3',
      request: { kind: 'responses', body: { model: 'minimax-m3', input: 'Next turn' } },
      provider: { ...first.provider, apiKey: 'rotated-key' },
    });

    openCodeGo.transformRequest(first);
    openCodeGo.transformRequest(next);

    expect(next.extraHeaders['x-opencode-session']).toBe(first.extraHeaders['x-opencode-session']);
  });

  test('assigns isolated fallback headers when no conversation identifier is available', () => {
    const first = createContext({ session_id: null });
    const second = createContext({ session_id: null });

    openCodeGo.transformRequest(first);
    openCodeGo.transformRequest(second);

    expect(first.extraHeaders['x-opencode-session']).toEqual(expect.any(String));
    expect(first.extraHeaders['x-opencode-session']).not.toBe('');
    expect(second.extraHeaders['x-opencode-session']).not.toBe(
      first.extraHeaders['x-opencode-session']
    );
  });
});

describe('OpenCode Go Chat Completions client headers', () => {
  const upstream = {
    apiUrl: 'https://opencode.ai/zen/go/v1',
    apiUrlOverrides: {},
    disableUrlSuffix: false,
    apiKey: 'test-api-key',
    apiKeyHeader: null,
    supportedChatApis: ['chat_completions'],
    responseTransforms: null,
  } as const;

  test('sends its own session header and the credential as a bearer token', () => {
    const headers = openCodeGo.chatCompletionsHeaders({ ...upstream, apiUrlOverrides: {} });

    expect(headers['x-opencode-session']).toEqual(expect.any(String));
    expect(headers.authorization).toBeUndefined();
    expect(headers['x-api-key']).toBeUndefined();
  });

  test('adds the credential header when the upstream does not take a bearer token', () => {
    const headers = openCodeGo.chatCompletionsHeaders({
      ...upstream,
      apiUrlOverrides: {},
      apiKeyHeader: 'x-api-key',
    });

    expect(headers['x-api-key']).toBe('test-api-key');
    expect(headers['x-opencode-session']).toEqual(expect.any(String));
  });

  test('gives each client its own session', () => {
    const first = openCodeGo.chatCompletionsHeaders({ ...upstream, apiUrlOverrides: {} });
    const second = openCodeGo.chatCompletionsHeaders({ ...upstream, apiUrlOverrides: {} });

    expect(first['x-opencode-session']).not.toBe(second['x-opencode-session']);
  });
});

describe('OpenCode Go AI SDK provider', () => {
  test.each(['opencode-go/minimax-m3', 'opencode-go/qwen3.7-plus'])(
    'uses the Anthropic Messages API for OpenCode Go model %s',
    model => {
      expect(openCodeGo.getAiSdkProvider?.(model)).toEqual({ aiSdkProvider: 'anthropic' });
    }
  );

  test.each(['opencode-go/muse-spark-1.2-contributor', 'opencode-go/muse-spark-1.3-contributor'])(
    'leaves OpenCode Go model %s to the model-name classification',
    model => {
      expect(openCodeGo.getAiSdkProvider?.(model)).toBeNull();
      expect(getAiSdkProvider(model)).toBe('openai');
    }
  );

  test('lists Gemini models with the generateContent API', () => {
    expect(openCodeGo.getAiSdkProvider?.('opencode-go/gemini-4-argon')).toEqual({
      aiSdkProvider: 'google',
    });
  });

  test('uses the Responses API for Muse models through the gateway', () => {
    expect(getAiSdkProvider('meta/muse-spark-1.2')).toBe('openai');
  });

  test('uses Chat Completions for MiniMax models that a provider does not reassign', () => {
    expect(getAiSdkProvider('minimax/minimax-m2.5')).toBeUndefined();
  });
});

describe('OpenCode Go generateContent', () => {
  const model = {
    id: 'gemini-4-argon',
    name: 'Gemini',
    context_length: 1,
    max_completion_tokens: 1,
  };
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function resolve() {
    return openCodeGo.resolveUpstream({ credential: 'test-key', model, stream: false });
  }

  test('serves every API, with Google-native requests at its own URL', async () => {
    const upstream = await resolve();

    expect(upstream.supportedChatApis).toEqual([
      'chat_completions',
      'messages',
      'responses',
      'generate_content',
    ]);
    expect(upstream.apiUrl).toBe('https://opencode.ai/zen/go/v1');
    expect(upstream.apiUrlOverrides).toEqual({
      generate_content: 'https://opencode.ai/inference/go/google/v1beta',
    });
  });

  test('routes generateContent requests like the upstream it resolves', async () => {
    expect(getDirectByokModelChatApis(openCodeGo, model)).toEqual(
      (await resolve()).supportedChatApis
    );
  });

  test.each([
    [false, 'https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:generateContent'],
    [
      true,
      'https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse',
    ],
  ])(
    'sends a request (stream: %s) to %s without model and stream in the body',
    async (stream, url) => {
      const fetchMock = jest.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}')
      );
      global.fetch = fetchMock;
      const provider: Provider = {
        type: 'direct-byok',
        ...(await resolve()),
        async transformRequest() {},
      };
      const contents = [{ role: 'user', parts: [{ text: 'hi' }] }];

      const result = await upstreamRequest({
        request: { kind: 'generate_content', body: { model: 'gemini-4-argon', stream, contents } },
        search: '',
        method: 'POST',
        extraHeaders: {},
        provider,
        reasoningEffort: null,
        durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      });

      expect(result.type).toBe('success');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [sentUrl, init] = fetchMock.mock.calls[0];
      expect(sentUrl).toBe(url);
      expect(JSON.parse(init?.body as string)).toEqual({ contents });
    }
  );
});

describe('OpenCode Go compat hack report', () => {
  function transform(body: Record<string, unknown>) {
    const request = {
      kind: 'chat_completions',
      body: { model: 'qwen3.7-plus', messages: [{ role: 'user', content: 'hi' }], ...body },
    } as GatewayRequest;
    openCodeGo.transformRequest({
      provider: { apiKey: 'test-api-key' },
      model: 'opencode-go/qwen3.7-plus',
      request,
      extraHeaders: {},
      kilo_user_id: 'oauth/test-user',
      session_id: 'conversation-1',
    } as unknown as Parameters<typeof openCodeGo.transformRequest>[0]);
    return request;
  }

  it('reports the fields it removes from Chat Completions requests', () => {
    transform({
      user: 'u',
      prompt_cache_key: 'k',
      messages: [{ role: 'user', content: 'hi', name: 'ada' }],
    });

    expect(reportCompatHackMock).toHaveBeenCalledWith('opencode-go-unsupported-fields-removed', {
      model: 'qwen3.7-plus',
      removed: ['prompt_cache_key', 'user', 'messages[].name'],
    });
  });

  it('does not report a request without those fields', () => {
    transform({});

    expect(reportCompatHackMock).not.toHaveBeenCalledWith(
      'opencode-go-unsupported-fields-removed',
      expect.anything()
    );
  });
});
