import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { handleSecureProxyRequest } from './secure-proxy';
import type * as CredentialAdmission from './credential-admission';

const originalFetch = global.fetch;

vi.mock('./credential-admission', async importOriginal => ({
  ...(await importOriginal<typeof CredentialAdmission>()),
  createServiceTokenAdmission: () => async () => null,
}));

const VALID_UPSTREAM_BODY = {
  kilo_secure_proxy: { url: 'https://llm.example.com', headers: {} },
};

function proxyRequest(body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new Request('https://secure-proxy.example.com/api/proxy', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

function mockUpstream(response: Response) {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
  global.fetch = fetchMock;
  return fetchMock;
}

function onlyFetchCall(fetchMock: Mock<typeof fetch>) {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  return { url, init, headers: new Headers(init?.headers) };
}

describe('handleSecureProxyRequest', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('forwards the body without the config to the configured URL with the configured headers', async () => {
    const fetchMock = mockUpstream(new Response('{"ok":true}', { status: 200 }));

    await handleSecureProxyRequest(
      proxyRequest(
        {
          model: 'upstream-model',
          messages: [{ role: 'user', content: 'hello' }],
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions?api-version=1',
            headers: { authorization: 'Bearer upstream-key', 'x-custom': 'value' },
          },
        },
        { cookie: 'session=1', 'x-forwarded-for': '203.0.113.1' }
      )
    );

    const { url, init, headers } = onlyFetchCall(fetchMock);
    expect(url).toBe('https://llm.example.com/v1/chat/completions?api-version=1');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'upstream-model',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(Object.fromEntries(headers)).toEqual({
      authorization: 'Bearer upstream-key',
      'content-type': 'application/json',
      'x-custom': 'value',
    });
  });

  it('forwards validated incoming trace context and ignores trace headers in the body config', async () => {
    const fetchMock = mockUpstream(new Response('{"ok":true}', { status: 200 }));
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions',
            headers: {
              authorization: 'Bearer upstream-key',
              traceparent: '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
              tracestate: 'b'.repeat(513),
            },
          },
        },
        { traceparent, tracestate: 'congo=t61rcWkgMzE' }
      )
    );

    const { headers } = onlyFetchCall(fetchMock);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBe('congo=t61rcWkgMzE');
    expect(headers.get('authorization')).toBe('Bearer upstream-key');
  });

  it('strips body tracestate when the incoming traceparent is valid and tracestate is absent', async () => {
    const fetchMock = mockUpstream(new Response('{"ok":true}', { status: 200 }));
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions',
            headers: {
              authorization: 'Bearer upstream-key',
              'x-custom': 'value',
              TraceState: 'body=should-be-stripped',
            },
          },
        },
        { traceparent }
      )
    );

    const { headers } = onlyFetchCall(fetchMock);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBeNull();
    expect(headers.get('authorization')).toBe('Bearer upstream-key');
    expect(headers.get('x-custom')).toBe('value');
  });

  it('strips body tracestate when the incoming traceparent is valid and tracestate is malformed', async () => {
    const fetchMock = mockUpstream(new Response('{"ok":true}', { status: 200 }));
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions',
            headers: {
              authorization: 'Bearer upstream-key',
              'x-custom': 'value',
              tracestate: 'body=should-be-stripped',
            },
          },
        },
        { traceparent, tracestate: 'b'.repeat(513) }
      )
    );

    const { headers } = onlyFetchCall(fetchMock);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBeNull();
    expect(headers.get('authorization')).toBe('Bearer upstream-key');
    expect(headers.get('x-custom')).toBe('value');
  });

  it('drops trace headers entirely when the incoming traceparent is malformed', async () => {
    const fetchMock = mockUpstream(new Response('{"ok":true}', { status: 200 }));

    await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions',
            headers: {
              traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
              tracestate: 'congo=t61rcWkgMzE',
            },
          },
        },
        { traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }
      )
    );

    const { headers } = onlyFetchCall(fetchMock);
    expect(headers.get('traceparent')).toBeNull();
    expect(headers.get('tracestate')).toBeNull();
  });

  it('logs only the trace id for a traced request without credentials', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    mockUpstream(new Response('{"ok":true}', { status: 200 }));

    await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions?key=query-secret',
            headers: { authorization: 'Bearer upstream-key' },
          },
        },
        { traceparent }
      )
    );

    expect(console.log).toHaveBeenCalledWith(
      '[secure-proxy] Upstream responded',
      expect.objectContaining({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736' })
    );
    const logged = JSON.stringify(vi.mocked(console.log).mock.calls);
    expect(logged).not.toContain('query-secret');
    expect(logged).not.toContain('upstream-key');
    expect(logged).not.toContain(traceparent);
  });

  it('returns the upstream body and status with only safe response headers', async () => {
    mockUpstream(
      new Response('data: hello\n\n', {
        status: 429,
        headers: {
          date: 'Tue, 19 Dec 2026 00:00:00 GMT',
          'content-type': 'text/event-stream',
          'request-id': 'req-1',
          'retry-after': '7',
          'retry-after-ms': '6500',
          'set-cookie': 'upstream=1',
          'x-upstream-secret': 'leak',
        },
      })
    );

    const response = await handleSecureProxyRequest(
      proxyRequest({
        kilo_secure_proxy: { url: 'https://llm.example.com/v1/messages', headers: {} },
      })
    );

    expect(response.status).toBe(429);
    await expect(response.text()).resolves.toBe('data: hello\n\n');
    expect(response.headers.get('date')).toBe('Tue, 19 Dec 2026 00:00:00 GMT');
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('request-id')).toBe('req-1');
    expect(response.headers.get('retry-after')).toBe('7');
    expect(response.headers.get('retry-after-ms')).toBe('6500');
    expect(response.headers.get('content-encoding')).toBe('identity');
    expect(response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-upstream-secret')).toBeNull();
  });

  it('sets no-cache, no-transform on relayed responses without mutating upstream headers', async () => {
    const upstream = new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
    });
    mockUpstream(upstream);

    const response = await handleSecureProxyRequest(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(response.headers.get('content-encoding')).toBe('identity');
    expect(upstream.headers.get('cache-control')).toBe('public, max-age=3600');
  });

  it.each([
    ['a non-JSON body', 'not json'],
    ['a missing config', { model: 'm' }],
    ['a non-HTTPS URL', { kilo_secure_proxy: { url: 'http://llm.example.com', headers: {} } }],
    [
      'an invalid header name',
      { kilo_secure_proxy: { url: 'https://llm.example.com', headers: { 'bad header': 'x' } } },
    ],
  ])('rejects %s without calling upstream', async (_description, body) => {
    const fetchMock = mockUpstream(new Response('{}'));

    const response = await handleSecureProxyRequest(proxyRequest(body));

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sets no-cache, no-transform on relayed SSE responses', async () => {
    mockUpstream(
      new Response('data: hello\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'public, max-age=60' },
      })
    );

    const response = await handleSecureProxyRequest(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(response.headers.get('content-encoding')).toBe('identity');
  });

  it('turns an upstream redirect into an error without exposing the location', async () => {
    mockUpstream(
      new Response(null, { status: 307, headers: { location: 'https://elsewhere.example.com' } })
    );

    const response = await handleSecureProxyRequest(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.status).toBe(502);
    expect(response.headers.get('location')).toBeNull();
    await expect(response.json()).resolves.toEqual({
      error:
        'Upstream responded with a redirect (HTTP 307), which the secure proxy does not follow',
    });
  });

  it('returns 502 without details when the upstream fetch fails', async () => {
    global.fetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error('connect ECONNREFUSED https://llm.example.com'));

    const response = await handleSecureProxyRequest(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: 'Upstream request failed' });
  });

  it('logs fetch failures with the upstream host only', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    global.fetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError('fetch failed', { cause }));

    await handleSecureProxyRequest(
      proxyRequest({
        kilo_secure_proxy: {
          url: 'https://llm.example.com/v1/chat/completions?key=query-secret',
          headers: { authorization: 'Bearer upstream-key' },
        },
      })
    );

    expect(console.error).toHaveBeenCalledWith('[secure-proxy] Upstream request failed', {
      upstreamHost: 'llm.example.com',
      errorName: 'TypeError',
      causeName: 'Error',
      causeCode: 'ECONNREFUSED',
    });
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).not.toContain('query-secret');
    expect(logged).not.toContain('upstream-key');
  });

  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

  it('logs trace id when rejecting an invalid request body without logging credentials', async () => {
    const response = await handleSecureProxyRequest(
      proxyRequest('not json', {
        traceparent,
        authorization: 'Bearer incoming-key',
        cookie: 'session=incoming-cookie',
      })
    );

    expect(response.status).toBe(400);
    expect(console.warn).toHaveBeenCalledWith(
      '[secure-proxy] Rejected invalid request body',
      expect.objectContaining({ traceId })
    );
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(logged).not.toContain(traceparent);
    expect(logged).not.toContain('incoming-key');
    expect(logged).not.toContain('incoming-cookie');
  });

  it('logs trace id when rejecting invalid upstream headers without logging credentials', async () => {
    const response = await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions?key=query-secret',
            headers: { 'bad header': 'header-secret', authorization: 'Bearer upstream-key' },
          },
        },
        { traceparent, authorization: 'Bearer incoming-key' }
      )
    );

    expect(response.status).toBe(400);
    expect(console.warn).toHaveBeenCalledWith(
      '[secure-proxy] Rejected invalid upstream headers',
      expect.objectContaining({
        upstreamHost: 'llm.example.com',
        headerNames: ['bad header', 'authorization'],
        traceId,
      })
    );
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(logged).not.toContain(traceparent);
    expect(logged).not.toContain('query-secret');
    expect(logged).not.toContain('header-secret');
    expect(logged).not.toContain('upstream-key');
    expect(logged).not.toContain('incoming-key');
  });

  it('logs trace id for upstream fetch failures without logging credentials', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    global.fetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError('fetch failed', { cause }));

    const response = await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions?key=query-secret',
            headers: { authorization: 'Bearer upstream-key' },
          },
        },
        { traceparent }
      )
    );

    expect(response.status).toBe(502);
    expect(console.error).toHaveBeenCalledWith(
      '[secure-proxy] Upstream request failed',
      expect.objectContaining({
        upstreamHost: 'llm.example.com',
        errorName: 'TypeError',
        causeName: 'Error',
        causeCode: 'ECONNREFUSED',
        traceId,
      })
    );
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).not.toContain(traceparent);
    expect(logged).not.toContain('query-secret');
    expect(logged).not.toContain('upstream-key');
  });

  it('logs trace id as a warning when the client disconnects before upstream responds', async () => {
    const cause = Object.assign(new Error('socket closed'), { code: 'ABORT_ERR' });
    global.fetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError('fetch failed', { cause }));
    const controller = new AbortController();
    controller.abort();

    const response = await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions?key=query-secret',
            headers: { authorization: 'Bearer upstream-key' },
          },
        },
        { traceparent },
        controller.signal
      )
    );

    expect(response.status).toBe(502);
    expect(console.warn).toHaveBeenCalledWith(
      '[secure-proxy] Client disconnected before upstream responded',
      expect.objectContaining({
        upstreamHost: 'llm.example.com',
        errorName: 'TypeError',
        causeName: 'Error',
        causeCode: 'ABORT_ERR',
        traceId,
      })
    );
    expect(console.error).not.toHaveBeenCalled();
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(logged).not.toContain(traceparent);
    expect(logged).not.toContain('query-secret');
    expect(logged).not.toContain('upstream-key');
  });

  it('logs trace id for upstream redirects without logging credentials or location', async () => {
    mockUpstream(
      new Response(null, {
        status: 307,
        headers: { location: 'https://elsewhere.example.com/?key=location-secret' },
      })
    );

    const response = await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions?key=query-secret',
            headers: { authorization: 'Bearer upstream-key' },
          },
        },
        { traceparent }
      )
    );

    expect(response.status).toBe(502);
    expect(console.error).toHaveBeenCalledWith(
      '[secure-proxy] Upstream responded with a redirect',
      expect.objectContaining({ upstreamHost: 'llm.example.com', status: 307, traceId })
    );
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).not.toContain(traceparent);
    expect(logged).not.toContain('query-secret');
    expect(logged).not.toContain('location-secret');
    expect(logged).not.toContain('upstream-key');
  });

  it('logs trace id for non-2xx upstream responses without logging credentials', async () => {
    mockUpstream(new Response('{"error":"rate limited"}', { status: 429 }));

    await handleSecureProxyRequest(
      proxyRequest(
        {
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions?key=query-secret',
            headers: { authorization: 'Bearer upstream-key' },
          },
        },
        { traceparent }
      )
    );

    expect(console.warn).toHaveBeenCalledWith(
      '[secure-proxy] Upstream responded',
      expect.objectContaining({ upstreamHost: 'llm.example.com', status: 429, traceId })
    );
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(logged).not.toContain(traceparent);
    expect(logged).not.toContain('query-secret');
    expect(logged).not.toContain('upstream-key');
  });

  it('omits traceId when traceparent is malformed or absent on rejection, redirect, and error paths', async () => {
    const malformedTraceparent = 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await handleSecureProxyRequest(proxyRequest('not json', { traceparent: malformedTraceparent }));
    expect(vi.mocked(console.warn).mock.lastCall?.[0]).toBe(
      '[secure-proxy] Rejected invalid request body'
    );
    expect(vi.mocked(console.warn).mock.lastCall?.[1]).not.toHaveProperty('traceId');
    expect(JSON.stringify(vi.mocked(console.warn).mock.lastCall)).not.toContain(
      malformedTraceparent
    );

    mockUpstream(
      new Response(null, { status: 302, headers: { location: 'https://elsewhere.com' } })
    );
    await handleSecureProxyRequest(
      proxyRequest(VALID_UPSTREAM_BODY, { traceparent: malformedTraceparent })
    );
    expect(vi.mocked(console.error).mock.lastCall?.[0]).toBe(
      '[secure-proxy] Upstream responded with a redirect'
    );
    expect(vi.mocked(console.error).mock.lastCall?.[1]).not.toHaveProperty('traceId');

    mockUpstream(new Response('{}', { status: 500 }));
    await handleSecureProxyRequest(proxyRequest(VALID_UPSTREAM_BODY));
    expect(vi.mocked(console.warn).mock.lastCall?.[0]).toBe('[secure-proxy] Upstream responded');
    expect(vi.mocked(console.warn).mock.lastCall?.[1]).not.toHaveProperty('traceId');
  });
});
