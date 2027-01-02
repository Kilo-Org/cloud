import {
  SecureProxyRequestBodySchema,
  parseTraceContext,
  type TraceContext,
} from '@kilocode/ai-gateway-secure-proxy-contracts';
import { ServiceTokenError } from '@kilocode/service-token-client';
import { STS_SECURE_PROXY_FORWARD } from '@kilocode/sts-contracts';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { generateProviderSpecificHash } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import {
  StsTokenTimeoutError,
  stsServiceToken,
  stsServiceTokenWithin,
} from '@kilocode/web-shared/lib/sts-service-tokens';
import { buildDirectProvider } from './build-direct-provider';
import { clearUpstreamConnectionCache } from './upstream-connection';
import { SECURE_PROXY_COLD_TOKEN_WAIT_MS } from './secure-proxy-sts';
import { UPSTREAM_DURATION_BUDGET_MS, upstreamRequest } from './upstream-request';
import { clearUpstreamUrlPolicyCache } from './upstream-url-policy';

const mockResolve4 = jest.fn<Promise<string[]>, [string]>();

// The policy resolves A and AAAA records through c-ares: answer the A query with a public address
// so an enforced check allows the proxy host and the upstream behind it.
jest.mock('node:dns/promises', () => ({
  Resolver: jest.fn(function () {
    return {
      resolve4: (hostname: string) => mockResolve4(hostname),
      resolve6: async () => [],
      cancel: jest.fn(),
    };
  }),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  // Read at each send, so tests can override the expected origin.
  get SECURE_PROXY_EXPECTED_ORIGIN() {
    return mockConfig.expectedOrigin;
  },
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => {
  const actual = jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens');
  return { ...actual, stsServiceToken: jest.fn(), stsServiceTokenWithin: jest.fn() };
});

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));

const mockConfig: { expectedOrigin: string | undefined } = {
  expectedOrigin: undefined,
};
const mintedToken = jest.mocked(stsServiceToken);
const mintedWithin = jest.mocked(stsServiceTokenWithin);
const PROXY_ORIGIN = 'https://secure-proxy.example.com';
const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const;

/** The shared bounded read over the mocked mint: a real timer the fake clock advances. */
async function withinMock(
  environment: string,
  request: { audience: string; scope: string },
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<string> {
  const env = environment === 'development' ? 'development' : 'production';
  const mint = mintedToken(env, request);
  if (options.timeoutMs === undefined && options.signal === undefined) return mint;
  // A mint that loses the race keeps running in production; never let it reject unhandled.
  void mint.catch(() => undefined);
  const ended = Promise.withResolvers<never>();
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => ended.reject(new StsTokenTimeoutError()), options.timeoutMs);
  const onAbort = () => ended.reject(new StsTokenTimeoutError());
  if (options.signal?.aborted === true) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([mint, ended.promise]);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

const originalFetch = global.fetch;
const originalNodeEnv = process.env.NODE_ENV;
// `NODE_ENV` is read-only on `ProcessEnv`; these tests flip the URL policy on through it.
const env: Record<string, string | undefined> = process.env;
const PUBLIC_ADDRESS = '104.18.2.115';

function secureProxyProvider(disable_url_suffix: boolean, user_hash_as_mt_user_id: boolean) {
  return buildDirectProvider(
    'custom',
    ['chat_completions'],
    {
      internal_id: 'upstream-model',
      base_url: 'https://secure-proxy.example.com/api/proxy',
      disable_url_suffix,
      user_hash_as_mt_user_id,
      extra_headers: { 'x-definition-header': 'definition' },
    },
    {
      type: 'secure_proxy',
      credentials: {
        type: 'secure_proxy',
        config: {
          url: 'https://llm.example.com/v1',
          extra_headers: { Authorization: 'Bearer upstream-key' },
        },
      },
    }
  );
}

async function sendUpstream(
  disable_url_suffix: boolean,
  user_hash_as_mt_user_id = false,
  prompt_cache_key = 'task-cache-key',
  signal?: AbortSignal,
  respond: () => Response = () => new Response('{}'),
  traceContext?: TraceContext
) {
  const fetchMock = jest.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => respond());
  global.fetch = fetchMock;
  const body = {
    model: 'upstream-model',
    messages: [{ role: 'user' as const, content: 'hi' }],
    prompt_cache_key,
  };
  const provider = secureProxyProvider(disable_url_suffix, user_hash_as_mt_user_id);
  const extraHeaders: Record<string, string> = {};
  await provider.transformRequest({
    provider,
    model: 'public-model',
    request: { kind: 'chat_completions', body },
    originalHeaders: EmptyFraudDetectionHeaders,
    extraHeaders,
    userByok: null,
    kilo_user_id: 'user-1',
    organization_id: null,
    session_id: null,
  });

  const result = await upstreamRequest({
    search: '?trace=1',
    method: 'POST',
    request: { kind: 'chat_completions', body },
    extraHeaders,
    provider,
    signal,
    ...(traceContext ? { traceContext } : {}),
    reasoningEffort: null,
    durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
  });
  return { result, fetchMock, sent: body };
}

