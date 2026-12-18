import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PREVIEW_UPSTREAM_TIMEOUT_MS,
  fetchPreviewPort,
  guardPreviewHttpResponse,
  type PreviewContainerPort,
} from './container-port-fetch.js';
import { UTS_SOCKET_RECHECK_INTERVAL_MS } from '../uts-socket-revocation.js';
import { utsSocketGate } from './websocket-bridge.js';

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

  it('rejects an already-expired request with 401 before dispatching upstream', async () => {
    const tcpFetch = vi.fn(async () => new Response('upstream'));
    const container = fakeContainer({ tcp: { fetch: tcpFetch } });
    const response = await fetchPreviewPort(
      container,
      5173,
      request(),
      () => false,
      Date.now() - 1
    );
    expect(response.status).toBe(401);
    expect(tcpFetch).not.toHaveBeenCalled();
  });

  it('clamps the time-to-headers wait to the credential deadline', async () => {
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

  it('terminates a long-lived response body when the credential expires', async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 1000;
    let cancelled = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
      cancel() {
        cancelled = true;
      },
    });
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(body, { status: 200 }) },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, expiresAtMs);
    expect(response.status).toBe(200);
    controller.enqueue(new Uint8Array([1]));
    const reader = response.body!.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    const pending = expect(reader.read()).rejects.toThrow('Preview session expired');
    await vi.advanceTimersByTimeAsync(1000);
    expect(cancelled).toBe(true);
    await pending;
  });

  it('errors a long-lived response body when the parent session is revoked', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
      cancel() {
        cancelled = true;
      },
    });
    const check = vi.fn(async () => 'revoked' as const);
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(body, { status: 200 }) },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, undefined, {
      record: {
        sub: 'user-1',
        sid: 'abcdefab-0000-4000-8000-000000000001',
        issuedAt: Math.floor(Date.now() / 1000),
      },
      check,
    });
    controller.enqueue(new Uint8Array([1]));
    const reader = response.body!.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    const pending = expect(reader.read()).rejects.toThrow('Session revoked');
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
    expect(cancelled).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
    await pending;
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('does not recheck the parent for a response that completes within the recheck interval', async () => {
    const check = vi.fn(async () => 'revoked' as const);
    const container = fakeContainer({
      tcp: { fetch: async () => new Response('complete', { status: 200 }) },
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
    await expect(response.text()).resolves.toBe('complete');
    expect(check).not.toHaveBeenCalled();
  });

  it.each([
    ['revoked', 401, 'Session revoked'],
    ['unavailable', 503, 'Session check unavailable'],
  ] as const)(
    'rejects and cancels the body when headers arrive after a %s parent check is due',
    async (outcome, status, message) => {
      vi.useFakeTimers();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
        cancel() {
          cancelled = true;
        },
      });
      let respond!: (response: Response) => void;
      const tcpFetch = vi.fn(
        () =>
          new Promise<Response>(resolve => {
            respond = resolve;
          })
      );
      const check = vi.fn(async () => outcome);
      const container = fakeContainer({ tcp: { fetch: tcpFetch } });
      const pending = fetchPreviewPort(container, 5173, request(), () => false, undefined, {
        record: {
          sub: 'user-1',
          sid: 'abcdefab-0000-4000-8000-000000000001',
          issuedAt: Math.floor(Date.now() / 1000),
        },
        check,
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      respond(new Response(body, { status: 200 }));
      const response = await pending;
      expect(response.status).toBe(status);
      await expect(response.text()).resolves.toBe(message);
      expect(check).toHaveBeenCalledTimes(1);
      expect(cancelled).toBe(true);
    }
  );

  it('rejects an invalid credential deadline before dispatch', async () => {
    const tcpFetch = vi.fn(async () => new Response('upstream'));
    const container = fakeContainer({ tcp: { fetch: tcpFetch } });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, Number.NaN);
    expect(response.status).toBe(401);
    expect(tcpFetch).not.toHaveBeenCalled();
  });

  it('re-arms an expiry timer beyond the 32-bit timeout limit', async () => {
    vi.useFakeTimers();
    const MAX_TIMER_MS = 2_147_483_647;
    const expiresAtMs = Date.now() + MAX_TIMER_MS + 1000;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(body, { status: 200 }) },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, expiresAtMs);
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(MAX_TIMER_MS - 1);
    expect(cancelled).toBe(false);
    const pending = expect(response.body!.getReader().read()).rejects.toThrow(
      'Preview session expired'
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(cancelled).toBe(true);
    await pending;
  });

  it('errors the stream when the parent recheck window was missed', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const check = vi.fn(async () => 'live' as const);
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(body, { status: 200 }) },
    });
    const response = await fetchPreviewPort(container, 5173, request(), () => false, undefined, {
      record: {
        sub: 'user-1',
        sid: 'abcdefab-0000-4000-8000-000000000001',
        issuedAt: Math.floor(now / 1000),
      },
      check,
    });
    const reader = response.body!.getReader();
    vi.setSystemTime(now + 21 * 60_000);
    await expect(reader.read()).rejects.toThrow('Session revalidation required');
    expect(cancelled).toBe(true);
    expect(check).not.toHaveBeenCalled();
  });

  it('clears timers and stops revocation checks after the client cancels the body', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
      cancel() {
        cancelled = true;
      },
    });
    const check = vi.fn(async () => 'revoked' as const);
    const container = fakeContainer({
      tcp: { fetch: async () => new Response(body, { status: 200 }) },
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
    controller.enqueue(new Uint8Array([1]));
    const reader = response.body!.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    await reader.cancel();
    expect(cancelled).toBe(true);
    await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS * 2);
    expect(check).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the idle recheck timer when the deadline passes as the guarded body starts', async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + 1000;
    let calls = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      return calls < 5 ? deadline - 1 : deadline;
    });
    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
      });
      const gate = utsSocketGate({
        record: {
          sub: 'user-1',
          sid: 'abcdefab-0000-4000-8000-000000000001',
          issuedAt: Math.floor(deadline / 1000),
        },
        check: vi.fn(async () => 'live' as const),
      });
      const response = await guardPreviewHttpResponse(
        new Response(body, { status: 200 }),
        deadline,
        gate
      );
      await expect(response.body!.getReader().read()).rejects.toThrow('Preview session expired');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      now.mockRestore();
    }
  });
});
