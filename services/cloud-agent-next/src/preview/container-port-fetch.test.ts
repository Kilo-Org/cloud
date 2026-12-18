import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PREVIEW_UPSTREAM_TIMEOUT_MS,
  fetchPreviewPort,
  type PreviewContainerPort,
} from './container-port-fetch.js';
import { UTS_SOCKET_RECHECK_INTERVAL_MS } from '../uts-socket-revocation.js';

type FakeTcpPort = { fetch: (url: string, request: Request) => Promise<Response> };

function fakeContainer(input: { running?: boolean; tcp?: FakeTcpPort }): PreviewContainerPort & {
  getTcpPort: ReturnType<typeof vi.fn>;
} {
  const getTcpPort = vi.fn(() => input.tcp ?? { fetch: async () => new Response('upstream') });
  return {
    running: input.running ?? true,
    getTcpPort,
  };
}

const request = (headers: Record<string, string> = {}): Request =>
  new Request('http://localhost:5173/page?q=1', { headers });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('fetchPreviewPort refusals', () => {
  it('refuses a not-running container with a fixed 503 before getTcpPort', async () => {
    const container = fakeContainer({ running: false });
    const response = await fetchPreviewPort(container, 5173, request(), () => false);
    expect(response.status).toBe(503);
    await expect(response.text()).resolves.toBe('The sandbox is not running');
    expect(container.getTcpPort).not.toHaveBeenCalled();
  });

  it('refuses a reserved port with a fixed 403 before getTcpPort', async () => {
    const container = fakeContainer({});
    const response = await fetchPreviewPort(container, 5173, request(), port => port === 5173);
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('That port is reserved');
    expect(container.getTcpPort).not.toHaveBeenCalled();
  });

  it('refuses an out-of-range port with a fixed 403 before getTcpPort', async () => {
    const container = fakeContainer({});
    const response = await fetchPreviewPort(container, 80, request(), () => false);
    expect(response.status).toBe(403);
    expect(container.getTcpPort).not.toHaveBeenCalled();
  });
});