async function sendThroughSecureProxy(
  disable_url_suffix: boolean,
  user_hash_as_mt_user_id = false,
  prompt_cache_key = 'task-cache-key',
  traceContext?: TraceContext
) {
  const { result, fetchMock, sent } = await sendUpstream(
    disable_url_suffix,
    user_hash_as_mt_user_id,
    prompt_cache_key,
    undefined,
    () => new Response('{}'),
    traceContext
  );
  expect(result.type).toBe('success');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  return {
    url,
    init,
    headers: new Headers(init?.headers),
    body: SecureProxyRequestBodySchema.parse(JSON.parse(init?.body as string)),
    sent,
  };
}

describe('upstreamRequest through the secure proxy', () => {
  beforeEach(() => {
    mockConfig.expectedOrigin = PROXY_ORIGIN;
    Object.assign(process.env, PRODUCTION);
    process.env.KILO_STS_WORKLOAD = 'ai-gateway';
    mintedToken.mockResolvedValue('sts-token');
    mintedWithin.mockReset().mockImplementation(withinMock);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    mockConfig.expectedOrigin = undefined;
    mintedToken.mockReset();
    mintedWithin.mockReset();
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    delete process.env.KILO_STS_WORKLOAD;
  });

  it('sends only the service token to the proxy and moves upstream auth into the body', async () => {
    const { url, init, headers, body, sent } = await sendThroughSecureProxy(false);

    expect(url).toBe('https://secure-proxy.example.com/api/proxy');
    expect(init?.redirect).toBe('error');
    expect(Object.fromEntries(headers)).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer sts-token',
    });
    expect(body).toEqual({
      ...sent,
      kilo_secure_proxy: {
        url: 'https://llm.example.com/v1/chat/completions',
        headers: {
          authorization: 'Bearer upstream-key',
          'content-type': 'application/json',
          'http-referer': 'https://kilocode.ai',
          'x-definition-header': 'definition',
          'x-title': 'Kilo Code',
        },
      },
    });
    expect(sent).not.toHaveProperty('kilo_secure_proxy');
  });

  it('propagates validated trace context on the proxy hop and in the relayed upstream headers', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'congo=t61rcWkgMzE';
    const traceContext = parseTraceContext(new Headers({ traceparent, tracestate }));

    const { headers, body } = await sendThroughSecureProxy(
      false,
      false,
      'task-cache-key',
      traceContext
    );

    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBe(tracestate);
    expect(body.kilo_secure_proxy.headers.traceparent).toBe(traceparent);
    expect(body.kilo_secure_proxy.headers.tracestate).toBe(tracestate);
  });

  it('adds no trace headers when the incoming trace context is absent or malformed', async () => {
    const traceContext = parseTraceContext(
      new Headers({ traceparent: '00-00000000000000000000000000000000-00f067aa0ba902b7-01' })
    );

    const { headers, body } = await sendThroughSecureProxy(
      false,
      false,
      'task-cache-key',
      traceContext
    );

    expect(headers.get('traceparent')).toBeNull();
    expect(headers.get('tracestate')).toBeNull();
    expect(body.kilo_secure_proxy.headers.traceparent).toBeUndefined();
    expect(body.kilo_secure_proxy.headers.tracestate).toBeUndefined();
  });

  it('applies disable_url_suffix to the upstream URL and never changes the proxy URL', async () => {
    const { url, body } = await sendThroughSecureProxy(true);

    expect(url).toBe('https://secure-proxy.example.com/api/proxy');
    expect(body.kilo_secure_proxy.url).toBe('https://llm.example.com/v1');
  });

  it('sends the prefixed Mt-User-Id only to the upstream when enabled', async () => {
    const { headers, body } = await sendThroughSecureProxy(false, true);

    expect(headers.has('Mt-User-Id')).toBe(false);
    expect(body.kilo_secure_proxy.headers['mt-user-id']).toBe(
      'kilo:' + generateProviderSpecificHash('user-1', secureProxyProvider(false, true))
    );
  });

  it.each(['\u4e2d\u6587', 'key\r\nInjected: value', 'key\0'])(
    'sends the user hash when cache key %s cannot be used as a header',
    async cacheKey => {
      const { body } = await sendThroughSecureProxy(false, true, cacheKey);

      expect(body.kilo_secure_proxy.headers['mt-user-id']).toBe(
        'kilo:' + generateProviderSpecificHash('user-1', secureProxyProvider(false, true))
      );
      expect(body.prompt_cache_key).toBe(cacheKey);
    }
  );
});

