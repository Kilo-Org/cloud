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

  it('returns 401 before getTcpPort when the session has already expired', async () => {
    const container = fakeContainer({});
    const response = await fetchPreviewPort(
      container,
      5173,
      request(),
      () => false,
      Date.now() - 1
    );
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Preview session expired');
    expect(container.getTcpPort).not.toHaveBeenCalled();
  });

  it('cancels the body and returns 401 when the session expires during the fetch', async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 100;
    const cancel = vi.fn();
    const container = fakeContainer({
      tcp: {
        fetch: async () => {
          vi.setSystemTime(expiresAtMs);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('stale'));
              },
              cancel,
            })
          );
        },
      },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, expiresAtMs);
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Preview session expired');
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('bounds the upstream abort at the session deadline and returns 401', async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 100;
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
    const pending = fetchPreviewPort(container, 5173, request(), () => false, expiresAtMs);
    await vi.advanceTimersByTimeAsync(100);
    const response = await pending;
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Preview session expired');
  });

  it('errors an active streaming response when the session expires', async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 1_000;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'));
      },
      cancel,
    });
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(body, { status: 200 }) },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, expiresAtMs);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');

    const next = reader.read();
    const rejection = expect(next).rejects.toThrow('Preview session expired');
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('errors an active streaming response when the parent session is revoked', async () => {
    vi.useFakeTimers();
    const record = {
      sub: 'user-1',
      sid: '22222222-2222-4222-8222-222222222222',
      issuedAt: Math.floor(Date.now() / 1000) - 60,
    };
    const check = vi.fn(async () => 'revoked' as const);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'));
      },
    });
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(body, { status: 200 }) },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, undefined, {
      record,
      check,
    });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
    expect(check).not.toHaveBeenCalled();

    const next = reader.read();
    const rejection = expect(next).rejects.toThrow('Session revoked');
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
    await rejection;
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('leaves short-lived responses ungated without revocation lookups', async () => {
    const record = {
      sub: 'user-1',
      sid: '22222222-2222-4222-8222-222222222222',
      issuedAt: Math.floor(Date.now() / 1000) - 60,
    };
    const check = vi.fn(async () => 'revoked' as const);
    const container = fakeContainer({
      tcp: {
        fetch: async () => new Response('ok', { status: 200, headers: { 'X-App': '1' } }),
      },
    });
    const response = await fetchPreviewPort(
      container,
      5173,
      request(),
      () => false,
      Date.now() + 60_000,
      { record, check }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('X-App')).toBe('1');
    await expect(response.text()).resolves.toBe('ok');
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