describe('fetchPreviewPort upstream', () => {
  it('builds the loopback URL, strips the marker and forwards the response body', async () => {
    const tcpFetch = vi.fn(async (_url: string, _request: Request) => {
      return new Response('hello world', { status: 201, headers: { 'X-App': '1' } });
    });
    const container = fakeContainer({ tcp: { fetch: tcpFetch } });
    const response = await fetchPreviewPort(
      container,
      5173,
      request({
        'x-kilo-preview-port': '5173',
        'x-kilo-preview-allocation': 'ref',
        'x-kilo-preview-parent-sub': 'fixture-user',
        'x-kilo-preview-parent-sid': '22222222-2222-4222-8222-222222222222',
        'x-kilo-preview-parent-issued-at': '1700000000',
      }),
      () => false
    );
    expect(response.status).toBe(201);
    await expect(response.text()).resolves.toBe('hello world');
    const [url, forwarded] = tcpFetch.mock.calls[0] ?? [];
    expect(url).toBe('http://localhost:5173/page?q=1');
    expect(forwarded?.headers.get('x-kilo-preview-port')).toBeNull();
    expect(forwarded?.headers.get('x-kilo-preview-allocation')).toBeNull();
    expect(forwarded?.headers.get('x-kilo-preview-parent-sub')).toBeNull();
    expect(forwarded?.headers.get('x-kilo-preview-parent-sid')).toBeNull();
    expect(forwarded?.headers.get('x-kilo-preview-parent-issued-at')).toBeNull();
    expect(forwarded?.headers.get('Host')).toBe('localhost:5173');
  });

  it('maps a refused connection to a fixed 502', async () => {
    const container = fakeContainer({
      tcp: {
        fetch: async () => {
          throw new Error('connect ECONNREFUSED 127.0.0.1:5173');
        },
      },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false);
    expect(response.status).toBe(502);
    await expect(response.text()).resolves.toBe('Nothing is listening on that port');
  });

  it('closes the upstream socket when the credential expires during the upgrade', async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 100;
    const fakeSocket = () => Object.assign(new EventTarget(), { accept: vi.fn(), close: vi.fn() });
    const upstream = fakeSocket();
    vi.stubGlobal(
      'WebSocketPair',
      class {
        readonly 0 = fakeSocket();
        readonly 1 = fakeSocket();
      }
    );
    const container = fakeContainer({
      tcp: {
        fetch: async () => {
          vi.setSystemTime(expiresAtMs);
          return Object.assign(new Response(), { webSocket: upstream });
        },
      },
    });
    const response = await fetchPreviewPort(
      container,
      5173,
      request({ Upgrade: 'websocket' }),
      () => false,
      expiresAtMs
    );

    expect(response.status).toBe(401);
    expect(response.webSocket).toBeUndefined();
    expect(upstream.close).toHaveBeenCalledWith(1008, 'Preview session expired');
  });

  it('terminates an HTTP preview stream when the credential expires', async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 1000;
    const encoder = new TextEncoder();
    let cancelled = false;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('first'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(upstream, { status: 200 }) },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, expiresAtMs);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('first');
    const next = reader.read();
    const rejected = expect(next).rejects.toThrow('Preview session expired');
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled).toBe(true);
  });

  it('cancels an HTTP upstream response that arrives after expiry', async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 1000;
    let cancelled = false;
    const container = fakeContainer({
      tcp: {
        fetch: async () => {
          vi.setSystemTime(expiresAtMs);
          const upstream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('late'));
            },
            cancel() {
              cancelled = true;
            },
          });
          return new Response(upstream, { status: 200 });
        },
      },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, expiresAtMs);
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Preview session expired');
    expect(cancelled).toBe(true);
  });

  it('terminates an HTTP preview stream when parent authorization is revoked', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    let cancelled = false;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('first'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const check = vi.fn(async () => 'revoked' as const);
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(upstream, { status: 200 }) },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, undefined, {
      record: {
        sub: 'user-1',
        sid: 'abcdefab-0000-4000-8000-000000000001',
        issuedAt: Math.floor(Date.now() / 1000),
      },
      check,
    });
    const reader = response.body!.getReader();
    await reader.read();
    const next = reader.read();
    const rejected = expect(next).rejects.toThrow('Session revoked');
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
    await rejected;
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });

  it('revalidates the parent before the first chunk when headers arrive after the interval', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const check = vi.fn(async () => 'revoked' as const);
    const container = fakeContainer({
      tcp: {
        fetch: async () => {
          vi.setSystemTime(start + UTS_SOCKET_RECHECK_INTERVAL_MS);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('first'));
              },
            }),
            { status: 200 }
          );
        },
      },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, undefined, {
      record: {
        sub: 'user-1',
        sid: 'abcdefab-0000-4000-8000-000000000001',
        issuedAt: Math.floor(start / 1000),
      },
      check,
      checkedAtMs: start,
    });
    expect(response.status).toBe(200);
    await expect(response.body!.getReader().read()).rejects.toThrow('Session revoked');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('clears stream timers and skips revalidation once a short response ends', async () => {
    vi.useFakeTimers();
    const check = vi.fn(async () => 'live' as const);
    const container = fakeContainer({
      tcp: { fetch: async () => new Response('short', { status: 200 }) },
    });
    const response = await fetchPreviewPort(
      container,
      5173,
      request(),
      () => false,
      Date.now() + 60_000,
      {
        record: {
          sub: 'user-1',
          sid: 'abcdefab-0000-4000-8000-000000000001',
          issuedAt: Math.floor(Date.now() / 1000),
        },
        check,
      }
    );
    await expect(response.text()).resolves.toBe('short');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
    expect(check).not.toHaveBeenCalled();
  });

  it('maps a time-to-headers abort to a fixed 504', async () => {
    vi.useFakeTimers();
    const container = fakeContainer({
      tcp: {
        fetch: (_url, forwarded) =>
          new Promise<Response>((_resolve, reject) => {
            forwarded.signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            );
          }),
      },
    });
    const pending = fetchPreviewPort(container, 5173, request(), () => false);
    await vi.advanceTimersByTimeAsync(PREVIEW_UPSTREAM_TIMEOUT_MS);
    const response = await pending;
    expect(response.status).toBe(504);
    await expect(response.text()).resolves.toBe('The server on that port did not respond in time');
  });
});