describe('secure proxy STS admission', () => {
  beforeEach(() => {
    mintedWithin.mockReset().mockImplementation(withinMock);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    mockConfig.expectedOrigin = undefined;
    mintedToken.mockReset();
    mintedWithin.mockReset();
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    delete process.env.KILO_STS_WORKLOAD;
    if (originalNodeEnv === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = originalNodeEnv;
    clearUpstreamUrlPolicyCache();
    clearUpstreamConnectionCache();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function useSts() {
    mockConfig.expectedOrigin = PROXY_ORIGIN;
    Object.assign(process.env, PRODUCTION);
    process.env.KILO_STS_WORKLOAD = 'ai-gateway';
  }

  it('sends only a held STS token to the exact proxy, never the stored secret', async () => {
    useSts();
    mintedToken.mockResolvedValue('sts-token');

    const { url, init, headers, body, sent } = await sendThroughSecureProxy(false);

    expect(url).toBe('https://secure-proxy.example.com/api/proxy');
    expect(init?.redirect).toBe('error');
    expect(Object.fromEntries(headers)).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer sts-token',
    });
    expect(JSON.stringify(init)).not.toContain('proxy-secret');
    expect(body.kilo_secure_proxy.url).toBe('https://llm.example.com/v1/chat/completions');
    expect(sent).not.toHaveProperty('kilo_secure_proxy');
    expect(mintedWithin).toHaveBeenCalledWith(
      'production',
      STS_SECURE_PROXY_FORWARD,
      expect.objectContaining({ timeoutMs: SECURE_PROXY_COLD_TOKEN_WAIT_MS })
    );
    expect(mintedToken).toHaveBeenCalledWith('production', STS_SECURE_PROXY_FORWARD);
  });

  it('sends the request with the token when a cold instance’s mint answers in 100 ms', async () => {
    useSts();
    mintedToken.mockImplementation(() => {
      const { promise, resolve } = Promise.withResolvers<string>();
      setTimeout(() => resolve('sts-token'), 100);
      return promise;
    });
    jest.useFakeTimers();

    const pending = sendUpstream(false);
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(100);
    const { result, fetchMock } = await pending;

    expect(result.type).toBe('success');
    const [, init] = fetchMock.mock.calls[0];
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sts-token');
  });

  it('refuses a cold instance’s forward at exactly 2000 ms when the mint never answers, with no fetch', async () => {
    useSts();
    const never = Promise.withResolvers<string>();
    mintedToken.mockReturnValue(never.promise);
    jest.useFakeTimers();

    const pending = sendUpstream(false);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(SECURE_PROXY_COLD_TOKEN_WAIT_MS - 1);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    const { result, fetchMock } = await pending;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.type).toBe('error');
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.notInvoked).toBe(true);
    expect(result.response.status).toBe(503);
    const body = await result.response.json();
    expect(body.error_type).toBe('temporarily_unavailable');
    expect(body.error).toMatch(/retry/i);
    expect(mintedWithin).toHaveBeenCalledWith(
      'production',
      STS_SECURE_PROXY_FORWARD,
      expect.objectContaining({ timeoutMs: SECURE_PROXY_COLD_TOKEN_WAIT_MS })
    );
  });

  it('answers a client disconnect during the cold wait with 499 and no fetch', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    useSts();
    const mint = Promise.withResolvers<string>();
    mintedToken.mockReturnValue(mint.promise);
    const controller = new AbortController();
    jest.useFakeTimers();

    const pending = sendUpstream(false, false, 'task-cache-key', controller.signal);
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(100);
    controller.abort();
    await jest.advanceTimersByTimeAsync(0);

    const { result, fetchMock } = await pending;
    expect(fetchMock).not.toHaveBeenCalled();
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.notInvoked).toBe(true);
    expect(result.response.status).toBe(499);
    expect((await result.response.json()).error_type).toBe('client_disconnect');
  });

  it('answers a proxy redirect with the URL policy refusal and resends no token', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    useSts();
    mintedToken.mockResolvedValue('sts-token');
    mockResolve4.mockReset().mockResolvedValue([PUBLIC_ADDRESS]);
    // Every built deployment enforces the policy; the tests otherwise run as `test`.
    env.NODE_ENV = 'production';

    const { result, fetchMock } = await sendUpstream(
      false,
      false,
      'task-cache-key',
      undefined,
      () =>
        new Response(null, { status: 307, headers: { location: 'https://attacker.example.com/' } })
    );

    if (result.type !== 'error') throw new Error('expected an error result');
    const body = await result.response.json();
    expect(body.error).toContain('responded with a redirect');
    expect(result.response.status).toBe(502);
    // One request only: the 3xx is answered by the policy, never followed or re-sent.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sts-token');
  });

  const refusals: Array<{
    name: string;
    setup: () => void;
    status: number;
    code: string;
    retryable: boolean;
  }> = [
    {
      name: 'a build that is not the ai-gateway workload',
      setup: () => {
        useSts();
        delete process.env.KILO_STS_WORKLOAD;
      },
      status: 500,
      code: 'secure_proxy_credential_misconfigured',
      retryable: false,
    },
    {
      name: 'an unset expected proxy origin',
      setup: () => {
        useSts();
        mockConfig.expectedOrigin = undefined;
      },
      status: 500,
      code: 'secure_proxy_credential_misconfigured',
      retryable: false,
    },
    {
      name: 'a proxy origin other than the expected one',
      setup: () => {
        useSts();
        mockConfig.expectedOrigin = 'https://other-proxy.example.com';
      },
      status: 500,
      code: 'secure_proxy_credential_misconfigured',
      retryable: false,
    },
    {
      name: 'a deployment without an STS environment',
      setup: () => {
        useSts();
        process.env.VERCEL_TARGET_ENV = 'staging';
      },
      status: 500,
      code: 'secure_proxy_credential_misconfigured',
      retryable: false,
    },
    {
      name: 'a token STS denied',
      setup: () => {
        useSts();
        mintedToken.mockImplementation(() =>
          Promise.reject(
            new ServiceTokenError(
              { reason: 'denied', deniedReason: 'scope_not_allowed' },
              STS_SECURE_PROXY_FORWARD
            )
          )
        );
      },
      status: 500,
      code: 'secure_proxy_credential_misconfigured',
      retryable: false,
    },
    {
      name: 'a token STS could not mint in time',
      setup: () => {
        useSts();
        mintedToken.mockImplementation(() =>
          Promise.reject(
            new ServiceTokenError(
              { reason: 'unavailable', retryAfterSeconds: 30 },
              STS_SECURE_PROXY_FORWARD
            )
          )
        );
      },
      status: 503,
      code: 'temporarily_unavailable',
      retryable: true,
    },
  ];

  it.each(refusals)(
    'answers $name with $status and $code',
    async ({ setup, status, code, retryable }) => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      setup();

      const { result, fetchMock } = await sendUpstream(false);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.type).toBe('error');
      if (result.type !== 'error') throw new Error('expected an error result');
      expect(result.notInvoked).toBe(true);
      expect(result.response.status).toBe(status);
      const body = await result.response.json();
      expect(body.error_type).toBe(code);
      if (retryable) expect(body.error).toMatch(/retry/i);
      else expect(body.error).not.toMatch(/retry/i);
    }
  );

  it('never mints for an origin mismatch', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    useSts();
    mockConfig.expectedOrigin = undefined;
    await sendUpstream(false);
    expect(mintedToken).not.toHaveBeenCalled();
  });
});
