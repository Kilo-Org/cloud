import { captureException } from '@sentry/nextjs';
import {
  UPSTREAM_DURATION_BUDGET_MS,
  upstreamRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

// `upstreamRequest` schedules its timeout-listener cleanup through `next/server`'s
// `after()` post-response hook, which only works in a request context. Replace it
// with an immediate invocation so the test can run outside a request scope.
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn((work: Promise<unknown> | (() => Promise<unknown>)) => {
    void (typeof work === 'function' ? work() : work);
  }),
}));

const mockCaptureException = jest.mocked(captureException);
const originalFetch = global.fetch;

describe('platform OpenRouter credentials', () => {
  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const request = {
    provider: OPENROUTER,
    durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
    search: '',
    method: 'POST',
    request: { kind: 'chat_completions', body: { model: 'test-model', messages: [] } },
    extraHeaders: {},
    reasoningEffort: null,
  } satisfies Parameters<typeof upstreamRequest>[0];

  test.each(['selected', 'blank', 'denied'])(
    'respects the %s selected result at the transport',
    async result => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        OPENROUTER_API_KEY: 'env-openrouter',
      });
      const fetch = jest.fn().mockResolvedValue(new Response('{}'));
      global.fetch = fetch;
      const read = jest.fn(async (_name: string, _fallback: string) => {
        if (result === 'denied') throw new Error('private reader detail');
        return result === 'blank' ? ' ' : 'selected-openrouter';
      });
      installServerSecretRead(Object.assign(read, { fromSts: () => true }));

      const response = await upstreamRequest(request);

      expect(read).toHaveBeenCalledWith('OPENROUTER_API_KEY', '');
      if (result === 'selected') {
        expect(response.type).toBe('success');
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
          'Bearer selected-openrouter'
        );
      } else {
        expect(fetch).not.toHaveBeenCalled();
        expect(response).toMatchObject({ type: 'error', notInvoked: true });
        if (response.type !== 'error') throw new Error('expected an error result');
        expect(response.response.status).toBe(503);
        expect(await response.response.text()).not.toContain('private reader detail');
      }
    }
  );
});

