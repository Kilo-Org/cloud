import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  createPreviewForwarder,
  type PreviewForwarder,
  type PreviewHttpRequest,
} from './preview-forwarder.js';

const RESERVED_PORT = 23456;
const BIG_BYTES = 64 * 1024 * 1024;

type Seen = { headers: Record<string, string>; bodyBytes: number; url: string };

let forwarder: PreviewForwarder;
let ipv4: Bun.Server<undefined>;
let ipv6: Bun.Server<undefined>;
let kiloLike: Bun.Server<undefined>;
let silent: Bun.Server<undefined>;
let lastSeen: Seen | undefined;
let releaseSecondChunk: (() => void) | undefined;
const releaseSilent = Promise.withResolvers<void>();
const realBunConnect = Bun.connect;
let bunConnectCalls = 0;

function portOf(server: Bun.Server<unknown>): number {
  if (server.port === undefined) throw new Error('server has no TCP port');
  return server.port;
}

function closedLoopbackPort(): number {
  const socket = { data() {} };
  // The same port can belong to different listeners on IPv4 and IPv6.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const ipv4 = Bun.listen({ hostname: '127.0.0.1', port: 0, socket });
    try {
      const ipv6 = Bun.listen({ hostname: '::1', port: ipv4.port, socket });
      ipv6.stop(true);
      return ipv4.port;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error;
    } finally {
      ipv4.stop(true);
    }
  }
  throw new Error('Could not reserve the same port on both loopback addresses');
}

async function appFetch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const body = request.body === null ? new ArrayBuffer(0) : await request.arrayBuffer();
  lastSeen = {
    headers: Object.fromEntries(request.headers),
    bodyBytes: body.byteLength,
    url: `${url.pathname}${url.search}`,
  };
  if (url.pathname === '/big') return new Response(new Uint8Array(BIG_BYTES));
  if (url.pathname === '/echo') return new Response(body);
  if (url.pathname === '/redirect') {
    return new Response(null, { status: 302, headers: { location: '/next' } });
  }
  if (url.pathname === '/empty') return new Response(null, { status: 204 });
  if (url.pathname === '/events') {
    const encoder = new TextEncoder();
    const second = new Promise<void>(resolve => {
      releaseSecondChunk = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode('data: one\n\n'));
        await second;
        controller.enqueue(encoder.encode('data: two\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }
  const headers = new Headers({ 'x-kilo-preview-port': '1', 'content-type': 'text/plain' });
  headers.append('set-cookie', 'a=1; Path=/');
  headers.append('set-cookie', 'b=2; Path=/');
  return new Response(`hello from ${url.pathname}`, { headers });
}

const echoSocket = {
  open(ws: Bun.ServerWebSocket<undefined>) {
    // Sent at once: it must reach the caller after `openSocket` resolves.
    ws.send('welcome');
  },
  message(ws: Bun.ServerWebSocket<undefined>, message: string | Buffer) {
    if (message === 'close-4000') {
      ws.close(4000, 'app closed');
      return;
    }
    ws.send(typeof message === 'string' ? `echo:${message}` : message);
  },
};

function websocketFetch(request: Request, server: Bun.Server<undefined>): Response | undefined {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return undefined;
  const offered = (request.headers.get('sec-websocket-protocol') ?? '').split(',');
  const chosen = offered.map(item => item.trim()).find(item => item === 'vite-hmr');
  lastSeen = { headers: Object.fromEntries(request.headers), bodyBytes: 0, url: request.url };
  const upgraded = server.upgrade(request, {
    data: undefined,
    ...(chosen ? { headers: { 'sec-websocket-protocol': chosen } } : {}),
  });
  return upgraded ? undefined : new Response('upgrade failed', { status: 400 });
}

function get(port: number, path = '/', headers: Record<string, string> = {}): PreviewHttpRequest {
  return {
    port,
    method: 'GET',
    path,
    headers: new Headers(headers),
    body: null,
    signal: new AbortController().signal,
  };
}

async function response(request: PreviewHttpRequest): Promise<Response> {
  const result = await forwarder.fetch(request);
  if (!result.ok) throw new Error(`forward failed: ${result.reason}`);
  return result.value;
}

beforeAll(() => {
  (Bun as unknown as { connect: (...args: unknown[]) => unknown }).connect = (
    ...args: unknown[]
  ) => {
    bunConnectCalls += 1;
    return (realBunConnect as unknown as (...args: unknown[]) => unknown)(...args);
  };
  ipv4 = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    fetch: (request, server) => websocketFetch(request, server) ?? appFetch(request),
    websocket: echoSocket,
  });
  ipv6 = Bun.serve({
    hostname: '::1',
    port: 0,
    fetch: (request, server) => websocketFetch(request, server) ?? appFetch(request),
    websocket: echoSocket,
  });
  kiloLike = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('kilo') });
  silent = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    fetch: async () => {
      await releaseSilent.promise;
      return new Response('late');
    },
  });
  forwarder = createPreviewForwarder({
    refusedPorts: () => [RESERVED_PORT, portOf(kiloLike)],
    headTimeoutMs: 300,
    socketTimeoutMs: 300,
  });
});

