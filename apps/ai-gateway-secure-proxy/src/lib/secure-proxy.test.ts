import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createSecureProxyHandler } from './secure-proxy';
import type * as CredentialAdmission from './credential-admission';
import type {
  PinnedUpstreamRequest,
  ResolveHostAddresses,
  UpstreamTransport,
} from './upstream-url-policy';

vi.mock('./credential-admission', async importOriginal => ({
  ...(await importOriginal<typeof CredentialAdmission>()),
  createServiceTokenAdmission: () => async () => null,
}));

const PUBLIC_IP = '104.18.2.115';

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

function createHarness({
  response = new Response('{"ok":true}', { status: 200 }),
  sendUpstreamRequest,
  resolveHostAddresses,
}: {
  response?: Response;
  sendUpstreamRequest?: Mock<UpstreamTransport>;
  resolveHostAddresses?: Mock<ResolveHostAddresses>;
} = {}) {
  const resolveMock = resolveHostAddresses ?? vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IP]);
  const sendMock = sendUpstreamRequest ?? vi.fn<UpstreamTransport>(async () => response);
  const handler = createSecureProxyHandler({
    waitUntil: () => {},
    resolveHostAddresses: resolveMock,
    sendUpstreamRequest: sendMock,
  });
  return { handler, resolveMock, sendMock };
}

function onlyUpstreamCall(sendMock: Mock<UpstreamTransport>): PinnedUpstreamRequest {
  expect(sendMock).toHaveBeenCalledTimes(1);
  return sendMock.mock.calls[0][0];
}