describe('upstreamRequest timeout', () => {
  beforeEach(() => {
    mockCaptureException.mockReset();
    global.fetch = originalFetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  test.each([
    {
      chatApi: 'messages',
      apiUrlOverrides: { messages: 'https://messages.example.test/v3/v1' },
      expectedUrl: 'https://messages.example.test/v3/v1/messages?beta=true',
    },
    {
      chatApi: 'responses',
      apiUrlOverrides: {},
      expectedUrl: 'https://gateway.example.test/v3/responses?beta=true',
    },
    {
      chatApi: 'chat_completions',
      apiUrlOverrides: {},
      expectedUrl: 'https://gateway.example.test/v3/chat/completions?beta=true',
    },
  ] as const)(
    'builds the canonical $chatApi URL and uses its override when provided',
    async ({ chatApi, apiUrlOverrides, expectedUrl }) => {
      const mockFetch = jest.fn().mockResolvedValue(new Response('{}'));
      global.fetch = mockFetch;

      const result = await upstreamRequest({
        durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
        reasoningEffort: null,
        search: '?beta=true',
        method: 'POST',
        request: {
          kind: chatApi,
          body: { model: 'test-model', messages: [{ role: 'user', content: 'test' }] },
        } as GatewayRequest,
        extraHeaders: {},
        provider: {
          ...OPENROUTER,
          apiUrl: 'https://gateway.example.test/v3',
          apiUrlOverrides,
        },
      });

      expect(result.type).toBe('success');
      expect(mockFetch).toHaveBeenCalledWith(expectedUrl, expect.any(Object));
    }
  );

  test.each([
    {
      chatApi: 'messages',
      apiUrlOverrides: { messages: 'https://messages.example.test/deployments/model:invoke' },
      search: '',
      expectedUrl: 'https://messages.example.test/deployments/model:invoke',
    },
    {
      chatApi: 'responses',
      apiUrlOverrides: {},
      search: '',
      expectedUrl: 'https://gateway.example.test/deployments/model:invoke?api-version=2026-09-01',
    },
    {
      chatApi: 'chat_completions',
      apiUrlOverrides: {},
      search: '?beta=true&tag=one&tag=two',
      expectedUrl:
        'https://gateway.example.test/deployments/model:invoke?api-version=2026-09-01&beta=true&tag=one&tag=two',
    },
    {
      chatApi: 'messages',
      apiUrlOverrides: { messages: 'https://messages.example.test/invoke/' },
      search: '?beta=true',
      expectedUrl: 'https://messages.example.test/invoke/?beta=true',
    },
    {
      chatApi: 'messages',
      apiUrlOverrides: {
        messages: 'https://messages.example.test/invoke?tag=one%20two&encoded=%2f#section',
      },
      search: '?tag=three+four&beta=true',
      expectedUrl:
        'https://messages.example.test/invoke?tag=one%20two&encoded=%2f&tag=three+four&beta=true#section',
    },
  ] as const)(
    'uses the configured $chatApi endpoint without a suffix and preserves query parameters',
    async ({ chatApi, apiUrlOverrides, search, expectedUrl }) => {
      const mockFetch = jest.fn().mockResolvedValue(new Response('{}'));
      global.fetch = mockFetch;

      const result = await upstreamRequest({
        durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
        reasoningEffort: null,
        search,
        method: 'POST',
        request: {
          kind: chatApi,
          body: { model: 'test-model', messages: [{ role: 'user', content: 'test' }] },
        } as GatewayRequest,
        extraHeaders: {},
        provider: {
          ...OPENROUTER,
          apiUrl: 'https://gateway.example.test/deployments/model:invoke?api-version=2026-09-01',
          apiUrlOverrides,
          disableUrlSuffix: true,
        },
      });

      expect(result.type).toBe('success');
      expect(mockFetch).toHaveBeenCalledWith(expectedUrl, expect.any(Object));
    }
  );

  it('appends the suffix when explicitly enabled', async () => {
    const mockFetch = jest.fn().mockResolvedValue(new Response('{}'));
    global.fetch = mockFetch;

    await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '',
      method: 'POST',
      request: {
        kind: 'messages',
        body: {
          model: 'test-model',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'test' }],
        },
      },
      extraHeaders: {},
      provider: {
        ...OPENROUTER,
        apiUrl: 'https://gateway.example.test/v1',
        apiUrlOverrides: {},
        disableUrlSuffix: false,
      },
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://gateway.example.test/v1/messages',
      expect.any(Object)
    );
  });

  it('uses x-api-key instead of authorization when configured by the provider', async () => {
    const mockFetch = jest.fn().mockResolvedValue(new Response('{}'));
    global.fetch = mockFetch;

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: { model: 'test-model', messages: [{ role: 'user', content: 'test' }] },
      },
      extraHeaders: {},
      provider: { ...OPENROUTER, apiKey: 'custom-key', apiKeyHeader: 'x-api-key' },
    });

    expect(result.type).toBe('success');
    const headers = mockFetch.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.get('x-api-key')).toBe('custom-key');
    expect(headers.has('authorization')).toBe(false);
  });

  it.each(['xhigh', 'max'])(
    'reports a client disconnect without advice for %s effort when the caller aborts',
    async reasoningEffort => {
      const controller = new AbortController();
      controller.abort();

      const result = await upstreamRequest({
        durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
        search: '',
        method: 'POST',
        request: {
          kind: 'chat_completions',
          body: {
            model: 'test-model',
            messages: [{ role: 'user', content: 'test' }],
          },
        },
        extraHeaders: {},
        provider: OPENROUTER,
        signal: controller.signal,
        reasoningEffort,
      });

      expect(result.type).toBe('error');
      expect(mockCaptureException).not.toHaveBeenCalled();
      if (result.type !== 'error') throw new Error('expected an error result');
      expect(result.response.status).toBe(499);
      await expect(result.response.json()).resolves.toEqual({
        error:
          'The client disconnected before the upstream provider responded, so the request was cancelled. The upstream provider did not fail.',
        error_type: 'client_disconnect',
        message:
          'The client disconnected before the upstream provider responded, so the request was cancelled. The upstream provider did not fail.',
      });
    }
  );

  it.each(['high', 'medium', 'low', 'minimal', 'none', null])(
    'reports a gateway timeout without advice for %s effort',
    async reasoningEffort => {
      const timeoutError = new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError'
      );
      global.fetch = jest.fn().mockRejectedValue(timeoutError);

      const result = await upstreamRequest({
        durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
        search: '',
        method: 'POST',
        request: {
          kind: 'chat_completions',
          body: {
            model: 'test-model',
            messages: [{ role: 'user', content: 'test' }],
          },
        },
        extraHeaders: {},
        provider: OPENROUTER,
        reasoningEffort,
      });

      expect(result.type).toBe('error');
      if (result.type !== 'error') throw new Error('expected an error result');
      expect(result.response.status).toBe(503);
      await expect(result.response.json()).resolves.toEqual({
        error: 'The upstream provider did not send response headers before the gateway timeout.',
        error_type: 'upstream_disconnect',
        message: 'The upstream provider did not send response headers before the gateway timeout.',
      });
    }
  );

  describe.each(['xhigh', 'max'])('with %s reasoning effort', reasoningEffort => {
    test.each([
      { family: 'request_timeout', error: new DOMException('Timed out', 'TimeoutError') },
      {
        family: 'headers_timeout',
        error: new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }),
      },
      {
        family: 'connect_timeout',
        error: new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
      },
      {
        family: 'read_timeout',
        error: new TypeError('fetch failed', { cause: { code: 'UND_ERR_BODY_TIMEOUT' } }),
      },
      {
        family: 'read_timeout',
        error: new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }),
      },
    ])('appends advice for $family before the request id', async ({ error }) => {
      global.fetch = jest.fn().mockRejectedValue(error);

      const result = await upstreamRequest({
        durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
        search: '',
        method: 'POST',
        request: {
          kind: 'chat_completions',
          body: { model: 'test-model', messages: [{ role: 'user', content: 'test' }] },
        },
        extraHeaders: {},
        provider: OPENROUTER,
        reasoningEffort,
        vercelRequestId: 'iad1::iad1::request-id',
      });

      expect(result.type).toBe('error');
      if (result.type !== 'error') throw new Error('expected an error result');
      expect(result.response.status).toBe(503);
      const message = `The upstream provider did not send response headers before the gateway timeout. Try lowering the reasoning effort from "${reasoningEffort}" to "high" or lower to reduce the chance of timeouts. (request id: iad1::iad1::request-id)`;
      await expect(result.response.json()).resolves.toEqual({
        error: message,
        error_type: 'upstream_disconnect',
        message,
        vercel_request_id: 'iad1::iad1::request-id',
      });
    });

    test.each([
      {
        family: 'conn_reset',
        error: new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
      },
      { family: 'unknown', error: new TypeError('fetch failed') },
      { family: 'abort', error: new DOMException('Aborted', 'AbortError') },
    ])('does not append advice for $family', async ({ error }) => {
      global.fetch = jest.fn().mockRejectedValue(error);

      const result = await upstreamRequest({
        durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
        search: '',
        method: 'POST',
        request: {
          kind: 'chat_completions',
          body: { model: 'test-model', messages: [{ role: 'user', content: 'test' }] },
        },
        extraHeaders: {},
        provider: OPENROUTER,
        reasoningEffort,
      });

      expect(result.type).toBe('error');
      if (result.type !== 'error') throw new Error('expected an error result');
      expect(result.response.status).toBe(503);
      await expect(result.response.json()).resolves.toEqual({
        error: 'The upstream provider closed the connection before sending a response.',
        error_type: 'upstream_disconnect',
        message: 'The upstream provider closed the connection before sending a response.',
      });
    });
  });

  it('reports an upstream disconnect when the upstream connection fails', async () => {
    const resetCause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    global.fetch = jest
      .fn()
      .mockRejectedValue(new TypeError('fetch failed', { cause: resetCause }));

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'test' }],
        },
      },
      extraHeaders: {},
      provider: OPENROUTER,
    });

    expect(result.type).toBe('error');
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    await expect(result.response.json()).resolves.toEqual({
      error: 'The upstream provider closed the connection before sending a response.',
      error_type: 'upstream_disconnect',
      message: 'The upstream provider closed the connection before sending a response.',
    });
  });

  it('includes the vercel request id in the error message and failure metadata', async () => {
    const resetCause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    global.fetch = jest
      .fn()
      .mockRejectedValue(new TypeError('fetch failed', { cause: resetCause }));

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'test' }],
        },
      },
      extraHeaders: {},
      provider: OPENROUTER,
      vercelRequestId: 'iad1::iad1::request-id',
    });

    expect(result.type).toBe('error');
    if (result.type !== 'error') throw new Error('expected an error result');
    await expect(result.response.json()).resolves.toEqual({
      error:
        'The upstream provider closed the connection before sending a response. (request id: iad1::iad1::request-id)',
      error_type: 'upstream_disconnect',
      message:
        'The upstream provider closed the connection before sending a response. (request id: iad1::iad1::request-id)',
      vercel_request_id: 'iad1::iad1::request-id',
    });
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        extra: expect.objectContaining({ vercelRequestId: 'iad1::iad1::request-id' }),
      })
    );
  });

  it('includes the vercel request id when the client disconnects', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'test' }],
        },
      },
      extraHeaders: {},
      provider: OPENROUTER,
      signal: controller.signal,
      vercelRequestId: 'iad1::iad1::request-id',
    });

    expect(result.type).toBe('error');
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(499);
    await expect(result.response.json()).resolves.toMatchObject({
      error_type: 'client_disconnect',
      vercel_request_id: 'iad1::iad1::request-id',
    });
  });

  it('classifies request timeout aborts separately', async () => {
    const timeoutError = new DOMException(
      'The operation was aborted due to timeout',
      'TimeoutError'
    );
    const mockFetch = jest.fn().mockRejectedValue(timeoutError);
    global.fetch = mockFetch;

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'test' }],
        },
      },
      extraHeaders: {},
      provider: OPENROUTER,
    });

    expect(result.type).toBe('error');

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Error',
        message: 'OpenRouter upstream request failed',
      }),
      expect.objectContaining({
        tags: expect.objectContaining({ failure_family: 'request_timeout' }),
        extra: expect.objectContaining({ failureFamily: 'request_timeout' }),
      })
    );
  });

  it('preserves fetch failures when diagnostic enrichment throws', async () => {
    const fetchError = new TypeError('fetch failed');
    Object.defineProperty(fetchError, 'cause', {
      get() {
        throw new Error('cause getter failed');
      },
    });
    const mockFetch = jest.fn().mockRejectedValue(fetchError);
    global.fetch = mockFetch;

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'test' }],
        },
      },
      extraHeaders: {},
      provider: OPENROUTER,
    });

    expect(result.type).toBe('error');
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('redacts URLs from captured fetch and cause messages', async () => {
    const resetCause = Object.assign(
      new Error('socket reset at https://gateway.example.test/v1?cause=cause-secret'),
      {
        code: 'ECONNRESET',
        name: 'SocketResetError',
      }
    );
    const fetchError = new TypeError(
      'fetch failed for https://gateway.example.test/v1?error=error-secret',
      { cause: resetCause }
    );
    const mockFetch = jest.fn().mockRejectedValue(fetchError);
    global.fetch = mockFetch;

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '?trace=search-secret',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'body-secret-content' }],
        },
      },
      extraHeaders: {},
      provider: {
        ...OPENROUTER,
        type: 'custom',
        apiUrl: 'https://gateway.example.test/v1?token=url-secret',
      },
    });

    expect(result.type).toBe('error');

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'TypeError',
        message: 'fetch failed for [redacted-url]',
      }),
      expect.objectContaining({
        tags: expect.objectContaining({ failure_family: 'conn_reset' }),
        extra: expect.objectContaining({
          failureFamily: 'conn_reset',
          errorMessage: 'fetch failed for [redacted-url]',
          causeMessage: 'socket reset at [redacted-url]',
        }),
      })
    );

    const capturedOptions = JSON.stringify(mockCaptureException.mock.calls[0]?.[1]);
    expect(capturedOptions).not.toContain('cause-secret');
    expect(capturedOptions).not.toContain('error-secret');
    expect(capturedOptions).not.toContain('url-secret');
    expect(capturedOptions).not.toContain('search-secret');
    expect(capturedOptions).not.toContain('body-secret-content');
  });

  it('classifies ETIMEDOUT transport failures as read timeouts', async () => {
    const timeoutCause = Object.assign(new Error('socket read timed out'), {
      code: 'ETIMEDOUT',
      name: 'SocketTimeoutError',
    });
    const fetchError = new TypeError('fetch failed', { cause: timeoutCause });
    const mockFetch = jest.fn().mockRejectedValue(fetchError);
    global.fetch = mockFetch;

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'test' }],
        },
      },
      extraHeaders: {},
      provider: OPENROUTER,
    });

    expect(result.type).toBe('error');

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Error', message: 'OpenRouter upstream request failed' }),
      expect.objectContaining({
        tags: expect.objectContaining({ failure_family: 'read_timeout' }),
        extra: expect.objectContaining({
          failureFamily: 'read_timeout',
        }),
      })
    );
  });

  it('captures safe timeout metadata on provider fetch failures', async () => {
    const timeoutCause = Object.assign(new Error('Headers Timeout Error'), {
      code: 'UND_ERR_HEADERS_TIMEOUT',
      name: 'HeadersTimeoutError',
    });
    const fetchError = new TypeError('fetch failed', { cause: timeoutCause });
    const mockFetch = jest.fn().mockRejectedValue(fetchError);
    global.fetch = mockFetch;

    const result = await upstreamRequest({
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      reasoningEffort: null,
      search: '?trace=search-secret',
      method: 'POST',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'test-model',
          messages: [{ role: 'user', content: 'body-secret-content' }],
        },
      },
      extraHeaders: { 'x-safe-extra-header': 'extra-header-secret' },
      provider: {
        ...OPENROUTER,
        apiUrl: 'https://gateway.example.test/v1?token=url-secret',
        apiKey: 'provider-api-key-secret',
      },
    });

    expect(result.type).toBe('error');

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Error', message: 'OpenRouter upstream request failed' }),
      expect.objectContaining({
        level: 'error',
        tags: expect.objectContaining({
          source: 'ai-gateway-upstream-fetch',
          provider: 'openrouter',
          failure_family: 'headers_timeout',
        }),
        extra: expect.objectContaining({
          providerId: 'openrouter',
          targetHost: 'gateway.example.test',
          path: '/chat/completions',
          failureFamily: 'headers_timeout',
          errorName: 'Error',
          errorMessage: 'OpenRouter upstream request failed',
        }),
      })
    );

    const capturedOptions = JSON.stringify(mockCaptureException.mock.calls[0]?.[1]);
    expect(mockCaptureException.mock.calls[0]?.[0]).not.toHaveProperty('cause');
    expect(capturedOptions).not.toContain('Headers Timeout Error');
    expect(capturedOptions).not.toContain('provider-api-key-secret');
    expect(capturedOptions).not.toContain('url-secret');
    expect(capturedOptions).not.toContain('search-secret');
    expect(capturedOptions).not.toContain('body-secret-content');
    expect(capturedOptions).not.toContain('extra-header-secret');
  });
});