afterAll(() => {
  (Bun as unknown as { connect: typeof realBunConnect }).connect = realBunConnect;
  releaseSilent.resolve();
  // Bun's `stop(true)` promise does not settle once a server has served a WebSocket.
  for (const server of [ipv4, ipv6, kiloLike, silent]) void server.stop(true);
});

describe('preview forwarder refusals', () => {
  it.each([
    ['a reserved port', () => RESERVED_PORT],
    ['a Kilo port', () => portOf(kiloLike)],
    ['a port below the preview range', () => 80],
    ['a port above the preview range', () => 70_000],
  ])('refuses %s', async (_name, port) => {
    expect(await forwarder.fetch(get(port()))).toEqual({ ok: false, reason: 'reserved' });
    const socket = await forwarder.openSocket({
      port: port(),
      path: '/',
      headers: new Headers(),
      protocols: [],
    });
    expect(socket).toEqual({ ok: false, reason: 'reserved' });
  });

  it('refuses a path that does not start with a slash', async () => {
    const result = await forwarder.fetch(get(portOf(ipv4), 'evil.example/x'));
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('keeps a path that looks like a host on loopback', async () => {
    const forwarded = await response(get(portOf(ipv4), '//evil.example/x?q=1'));
    // The loopback server got it; Bun's server folds the double slash.
    expect(forwarded.status).toBe(200);
    expect(lastSeen?.url).toMatch(/^\/+evil\.example\/x\?q=1$/);
  });

  it('reports a port with nothing listening', async () => {
    expect(await forwarder.fetch(get(closedLoopbackPort()))).toEqual({
      ok: false,
      reason: 'not_listening',
    });
  });

  it('reports an upstream that sends no headers in time', async () => {
    expect(await forwarder.fetch(get(portOf(silent)))).toEqual({ ok: false, reason: 'timeout' });
  });

  it('makes no throwaway loopback probes on steady-state HTTP and WebSocket traffic', async () => {
    const probeForwarder = createPreviewForwarder({
      refusedPorts: () => [RESERVED_PORT],
      headTimeoutMs: 300,
      socketTimeoutMs: 300,
    });
    bunConnectCalls = 0;
    for (const request of [get(portOf(ipv4), '/v4'), get(portOf(ipv6), '/v6')]) {
      const result = await probeForwarder.fetch(request);
      if (!result.ok) throw new Error(`forward failed: ${result.reason}`);
      await result.value.text();
    }
    for (const port of [portOf(ipv4), portOf(ipv6)]) {
      const result = await probeForwarder.openSocket({
        port,
        path: '/hmr',
        headers: new Headers(),
        protocols: [],
      });
      if (!result.ok) throw new Error(`open failed: ${result.reason}`);
      await nextMessage(result.value);
      result.value.close();
    }
    expect(bunConnectCalls).toBe(0);
  });

  it('streams cold and warm IPv6 POST bodies without probing warm requests', async () => {
    const streamingForwarder = createPreviewForwarder({
      refusedPorts: () => [RESERVED_PORT],
      headTimeoutMs: 2_000,
      socketTimeoutMs: 300,
    });
    const port = portOf(ipv6);
    bunConnectCalls = 0;
    const cold = await streamingForwarder.fetch(post(port, '/echo', 'cold-ipv6-body'));
    if (!cold.ok) throw new Error(`forward failed: ${cold.reason}`);
    expect(await cold.value.text()).toBe('cold-ipv6-body');
    expect(bunConnectCalls).toBeGreaterThan(0);

    bunConnectCalls = 0;
    const warm = await streamingForwarder.fetch(post(port, '/echo', 'warm-ipv6-body'));
    if (!warm.ok) throw new Error(`forward failed: ${warm.reason}`);
    expect(await warm.value.text()).toBe('warm-ipv6-body');
    expect(bunConnectCalls).toBe(0);
  });

  it('expires cached loopback hosts after the configured TTL', async () => {
    let clock = 1_000;
    const ttlForwarder = createPreviewForwarder({
      refusedPorts: () => [RESERVED_PORT],
      headTimeoutMs: 2_000,
      socketTimeoutMs: 300,
      loopbackCacheTtlMs: 1_000,
      now: () => clock,
    });
    const port = portOf(ipv6);
    bunConnectCalls = 0;
    const cold = await ttlForwarder.fetch(post(port, '/echo', 'one'));
    if (!cold.ok) throw new Error(`forward failed: ${cold.reason}`);
    await cold.value.text();
    expect(bunConnectCalls).toBeGreaterThan(0);

    bunConnectCalls = 0;
    const warm = await ttlForwarder.fetch(post(port, '/echo', 'two'));
    if (!warm.ok) throw new Error(`forward failed: ${warm.reason}`);
    await warm.value.text();
    expect(bunConnectCalls).toBe(0);

    clock += 1_000;
    bunConnectCalls = 0;
    const expired = await ttlForwarder.fetch(post(port, '/echo', 'three'));
    if (!expired.ok) throw new Error(`forward failed: ${expired.reason}`);
    await expired.value.text();
    expect(bunConnectCalls).toBeGreaterThan(0);

    bunConnectCalls = 0;
    const recached = await ttlForwarder.fetch(post(port, '/echo', 'four'));
    if (!recached.ok) throw new Error(`forward failed: ${recached.reason}`);
    await recached.value.text();
    expect(bunConnectCalls).toBe(0);
  }, 10_000);

  it('bounds the loopback host cache and evicts the least recently used port', async () => {
    const servers = [0, 1, 2].map(() =>
      Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: appFetch })
    );
    try {
      const cacheForwarder = createPreviewForwarder({
        refusedPorts: () => [RESERVED_PORT],
        headTimeoutMs: 2_000,
        socketTimeoutMs: 300,
        loopbackCacheTtlMs: 60_000,
        loopbackCacheMaxEntries: 2,
        now: () => 1_000,
      });
      const [a, b, c] = servers.map(portOf);
      const send = async (port: number, body: string): Promise<void> => {
        const result = await cacheForwarder.fetch(post(port, '/echo', body));
        if (!result.ok) throw new Error(`forward failed: ${result.reason}`);
        expect(await result.value.text()).toBe(body);
      };
      await send(a, 'a1');
      await send(b, 'b1');
      bunConnectCalls = 0;
      await send(a, 'a2');
      expect(bunConnectCalls).toBe(0);
      await send(c, 'c1');
      bunConnectCalls = 0;
      await send(a, 'a3');
      expect(bunConnectCalls).toBe(0);
      bunConnectCalls = 0;
      await send(b, 'b2');
      expect(bunConnectCalls).toBeGreaterThan(0);
    } finally {
      await Promise.all(servers.map(server => server.stop(true)));
    }
  });

  it('recovers a cached loopback host when the listener switches family in either direction', async () => {
    const directions = [
      { from: '127.0.0.1', to: '::1' },
      { from: '::1', to: '127.0.0.1' },
    ] as const;
    for (const { from, to } of directions) {
      const switchForwarder = createPreviewForwarder({
        refusedPorts: () => [RESERVED_PORT],
        headTimeoutMs: 2_000,
        socketTimeoutMs: 300,
      });
      const first = Bun.serve({ hostname: from, port: 0, fetch: appFetch });
      const port = portOf(first);
      let second: Bun.Server<undefined> | undefined;
      try {
        const initial = await switchForwarder.fetch(get(port, '/first'));
        if (!initial.ok) throw new Error(`forward failed: ${initial.reason}`);
        expect(await initial.value.text()).toBe('hello from /first');

        bunConnectCalls = 0;
        const warm = await switchForwarder.fetch(post(port, '/echo', `warm-${from}`));
        if (!warm.ok) throw new Error(`forward failed: ${warm.reason}`);
        expect(await warm.value.text()).toBe(`warm-${from}`);
        expect(bunConnectCalls).toBe(0);

        await first.stop(true);
        second = Bun.serve({ hostname: to, port, fetch: appFetch });

        bunConnectCalls = 0;
        const switched = await switchForwarder.fetch(get(port, '/second'));
        if (!switched.ok) throw new Error(`forward failed: ${switched.reason}`);
        expect(await switched.value.text()).toBe('hello from /second');
        expect(bunConnectCalls).toBe(0);

        bunConnectCalls = 0;
        const recached = await switchForwarder.fetch(post(port, '/echo', `recached-${to}`));
        if (!recached.ok) throw new Error(`forward failed: ${recached.reason}`);
        expect(await recached.value.text()).toBe(`recached-${to}`);
        expect(bunConnectCalls).toBe(0);
      } finally {
        void first.stop(true);
        await second?.stop(true);
      }
    }
  });

  it('recovers a cached loopback host for WebSockets after a family switch in either direction', async () => {
    const directions = [
      { from: '127.0.0.1', to: '::1' },
      { from: '::1', to: '127.0.0.1' },
    ] as const;
    const start = (hostname: '127.0.0.1' | '::1', port = 0): Bun.Server<undefined> =>
      Bun.serve({
        hostname,
        port,
        fetch: (request, server) => websocketFetch(request, server) ?? appFetch(request),
        websocket: echoSocket,
      });
    const startWhenFree = async (
      hostname: '127.0.0.1' | '::1',
      port: number
    ): Promise<Bun.Server<undefined>> => {
      let lastError: unknown;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          return start(hostname, port);
        } catch (error) {
          lastError = error;
          await Bun.sleep(5);
        }
      }
      throw lastError;
    };
    const openAndClose = async (f: PreviewForwarder, port: number): Promise<void> => {
      const result = await f.openSocket({
        port,
        path: '/hmr',
        headers: new Headers(),
        protocols: [],
      });
      if (!result.ok) throw new Error(`open failed: ${result.reason}`);
      expect(await nextMessage(result.value)).toBe('welcome');
      const closed = new Promise<void>(resolve => {
        result.value.addEventListener('close', () => resolve(), { once: true });
      });
      result.value.close();
      await closed;
    };
    for (const { from, to } of directions) {
      const switchForwarder = createPreviewForwarder({
        refusedPorts: () => [RESERVED_PORT],
        headTimeoutMs: 2_000,
        socketTimeoutMs: 300,
      });
      const first = start(from);
      const port = portOf(first);
      let second: Bun.Server<undefined> | undefined;
      try {
        await openAndClose(switchForwarder, port);
        void first.stop(true);
        second = await startWhenFree(to, port);
        await openAndClose(switchForwarder, port);
        await openAndClose(switchForwarder, port);
      } finally {
        void first.stop(true);
        void second?.stop(true);
      }
    }
  }, 10_000);
});

