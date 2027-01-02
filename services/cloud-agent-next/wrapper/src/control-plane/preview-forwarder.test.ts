import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import net from 'node:net';
import {
  createPreviewForwarder,
  upstreamHeaders,
  type PreviewHttpRequest,
} from './preview-forwarder.js';
import { previewUpstreamHost, previewUpstreamOrigin } from '../../../src/shared/preview-headers.js';

const originalFetch = globalThis.fetch;
const PORT = 43123;

function asFetch(
  fn: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>
): typeof fetch {
  return Object.assign(fn, { preconnect: fetch.preconnect });
}

function refusal(code: string): Error {
  return Object.assign(new Error('connection refused'), { code });
}

function hostnameOf(input: Parameters<typeof fetch>[0]): string {
  const url = input instanceof Request ? input.url : input;
  return new URL(url).hostname.replace(/^\[(.*)\]$/, '$1');
}

function request(port = PORT): PreviewHttpRequest {
  return {
    port,
    method: 'GET',
    path: '/',
    headers: new Headers(),
    body: null,
    signal: new AbortController().signal,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('preview forwarder listener probe', () => {
  it.each(['deadline', 'request abort'] as const)(
    'closes a stalled loopback connect on the %s',
    async cause => {
      const stalled = new net.Socket();
      const connect = spyOn(net, 'connect').mockImplementation(() => stalled);
      const controller = new AbortController();
      try {
        const forwarder = createPreviewForwarder({
          refusedPorts: () => [],
          headTimeoutMs: cause === 'deadline' ? 20 : 60_000,
          socketTimeoutMs: 1_000,
        });
        const pending = forwarder.fetch({
          ...request(),
          method: 'POST',
          body: new ReadableStream<Uint8Array>(),
          signal: controller.signal,
        });
        if (cause === 'request abort') controller.abort();

        expect(await pending).toEqual({ ok: false, reason: 'timeout' });
        expect(stalled.destroyed).toBe(true);
      } finally {
        connect.mockRestore();
        stalled.destroy();
      }
    }
  );
});

describe('preview forwarder upstream headers', () => {
  it('sets the loopback host and rewrites an existing origin', () => {
    const headers = upstreamHeaders(
      new Headers({ host: 'preview.example', origin: 'https://preview.example' }),
      PORT
    );
    expect(headers.get('host')).toBe(previewUpstreamHost(PORT));
    expect(headers.get('origin')).toBe(previewUpstreamOrigin(PORT));
  });

  it('preserves an absent origin', () => {
    const headers = upstreamHeaders(new Headers({ host: 'preview.example' }), PORT);
    expect(headers.get('host')).toBe(previewUpstreamHost(PORT));
    expect(headers.get('origin')).toBeNull();
  });
});

it('treats a loopback connect that closes without an error as not listening', async () => {
  const connect = spyOn(net, 'connect').mockImplementation(() => {
    const socket = new net.Socket();
    queueMicrotask(() => socket.emit('close', false));
    return socket;
  });
  try {
    const forwarder = createPreviewForwarder({
      refusedPorts: () => [],
      headTimeoutMs: 60_000,
      socketTimeoutMs: 1_000,
    });
    expect(
      await forwarder.fetch({
        ...request(),
        method: 'POST',
        body: new ReadableStream<Uint8Array>(),
      })
    ).toEqual({ ok: false, reason: 'not_listening' });
  } finally {
    connect.mockRestore();
  }
});

describe('preview forwarder connection refusal detection', () => {
  it.each(['ConnectionRefused', 'FailedToOpenSocket', 'ECONNREFUSED'])(
    'falls back to ::1 when 127.0.0.1 refuses with %s',
    async code => {
      const attempted: string[] = [];
      globalThis.fetch = asFetch(input => {
        const hostname = hostnameOf(input);
        attempted.push(hostname);
        if (hostname === '127.0.0.1') return Promise.reject(refusal(code));
        return Promise.resolve(new Response('ipv6'));
      });
      const forwarder = createPreviewForwarder({
        refusedPorts: () => [],
        headTimeoutMs: 1_000,
        socketTimeoutMs: 1_000,
      });

      const result = await forwarder.fetch(request());

      if (!result.ok) throw new Error(`forward failed: ${result.reason}`);
      expect(await result.value.text()).toBe('ipv6');
      expect(attempted).toEqual(['127.0.0.1', '::1']);
    }
  );

  it('walks cause to find a wrapped connection refusal', async () => {
    const attempted: string[] = [];
    globalThis.fetch = asFetch(input => {
      const hostname = hostnameOf(input);
      attempted.push(hostname);
      if (hostname === '127.0.0.1') {
        return Promise.reject(new Error('fetch failed', { cause: refusal('ECONNREFUSED') }));
      }
      return Promise.resolve(new Response('ipv6'));
    });
    const forwarder = createPreviewForwarder({
      refusedPorts: () => [],
      headTimeoutMs: 1_000,
      socketTimeoutMs: 1_000,
    });

    const result = await forwarder.fetch(request());

    if (!result.ok) throw new Error(`forward failed: ${result.reason}`);
    expect(await result.value.text()).toBe('ipv6');
    expect(attempted).toEqual(['127.0.0.1', '::1']);
  });

  it('invalidates a cached host when a Bun-shaped refusal hits it', async () => {
    const attempted: string[] = [];
    let activeHost: '127.0.0.1' | '::1' = '::1';
    globalThis.fetch = asFetch(input => {
      const hostname = hostnameOf(input);
      attempted.push(hostname);
      if (hostname !== activeHost) {
        return Promise.reject(refusal('ConnectionRefused'));
      }
      return Promise.resolve(new Response(hostname));
    });
    const forwarder = createPreviewForwarder({
      refusedPorts: () => [],
      headTimeoutMs: 1_000,
      socketTimeoutMs: 1_000,
    });

    const cold = await forwarder.fetch(request());
    if (!cold.ok) throw new Error(`forward failed: ${cold.reason}`);
    expect(await cold.value.text()).toBe('::1');
    expect(attempted).toEqual(['127.0.0.1', '::1']);

    attempted.length = 0;
    activeHost = '127.0.0.1';
    const switched = await forwarder.fetch(request());
    if (!switched.ok) throw new Error(`forward failed: ${switched.reason}`);
    expect(await switched.value.text()).toBe('127.0.0.1');
    expect(attempted).toEqual(['::1', '127.0.0.1']);

    attempted.length = 0;
    const warm = await forwarder.fetch(request());
    if (!warm.ok) throw new Error(`forward failed: ${warm.reason}`);
    expect(await warm.value.text()).toBe('127.0.0.1');
    expect(attempted).toEqual(['127.0.0.1']);
  });
});