describe('handleSecureProxyRequest', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards the body without the config to the configured URL with the configured headers and pinned IP', async () => {
    const { handler, resolveMock, sendMock } = createHarness();

    await handler(
      proxyRequest(
        {
          model: 'upstream-model',
          messages: [{ role: 'user', content: 'hello' }],
          kilo_secure_proxy: {
            url: 'https://llm.example.com/v1/chat/completions?api-version=1',
            headers: {
              authorization: 'Bearer upstream-key',
              'x-custom': 'value',
              host: 'spoofed.example.com',
            },
          },
        },
        { cookie: 'session=1', 'x-forwarded-for': '203.0.113.1' }
      )
    );

    expect(resolveMock).toHaveBeenCalledTimes(1);
    expect(resolveMock).toHaveBeenCalledWith('llm.example.com', expect.any(AbortSignal));
    const call = onlyUpstreamCall(sendMock);
    expect(call.url.toString()).toBe('https://llm.example.com/v1/chat/completions?api-version=1');
    expect(call.hostname).toBe('llm.example.com');
    expect(call.addresses).toEqual([PUBLIC_IP]);
    expect(call.method).toBe('POST');
    expect(JSON.parse(call.body)).toEqual({
      model: 'upstream-model',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(Object.fromEntries(call.headers)).toEqual({
      authorization: 'Bearer upstream-key',
      'content-type': 'application/json',
      'x-custom': 'value',
    });
  });

  it.each(['declared', 'streamed'])('refuses a %s oversized body unforwarded', async size => {
    const { handler, resolveMock, sendMock } = createHarness();
    const chunk = new TextEncoder().encode(' '.repeat(1024 * 1024));
    let sentChunks = 0;
    let cancelled = false;
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: size === 'declared' ? { 'content-length': String(1024 * 1024 * 1024) } : {},
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          sentChunks += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      }),
      duplex: 'half',
    };
    const request = new Request('https://secure-proxy.example.com/api/proxy', init);

    const response = await handler(request);

    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(request.body?.locked).toBe(false);
    expect(sentChunks).toBeLessThan(100);
    expect(resolveMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it.each(['passes its deadline', 'loses its client'])(
    'gives up on a stalled body that %s',
    async reason => {
      vi.useFakeTimers();
      try {
        const { handler, resolveMock, sendMock } = createHarness();
        const controller = new AbortController();
        let cancelled = false;
        const init: RequestInit & { duplex: 'half' } = {
          method: 'POST',
          signal: controller.signal,
          // A complete JSON body that never ends, so only the stop itself refuses it.
          body: new ReadableStream<Uint8Array>({
            start: stream =>
              stream.enqueue(new TextEncoder().encode(JSON.stringify(VALID_UPSTREAM_BODY))),
            cancel() {
              cancelled = true;
            },
          }),
          duplex: 'half',
        };
        const request = new Request('https://secure-proxy.example.com/api/proxy', init);

        const pending = handler(request);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(cancelled).toBe(false);
        if (reason === 'loses its client') controller.abort();
        else await vi.advanceTimersByTimeAsync(120_000);

        expect((await pending).status).toBe(400);
        expect(cancelled).toBe(true);
        expect(request.body?.locked).toBe(false);
        expect(resolveMock).not.toHaveBeenCalled();
        expect(sendMock).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('forwards validated incoming trace context and ignores trace headers in the body config', async () => {
    const { handler, sendMock } = createHarness();
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await handler(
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

    const { headers } = onlyUpstreamCall(sendMock);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBe('congo=t61rcWkgMzE');
    expect(headers.get('authorization')).toBe('Bearer upstream-key');
  });

  it('strips body tracestate when the incoming traceparent is valid and tracestate is absent', async () => {
    const { handler, sendMock } = createHarness();
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await handler(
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

    const { headers } = onlyUpstreamCall(sendMock);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBeNull();
    expect(headers.get('authorization')).toBe('Bearer upstream-key');
    expect(headers.get('x-custom')).toBe('value');
  });

  it('strips body tracestate when the incoming traceparent is valid and tracestate is malformed', async () => {
    const { handler, sendMock } = createHarness();
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    await handler(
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

    const { headers } = onlyUpstreamCall(sendMock);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBeNull();
    expect(headers.get('authorization')).toBe('Bearer upstream-key');
    expect(headers.get('x-custom')).toBe('value');
  });

  it('drops trace headers entirely when the incoming traceparent is malformed', async () => {
    const { handler, sendMock } = createHarness();

    await handler(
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

    const { headers } = onlyUpstreamCall(sendMock);
    expect(headers.get('traceparent')).toBeNull();
    expect(headers.get('tracestate')).toBeNull();
  });

  it('logs only the trace id for a traced request without credentials', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const { handler } = createHarness();

    await handler(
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
    const { handler } = createHarness({
      response: new Response('data: hello\n\n', {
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
      }),
    });

    const response = await handler(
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

  it.each([
    [401, 'www-authenticate', 'Bearer realm="example"'],
    [405, 'allow', 'GET, POST'],
    [407, 'proxy-authenticate', 'Basic realm="example"'],
  ])(
    'relays %s responses with the required %s header and strips other headers',
    async (status, headerName, value) => {
      const upstream = new Response('denied', {
        status,
        headers: {
          [headerName]: value,
          'content-type': 'text/plain',
          'set-cookie': 'upstream=1',
          'x-upstream-secret': 'leak',
        },
      });
      const { handler } = createHarness({ response: upstream });

      const response = await handler(proxyRequest(VALID_UPSTREAM_BODY));

      expect(response.status).toBe(status);
      expect(response.headers.get(headerName)).toBe(value);
      expect(response.headers.get('content-type')).toBe('text/plain');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(response.headers.get('x-upstream-secret')).toBeNull();
      expect(response.headers.get('content-encoding')).toBe('identity');
      expect(response.headers.get('cache-control')).toBe('no-cache, no-transform');
      expect(upstream.headers.get(headerName)).toBe(value);
    }
  );

  it('does not relay challenge headers on unrelated statuses', async () => {
    const upstream = new Response('{"ok":true}', {
      status: 200,
      headers: { 'www-authenticate': 'Bearer', allow: 'GET', 'proxy-authenticate': 'Basic' },
    });
    const { handler } = createHarness({ response: upstream });

    const response = await handler(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(response.headers.get('allow')).toBeNull();
    expect(response.headers.get('proxy-authenticate')).toBeNull();
  });

  it('sets no-cache, no-transform on relayed responses without mutating upstream headers', async () => {
    const upstream = new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
    });
    const { handler } = createHarness({ response: upstream });

    const response = await handler(proxyRequest(VALID_UPSTREAM_BODY));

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
  ])('rejects %s without calling upstream or DNS', async (_description, body) => {
    const { handler, resolveMock, sendMock } = createHarness();

    const response = await handler(proxyRequest(body));

    expect(response.status).toBe(400);
    expect(resolveMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it.each([
    ['localhost', 'https://localhost/v1/chat/completions'],
    ['subdomain of localhost', 'https://api.localhost/v1/chat/completions'],
    ['loopback IPv4', 'https://127.0.0.1/v1/chat/completions'],
    ['obfuscated loopback IPv4', 'https://2130706433/v1/chat/completions'],
    ['cloud metadata IPv4', 'https://169.254.169.254/latest/meta-data'],
    ['RFC1918 10/8 IPv4', 'https://10.0.0.5/v1/chat/completions'],
    ['RFC1918 172.16/12 IPv4', 'https://172.16.0.5/v1/chat/completions'],
    ['RFC1918 192.168/16 IPv4', 'https://192.168.1.5/v1/chat/completions'],
    ['CGNAT IPv4', 'https://100.64.0.1/v1/chat/completions'],
    ['loopback IPv6', 'https://[::1]/v1/chat/completions'],
    ['IPv4-mapped loopback IPv6', 'https://[::ffff:127.0.0.1]/v1/chat/completions'],
    ['AWS metadata IPv6', 'https://[fd00:ec2::254]/latest/meta-data'],
    ['link-local IPv6', 'https://[fe80::1]/v1/chat/completions'],
  ])(
    'rejects %s on the relay hop without resolving DNS or dialing upstream',
    async (_name, url) => {
      const { handler, resolveMock, sendMock } = createHarness();

      const response = await handler(
        proxyRequest({
          kilo_secure_proxy: { url, headers: { authorization: 'Bearer secret' } },
        })
      );

      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toEqual({ error: 'Upstream URL is not allowed' });
      expect(resolveMock).not.toHaveBeenCalled();
      expect(sendMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['loopback IPv4', ['127.0.0.1']],
    ['cloud metadata IPv4', ['169.254.169.254']],
    ['private RFC1918 IPv4', ['10.0.0.5']],
    ['CGNAT IPv4', ['100.64.10.2']],
    ['loopback IPv6', ['::1']],
    ['AWS metadata IPv6', ['fd00:ec2::254']],
    ['mixed public and metadata IPv4', [PUBLIC_IP, '169.254.169.254']],
    ['mixed public and link-local IPv6', [PUBLIC_IP, 'fe80::1']],
  ])(
    'rejects DNS resolving to %s on the relay hop without dialing upstream',
    async (_name, ips) => {
      const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
      const resolveMock = vi.fn<ResolveHostAddresses>(async () => ips);
      const { handler, sendMock } = createHarness({ resolveHostAddresses: resolveMock });

      const response = await handler(
        proxyRequest(
          {
            kilo_secure_proxy: {
              url: 'https://rebind.attacker.example/v1?key=query-secret',
              headers: { authorization: 'Bearer upstream-key' },
            },
          },
          { traceparent }
        )
      );

      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toEqual({ error: 'Upstream URL is not allowed' });
      expect(resolveMock).toHaveBeenCalledTimes(1);
      expect(sendMock).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        '[secure-proxy] Upstream URL rejected',
        expect.objectContaining({
          upstreamHost: 'rebind.attacker.example',
          violation: 'non_public_address',
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        })
      );
      const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
      expect(logged).not.toContain('query-secret');
      expect(logged).not.toContain('upstream-key');
      for (const ip of ips) expect(logged).not.toContain(ip);
    }
  );

  it('returns 503 when upstream DNS resolution fails without dialing upstream', async () => {
    const resolveMock = vi.fn<ResolveHostAddresses>(async () => {
      throw Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' });
    });
    const { handler, sendMock } = createHarness({ resolveHostAddresses: resolveMock });

    const response = await handler(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Upstream host could not be resolved',
    });
    expect(resolveMock).toHaveBeenCalledTimes(1);
    expect(sendMock).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      '[secure-proxy] Upstream URL rejected',
      expect.objectContaining({
        upstreamHost: 'llm.example.com',
        violation: 'dns_lookup_failed',
      })
    );
  });

  it('resolves DNS once and forwards only the validated IP so a rebinding second lookup cannot occur', async () => {
    const resolveMock = vi
      .fn<ResolveHostAddresses>()
      .mockResolvedValueOnce([PUBLIC_IP])
      .mockResolvedValueOnce(['169.254.169.254']);
    const { handler, sendMock } = createHarness({ resolveHostAddresses: resolveMock });

    const response = await handler(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.status).toBe(200);
    expect(resolveMock).toHaveBeenCalledTimes(1);
    const call = onlyUpstreamCall(sendMock);
    expect(call.addresses).toEqual([PUBLIC_IP]);
    expect(resolveMock).toHaveBeenCalledTimes(1);
  });

  it('sets no-cache, no-transform on relayed SSE responses', async () => {
    const { handler } = createHarness({
      response: new Response('data: hello\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'public, max-age=60' },
      }),
    });

    const response = await handler(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(response.headers.get('content-encoding')).toBe('identity');
  });

  it('turns an upstream redirect into an error without exposing the location', async () => {
    const { handler } = createHarness({
      response: new Response(null, {
        status: 307,
        headers: { location: 'https://elsewhere.example.com' },
      }),
    });

    const response = await handler(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.status).toBe(502);
    expect(response.headers.get('location')).toBeNull();
    await expect(response.json()).resolves.toEqual({
      error:
        'Upstream responded with a redirect (HTTP 307), which the secure proxy does not follow',
    });
  });

  it('returns 502 without details when the upstream fetch fails', async () => {
    const sendMock = vi
      .fn<UpstreamTransport>()
      .mockRejectedValue(new Error('connect ECONNREFUSED https://llm.example.com'));
    const { handler } = createHarness({ sendUpstreamRequest: sendMock });

    const response = await handler(proxyRequest(VALID_UPSTREAM_BODY));

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: 'Upstream request failed' });
  });

  it('logs fetch failures with the upstream host only', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const sendMock = vi
      .fn<UpstreamTransport>()
      .mockRejectedValue(new TypeError('fetch failed', { cause }));
    const { handler } = createHarness({ sendUpstreamRequest: sendMock });

    await handler(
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
    const { handler } = createHarness();
    const response = await handler(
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
    const { handler } = createHarness();
    const response = await handler(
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
    const sendMock = vi
      .fn<UpstreamTransport>()
      .mockRejectedValue(new TypeError('fetch failed', { cause }));
    const { handler } = createHarness({ sendUpstreamRequest: sendMock });

    const response = await handler(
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
    const controller = new AbortController();
    const sendMock = vi.fn<UpstreamTransport>(async () => {
      controller.abort();
      throw new TypeError('fetch failed', { cause });
    });
    const { handler } = createHarness({ sendUpstreamRequest: sendMock });

    const response = await handler(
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

  it('logs client disconnect as a warning when the signal aborts during DNS resolution', async () => {
    const controller = new AbortController();
    const resolveMock = vi.fn<ResolveHostAddresses>(() => {
      controller.abort(Object.assign(new Error('client gone'), { code: 'ABORT_ERR' }));
      return Promise.withResolvers<string[]>().promise;
    });
    const { handler, sendMock } = createHarness({ resolveHostAddresses: resolveMock });

    const response = await handler(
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
    expect(sendMock).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      '[secure-proxy] Client disconnected before upstream responded',
      expect.objectContaining({
        upstreamHost: 'llm.example.com',
        traceId,
      })
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it('logs trace id for upstream redirects without logging credentials or location', async () => {
    const { handler } = createHarness({
      response: new Response(null, {
        status: 307,
        headers: { location: 'https://elsewhere.example.com/?key=location-secret' },
      }),
    });

    const response = await handler(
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
    const { handler } = createHarness({
      response: new Response('{"error":"rate limited"}', { status: 429 }),
    });

    await handler(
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

    const { handler: bodyHandler } = createHarness();
    await bodyHandler(proxyRequest('not json', { traceparent: malformedTraceparent }));
    expect(vi.mocked(console.warn).mock.lastCall?.[0]).toBe(
      '[secure-proxy] Rejected invalid request body'
    );
    expect(vi.mocked(console.warn).mock.lastCall?.[1]).not.toHaveProperty('traceId');
    expect(JSON.stringify(vi.mocked(console.warn).mock.lastCall)).not.toContain(
      malformedTraceparent
    );

    const { handler: redirectHandler } = createHarness({
      response: new Response(null, { status: 302, headers: { location: 'https://elsewhere.com' } }),
    });
    await redirectHandler(proxyRequest(VALID_UPSTREAM_BODY, { traceparent: malformedTraceparent }));
    expect(vi.mocked(console.error).mock.lastCall?.[0]).toBe(
      '[secure-proxy] Upstream responded with a redirect'
    );
    expect(vi.mocked(console.error).mock.lastCall?.[1]).not.toHaveProperty('traceId');

    const { handler: errorStatusHandler } = createHarness({
      response: new Response('{}', { status: 500 }),
    });
    await errorStatusHandler(proxyRequest(VALID_UPSTREAM_BODY));
    expect(vi.mocked(console.warn).mock.lastCall?.[0]).toBe('[secure-proxy] Upstream responded');
    expect(vi.mocked(console.warn).mock.lastCall?.[1]).not.toHaveProperty('traceId');
  });
});