describe('preview forwarder HTTP', () => {
  it('forwards to a 127.0.0.1 server with normalized headers', async () => {
    const port = portOf(ipv4);
    const forwarded = await response(
      get(port, '/page?q=1', {
        origin: 'https://preview.example',
        'x-forwarded-for': '198.51.100.1',
        'x-real-ip': '198.51.100.1',
        'x-kilo-preview-allocation': 'spoofed',
        forwarded: 'for=198.51.100.1',
        'accept-encoding': 'br, gzip',
        cookie: 'app=1',
      })
    );
    expect(forwarded.status).toBe(200);
    expect(await forwarded.text()).toBe('hello from /page');
    const seen = lastSeen?.headers ?? {};
    expect(lastSeen?.url).toBe('/page?q=1');
    expect(seen.host).toBe(`localhost:${port}`);
    expect(seen.origin).toBe(`http://localhost:${port}`);
    expect(seen['accept-encoding']).toBe('identity');
    expect(seen.cookie).toBe('app=1');
    for (const name of Object.keys(seen)) {
      expect(name.startsWith('x-kilo-preview-')).toBe(false);
      expect(name.startsWith('x-forwarded-')).toBe(false);
    }
    expect(seen['x-real-ip']).toBeUndefined();
    expect(seen.forwarded).toBeUndefined();
  });

  it('strips app-sent markers and keeps every cookie', async () => {
    const forwarded = await response(get(portOf(ipv4)));
    expect(forwarded.headers.get('x-kilo-preview-port')).toBeNull();
    expect(forwarded.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
  });

  it('forwards to a server bound to ::1 only', async () => {
    const forwarded = await response(get(portOf(ipv6), '/v6'));
    expect(await forwarded.text()).toBe('hello from /v6');
  });

  it('passes a redirect back without following it', async () => {
    const forwarded = await response(get(portOf(ipv4), '/redirect'));
    expect(forwarded.status).toBe(302);
    expect(forwarded.headers.get('location')).toBe('/next');
  });

  it('gives no body for a status without one', async () => {
    const forwarded = await response(get(portOf(ipv4), '/empty'));
    expect(forwarded.status).toBe(204);
    expect(forwarded.body).toBeNull();
  });

  it('streams an event stream chunk by chunk', async () => {
    const forwarded = await response(get(portOf(ipv4), '/events'));
    const reader = (forwarded.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe('data: one\n\n');
    releaseSecondChunk?.();
    let rest = '';
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      rest += decoder.decode(next.value);
    }
    expect(rest).toBe('data: two\n\n');
  });

  it('carries a 64 MiB upload and a 64 MiB download', async () => {
    // The head deadline covers the upload, so the short shared deadline fails on a loaded runner.
    const bulkForwarder = createPreviewForwarder({
      refusedPorts: () => [RESERVED_PORT],
      headTimeoutMs: 20_000,
      socketTimeoutMs: 300,
    });
    const bulkResponse = async (request: PreviewHttpRequest): Promise<Response> => {
      const result = await bulkForwarder.fetch(request);
      if (!result.ok) throw new Error(`forward failed: ${result.reason}`);
      return result.value;
    };
    const upload = await bulkResponse({
      ...get(portOf(ipv4), '/upload'),
      method: 'POST',
      body: new Response(new Uint8Array(BIG_BYTES)).body,
    });
    expect(upload.status).toBe(200);
    await upload.arrayBuffer();
    expect(lastSeen?.bodyBytes).toBe(BIG_BYTES);

    const download = await bulkResponse(get(portOf(ipv4), '/big'));
    expect((await download.arrayBuffer()).byteLength).toBe(BIG_BYTES);
  }, 30_000);
});

function post(
  port: number,
  path: string,
  body: string,
  signal = new AbortController().signal
): PreviewHttpRequest {
  return {
    port,
    method: 'POST',
    path,
    headers: new Headers({ 'content-type': 'text/plain' }),
    body: new Response(body).body,
    signal,
  };
}

function nextMessage(socket: WebSocket): Promise<unknown> {
  return new Promise(resolve => {
    socket.addEventListener('message', event => resolve(event.data), { once: true });
  });
}

describe('preview forwarder WebSocket', () => {
  it('opens with the subprotocol the app chose and carries close codes', async () => {
    const result = await forwarder.openSocket({
      port: portOf(ipv4),
      path: '/hmr',
      headers: new Headers({ 'x-kilo-preview-port': '1', origin: 'https://preview.example' }),
      protocols: ['other', 'vite-hmr'],
    });
    if (!result.ok) throw new Error(`open failed: ${result.reason}`);
    const socket = result.value;
    expect(await nextMessage(socket)).toBe('welcome');
    expect(socket.protocol).toBe('vite-hmr');
    expect(lastSeen?.headers['x-kilo-preview-port']).toBeUndefined();
    expect(lastSeen?.headers.origin).toBe(`http://localhost:${portOf(ipv4)}`);

    const text = nextMessage(socket);
    socket.send('ping');
    expect(await text).toBe('echo:ping');

    const binary = nextMessage(socket);
    socket.send(new Uint8Array([1, 2, 3]));
    expect([...new Uint8Array((await binary) as ArrayBuffer)]).toEqual([1, 2, 3]);

    const closed = new Promise<CloseEvent>(resolve => {
      socket.addEventListener('close', event => resolve(event), { once: true });
    });
    socket.send('close-4000');
    const event = await closed;
    expect(event.code).toBe(4000);
    expect(event.reason).toBe('app closed');
  });

  it('opens on a server bound to ::1 only', async () => {
    const result = await forwarder.openSocket({
      port: portOf(ipv6),
      path: '/hmr',
      headers: new Headers(),
      protocols: [],
    });
    if (!result.ok) throw new Error(`open failed: ${result.reason}`);
    expect(await nextMessage(result.value)).toBe('welcome');
    result.value.close();
  });

  it('reports a port with nothing listening', async () => {
    const result = await forwarder.openSocket({
      port: closedLoopbackPort(),
      path: '/',
      headers: new Headers(),
      protocols: [],
    });
    expect(result).toEqual({ ok: false, reason: 'not_listening' });
  });
});
