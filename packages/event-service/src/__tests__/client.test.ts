import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventServiceClient, HandshakeTimeoutError } from '../client';
import { WEBSOCKET_PROTOCOL } from '../schemas';

class MockWebSocket {
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readonly url: string;
  readonly protocols: string | string[] | undefined;
  readyState = 1; // OPEN
  sent: string[] = [];
  closeCode: number | undefined;
  closeReason: string | undefined;

  private listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  addEventListener(type: string, listener: (...args: unknown[]) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3; // CLOSED
  }

  triggerOpen(): void {
    for (const fn of this.listeners.get('open') ?? []) fn(new Event('open'));
  }

  triggerMessage(data: unknown): void {
    const event = { data: JSON.stringify(data) } as MessageEvent;
    for (const fn of this.listeners.get('message') ?? []) fn(event);
  }

  triggerClose(): void {
    this.readyState = 3;
    for (const fn of this.listeners.get('close') ?? []) fn(new CloseEvent('close'));
  }

  triggerError(): void {
    for (const fn of this.listeners.get('error') ?? []) fn(new Event('error'));
  }
}

let lastMockWs: MockWebSocket;
let allMockWs: MockWebSocket[];
let ticketCounter: number;
let trackedClients: EventServiceClient[] = [];

beforeEach(() => {
  allMockWs = [];
  trackedClients = [];
  ticketCounter = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      ticketCounter += 1;
      return new Response(JSON.stringify({ ticket: `ticket-${ticketCounter}` }), {
        headers: { 'content-type': 'application/json' },
      });
    })
  );
  const WebSocketMock = function (url: string, protocols?: string | string[]) {
    lastMockWs = new MockWebSocket(url, protocols);
    allMockWs.push(lastMockWs);
    // Auto-trigger open asynchronously so connect() can attach handlers first
    void Promise.resolve().then(() => lastMockWs.triggerOpen());
    return lastMockWs;
  };
  WebSocketMock.OPEN = 1;
  WebSocketMock.CLOSING = 2;
  WebSocketMock.CLOSED = 3;
  vi.stubGlobal('WebSocket', WebSocketMock);
});

afterEach(() => {
  for (const client of trackedClients) {
    client.disconnect();
  }
  vi.unstubAllGlobals();
  if (allMockWs.length > 0) {
    expect(trackedClients.length).toBeGreaterThan(0);
  }
  expect(trackedClients.filter(client => client.isConnected())).toHaveLength(0);
});

function createClient(config: ConstructorParameters<typeof EventServiceClient>[0]) {
  const client = new EventServiceClient(config);
  trackedClients.push(client);
  return client;
}

function makeClient(url = 'ws://localhost:8080') {
  return createClient({
    url,
    getToken: () => Promise.resolve('header.payload.sig'),
  });
}

function expectNonSecretProtocol(protocols: string | string[] | undefined): void {
  expect(WEBSOCKET_PROTOCOL).toBe('kilo.events.v1');
  expect(protocols).toEqual(['kilo.events.v1']);
  expect(JSON.stringify(protocols)).not.toContain('header.payload.sig');
  expect(JSON.stringify(protocols)).not.toContain('kilo.jwt.');
  expect(JSON.stringify(protocols)).not.toMatch(
    /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/
  );
}

describe('EventServiceClient', () => {
  it('mints a connection ticket and uses a non-secret subprotocol for /connect', async () => {
    const client = makeClient();
    client.subscribe(['room:123', 'user:456']);
    await client.connect();

    expect(fetch).toHaveBeenCalledWith('http://localhost:8080/connect-ticket', {
      method: 'POST',
      headers: { authorization: 'Bearer header.payload.sig' },
      redirect: 'error',
      signal: expect.any(AbortSignal) as unknown,
    });
    expect(lastMockWs.url).toBe('ws://localhost:8080/connect?ticket=ticket-1');
    expectNonSecretProtocol(lastMockWs.protocols);
    expect(client.isConnected()).toBe(true);

    const messages = lastMockWs.sent.map(s => JSON.parse(s) as unknown);
    expect(messages).toContainEqual({
      type: 'context.subscribe',
      contexts: ['room:123', 'user:456'],
    });
  });

  it('dispatches events to registered handlers', async () => {
    const client = makeClient();
    await client.connect();

    const received: Array<{ context: string; payload: unknown }> = [];
    client.on('message.created', (context, payload) => {
      received.push({ context, payload });
    });

    lastMockWs.triggerMessage({
      type: 'event',
      context: 'room:123',
      event: 'message.created',
      payload: { text: 'hello' },
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ context: 'room:123', payload: { text: 'hello' } });
  });

  it('unsubscribe (off) removes handler — event no longer received', async () => {
    const client = makeClient();
    await client.connect();

    const received: Array<{ context: string; payload: unknown }> = [];
    const off = client.on('message.created', (context, payload) => {
      received.push({ context, payload });
    });

    // Trigger once — should receive
    lastMockWs.triggerMessage({
      type: 'event',
      context: 'room:123',
      event: 'message.created',
      payload: { text: 'first' },
    });

    // Remove handler
    off();

    // Trigger again — should NOT receive
    lastMockWs.triggerMessage({
      type: 'event',
      context: 'room:123',
      event: 'message.created',
      payload: { text: 'second' },
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ context: 'room:123', payload: { text: 'first' } });
  });

  it('auto-reconnects after disconnect() → connect() cycle', async () => {
    vi.useFakeTimers();
    const client = makeClient();

    // 1. Connect normally
    await client.connect();
    expect(client.isConnected()).toBe(true);

    // 2. Disconnect — sets destroyed = true internally
    client.disconnect();
    expect(client.isConnected()).toBe(false);

    // 3. Re-connect on the same instance (e.g. React remount with stable ref)
    await client.connect();
    expect(client.isConnected()).toBe(true);
    const wsAfterReconnect = lastMockWs;

    // 4. Simulate unexpected socket close — should trigger auto-reconnect
    wsAfterReconnect.triggerClose();
    expect(client.isConnected()).toBe(false);

    // 5. Advance past the max first-attempt delay (1000ms * jitter ≤ 1000ms)
    await vi.advanceTimersByTimeAsync(4000);

    // connect() resets destroyed, so onclose schedules a reconnect.
    // 3 WebSockets total: initial + re-connect + auto-reconnect
    expect(allMockWs).toHaveLength(3);

    vi.useRealTimers();
  });

  it('clears the ping timer when a failed reconnect supersedes an open socket', async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient();
      await client.connect();
      expect(client.isConnected()).toBe(true);
      expect(vi.getTimerCount()).toBe(1);

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 500 }))
      );
      await client.connect();

      expect(client.isConnected()).toBe(false);
      // Only the pending reconnect timer remains; the superseded socket's
      // 15s ping interval must have been cleared.
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the ping timer on terminal unauthorized stop', async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient();
      await client.connect();
      expect(client.isConnected()).toBe(true);
      expect(vi.getTimerCount()).toBe(1);

      const internals = client as unknown as { stopAfterUnauthorized(): void };
      internals.stopAfterUnauthorized();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes previous WebSocket on repeated connect() calls', async () => {
    const client = makeClient();

    // First connect
    await client.connect();
    const ws1 = lastMockWs;
    expect(ws1.readyState).toBe(1); // OPEN

    // Second connect without disconnect — should close the first socket
    await client.connect();
    const ws2 = lastMockWs;

    expect(ws1).not.toBe(ws2);
    expect(ws1.readyState).toBe(3); // CLOSED — properly cleaned up
    expect(allMockWs).toHaveLength(2);
  });

  it('rejects a superseding pre-open error promptly and schedules reconnect', async () => {
    vi.useFakeTimers();
    try {
      let wsCount = 0;
      const WebSocketMock = function (url: string, protocols?: string | string[]) {
        lastMockWs = new MockWebSocket(url, protocols);
        allMockWs.push(lastMockWs);
        wsCount++;
        if (wsCount === 1) {
          void Promise.resolve().then(() => lastMockWs.triggerOpen());
        } else if (wsCount === 2) {
          lastMockWs.readyState = 0; // CONNECTING
          void Promise.resolve().then(() => lastMockWs.triggerError());
        } else {
          void Promise.resolve().then(() => lastMockWs.triggerOpen());
        }
        return lastMockWs;
      };
      WebSocketMock.OPEN = 1;
      WebSocketMock.CLOSING = 2;
      WebSocketMock.CLOSED = 3;
      vi.stubGlobal('WebSocket', WebSocketMock);

      const client = makeClient();
      await client.connect();
      expect(client.isConnected()).toBe(true);

      await client.connect();
      expect(client.isConnected()).toBe(false);
      expect(allMockWs).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(allMockWs).toHaveLength(3);
      expect(client.isConnected()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconnects after a pre-open error without refreshing auth', async () => {
    vi.useFakeTimers();
    try {
      const tokens = ['stale.token.sig', 'fresh.token.sig'];
      const getToken = vi.fn(async () => tokens.shift() ?? 'fresh.token.sig');
      const retryAuth = (): 'retry' => 'retry';
      const onUnauthorized = vi.fn(retryAuth);
      let wsCount = 0;
      const WebSocketMock = function (url: string, protocols?: string | string[]) {
        lastMockWs = new MockWebSocket(url, protocols);
        allMockWs.push(lastMockWs);
        wsCount++;
        if (wsCount === 1) {
          lastMockWs.readyState = 0; // CONNECTING
          void Promise.resolve().then(() => {
            lastMockWs.triggerError();
            lastMockWs.triggerClose();
          });
        } else {
          void Promise.resolve().then(() => lastMockWs.triggerOpen());
        }
        return lastMockWs;
      };
      WebSocketMock.OPEN = 1;
      WebSocketMock.CLOSING = 2;
      WebSocketMock.CLOSED = 3;
      vi.stubGlobal('WebSocket', WebSocketMock);

      const client = createClient({
        url: 'ws://localhost:8080',
        getToken,
        onUnauthorized,
      });

      await client.connect();

      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(client.isConnected()).toBe(false);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(allMockWs).toHaveLength(2);
      expect(getToken).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenLastCalledWith('http://localhost:8080/connect-ticket', {
        method: 'POST',
        headers: { authorization: 'Bearer fresh.token.sig' },
        redirect: 'error',
        signal: expect.any(AbortSignal) as unknown,
      });
      expect(allMockWs[1]?.url).toBe('ws://localhost:8080/connect?ticket=ticket-2');
      expectNonSecretProtocol(allMockWs[1]?.protocols);
      expect(client.isConnected()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops after an explicit unauthorized stop decision from connect-ticket', async () => {
    vi.useFakeTimers();
    try {
      const stopAuth = (): 'stop' => 'stop';
      const onUnauthorized = vi.fn(stopAuth);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 401 }))
      );

      const client = createClient({
        url: 'ws://localhost:8080',
        getToken: () => Promise.resolve('h.p.s'),
        onUnauthorized,
      });

      await client.connect();

      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(allMockWs).toHaveLength(0);
      expect(client.isConnected()).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(allMockWs).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops after the single unauthorized retry is exhausted', async () => {
    vi.useFakeTimers();
    try {
      const retryAuth = (): 'retry' => 'retry';
      const onUnauthorized = vi.fn(retryAuth);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 401 }))
      );

      const client = createClient({
        url: 'ws://localhost:8080',
        getToken: () => Promise.resolve('h.p.s'),
        onUnauthorized,
      });

      await client.connect();
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(allMockWs).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(allMockWs).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a rejected unauthorized handler as a terminal auth failure', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refusedFetch = vi.fn(async () => new Response(null, { status: 401 }));
      vi.stubGlobal('fetch', refusedFetch);
      const onUnauthorized = vi.fn(async () => {
        throw new Error('token refresh failed');
      });

      const client = createClient({
        url: 'ws://localhost:8080',
        getToken: () => Promise.resolve('h.p.s'),
        onUnauthorized,
      });

      await client.connect();

      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledTimes(1);
      expect(client.isConnected()).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(refusedFetch).toHaveBeenCalledTimes(1);
      expect(allMockWs).toHaveLength(0);
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  });

  it('stops after a refused connection ticket when no unauthorized handler is configured', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const statuses = [401, 403];
      let attempt = 0;
      const refusedFetch = vi.fn(async () => {
        const status = statuses[attempt % statuses.length];
        attempt += 1;
        return new Response(null, { status });
      });
      vi.stubGlobal('fetch', refusedFetch);

      const client = makeClient();
      await client.connect();

      expect(refusedFetch).toHaveBeenCalledTimes(1);
      expect(allMockWs).toHaveLength(0);
      expect(client.isConnected()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(refusedFetch).toHaveBeenCalledTimes(1);
      expect(allMockWs).toHaveLength(0);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('stops when a reconnect ticket is refused and no unauthorized handler is configured', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let attempt = 0;
      const refusedAfterFirst = vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ ticket: 'ticket-1' }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(null, { status: 403 });
      });
      vi.stubGlobal('fetch', refusedAfterFirst);

      const client = makeClient();
      await client.connect();
      expect(client.isConnected()).toBe(true);
      expect(allMockWs).toHaveLength(1);

      lastMockWs.triggerClose();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(refusedAfterFirst).toHaveBeenCalledTimes(2);
      expect(allMockWs).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(refusedAfterFirst).toHaveBeenCalledTimes(2);
      expect(allMockWs).toHaveLength(1);
      expect(client.isConnected()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps reconnecting after repeated pre-open failures', async () => {
    vi.useFakeTimers();
    const reconnectDelay = vi.spyOn(Math, 'random').mockReturnValue(1);
    try {
      const retryAuth = (): 'retry' => 'retry';
      const onUnauthorized = vi.fn(retryAuth);
      let wsCount = 0;
      const WebSocketMock = function (url: string, protocols?: string | string[]) {
        lastMockWs = new MockWebSocket(url, protocols);
        allMockWs.push(lastMockWs);
        wsCount++;
        if (wsCount <= 2) {
          lastMockWs.readyState = 0; // CONNECTING
          void Promise.resolve().then(() => {
            lastMockWs.triggerError();
            lastMockWs.triggerClose();
          });
        } else {
          void Promise.resolve().then(() => lastMockWs.triggerOpen());
        }
        return lastMockWs;
      };
      WebSocketMock.OPEN = 1;
      WebSocketMock.CLOSING = 2;
      WebSocketMock.CLOSED = 3;
      vi.stubGlobal('WebSocket', WebSocketMock);

      const client = createClient({
        url: 'ws://localhost:8080',
        getToken: () => Promise.resolve('h.p.s'),
        onUnauthorized,
      });
      client.subscribe(['room:configured']);

      await client.connect();
      expect(client.isConnected()).toBe(false);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(allMockWs).toHaveLength(2);
      expect(client.isConnected()).toBe(false);

      await vi.advanceTimersByTimeAsync(4_000);
      expect(allMockWs).toHaveLength(3);
      expect(client.isConnected()).toBe(true);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(allMockWs[2]?.sent.map(s => JSON.parse(s) as unknown)).toContainEqual({
        type: 'context.subscribe',
        contexts: ['room:configured'],
      });
    } finally {
      reconnectDelay.mockRestore();
      vi.useRealTimers();
    }
  });

  it('retries non-auth pre-open failures with normal backoff', async () => {
    vi.useFakeTimers();
    try {
      let wsCount = 0;
      const WebSocketMock = function (url: string, protocols?: string | string[]) {
        lastMockWs = new MockWebSocket(url, protocols);
        allMockWs.push(lastMockWs);
        wsCount++;
        if (wsCount === 1) {
          lastMockWs.readyState = 0; // CONNECTING
          void Promise.resolve().then(() => {
            lastMockWs.triggerError();
            lastMockWs.triggerClose();
          });
        } else {
          void Promise.resolve().then(() => lastMockWs.triggerOpen());
        }
        return lastMockWs;
      };
      WebSocketMock.OPEN = 1;
      WebSocketMock.CLOSING = 2;
      WebSocketMock.CLOSED = 3;
      vi.stubGlobal('WebSocket', WebSocketMock);

      const client = createClient({
        url: 'ws://localhost:8080',
        getToken: () => Promise.resolve('h.p.s'),
      });

      await client.connect();
      expect(client.isConnected()).toBe(false);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(allMockWs).toHaveLength(2);
      expect(client.isConnected()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects connect promise when handshake never opens (10s timeout)', async () => {
    vi.useFakeTimers();
    try {
      // Override the WebSocket mock so the socket never opens and never
      // fires error/close — i.e. stays in CONNECTING forever.
      const WebSocketMock = function (url: string, protocols?: string | string[]) {
        lastMockWs = new MockWebSocket(url, protocols);
        allMockWs.push(lastMockWs);
        lastMockWs.readyState = 0; // CONNECTING
        // no open, no error, no close — stall.
        return lastMockWs;
      };
      WebSocketMock.OPEN = 1;
      WebSocketMock.CLOSING = 2;
      WebSocketMock.CLOSED = 3;
      vi.stubGlobal('WebSocket', WebSocketMock);

      const client = makeClient();
      // client.connect() absorbs rejection and schedules reconnect, so we
      // call the underlying connectOnce-returning promise via the public
      // connect() and observe effects instead.
      const connectPromise = client.connect();

      // The handshake timer runs at HANDSHAKE_TIMEOUT_MS (10s).
      await vi.advanceTimersByTimeAsync(10_000);

      // connect() resolves either way (it catches rejection), but the
      // stalled socket should now be closed with our sentinel code/reason.
      await connectPromise;
      expect(lastMockWs.closeCode).toBe(1000);
      expect(lastMockWs.closeReason).toBe('handshake-timeout');
      expect(client.isConnected()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('normal open clears the handshake timer — no timeout close', async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient();
      // Default mock fires open asynchronously (see beforeEach).
      await client.connect();
      expect(client.isConnected()).toBe(true);

      // Advance past the handshake timeout. If the timer were still armed,
      // it would call ws.close(1000, 'handshake-timeout'). It must not.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(lastMockWs.closeCode).toBeUndefined();
      expect(lastMockWs.closeReason).toBeUndefined();
      expect(client.isConnected()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnect() during CONNECTING cancels the in-flight handshake', async () => {
    vi.useFakeTimers();
    try {
      const WebSocketMock = function (url: string, protocols?: string | string[]) {
        lastMockWs = new MockWebSocket(url, protocols);
        allMockWs.push(lastMockWs);
        lastMockWs.readyState = 0; // CONNECTING, never opens
        return lastMockWs;
      };
      WebSocketMock.OPEN = 1;
      WebSocketMock.CLOSING = 2;
      WebSocketMock.CLOSED = 3;
      vi.stubGlobal('WebSocket', WebSocketMock);

      const client = makeClient();
      const connectPromise = client.connect();
      // Wait for the getToken microtask and the WS construction.
      await vi.advanceTimersByTimeAsync(0);

      client.disconnect();

      // The socket from disconnect() was close()'d without a code, because
      // disconnect() uses plain close(). If the handshake timer were still
      // armed, it would fire and overwrite closeCode/closeReason with the
      // timeout sentinel. Advance past the timeout to prove it does not.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(lastMockWs.closeCode).toBeUndefined();
      expect(lastMockWs.closeReason).toBeUndefined();
      expect(client.isConnected()).toBe(false);

      await connectPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconnect is scheduled after handshake timeout', async () => {
    vi.useFakeTimers();
    try {
      let wsCount = 0;
      const WebSocketMock = function (url: string, protocols?: string | string[]) {
        lastMockWs = new MockWebSocket(url, protocols);
        allMockWs.push(lastMockWs);
        wsCount++;
        if (wsCount === 1) {
          // First socket stalls in CONNECTING — handshake timeout fires.
          lastMockWs.readyState = 0;
        } else {
          // Reconnect opens normally.
          void Promise.resolve().then(() => lastMockWs.triggerOpen());
        }
        return lastMockWs;
      };
      WebSocketMock.OPEN = 1;
      WebSocketMock.CLOSING = 2;
      WebSocketMock.CLOSED = 3;
      vi.stubGlobal('WebSocket', WebSocketMock);

      const client = makeClient();
      // Do not await: connect() hangs on the stalled handshake until the
      // timeout fires. Kick it off, advance time, then await.
      const connectPromise = client.connect();
      await vi.advanceTimersByTimeAsync(10_000);
      await connectPromise;

      // Handshake timeout closed the first socket with the sentinel reason,
      // and rejected the in-flight promise. Reconnect is scheduled on top of
      // the initial backoff window (≤ 1s for the first attempt).
      expect(allMockWs[0]?.closeReason).toBe('handshake-timeout');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(allMockWs).toHaveLength(2);
      expect(client.isConnected()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('concurrent connects leave one open socket and no orphan delivery', async () => {
    const client = makeClient();

    const received: unknown[] = [];
    client.on('test.event', (_, payload) => received.push(payload));

    // Start the first connect. It will create a socket inside connectOnce
    // after getToken + fetchConnectionTicket, then wait for the open event.
    const p1 = client.connect();

    // Drain all pending microtasks so the first connect runs past the
    // generation guard, creates its WebSocket, and the open event fires.
    // Without this delay, a second connect() call synchronously bumps
    // this.generation and the first connect bails before socket creation.
    await new Promise<void>(r => setTimeout(r, 0));
    expect(allMockWs.length).toBe(1);

    // Start the second connect. connectOnce() closes the first socket
    // (line 154) before fetching a new ticket, producing an actual orphan.
    const p2 = client.connect();

    const [r1, r2] = await Promise.allSettled([p1, p2]);

    // Both must resolve.
    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('fulfilled');

    // Exactly one socket stays open — the last one created.
    const connectedCount = allMockWs.filter(ws => ws.readyState === 1).length;
    expect(connectedCount).toBe(1);

    // All earlier sockets are closed.
    const closedCount = allMockWs.filter(ws => ws.readyState === 3).length;
    expect(closedCount).toBe(allMockWs.length - 1);

    // The live socket delivers events.
    const liveWs = allMockWs.find(ws => ws.readyState === 1)!;
    liveWs.triggerMessage({
      type: 'event',
      context: 'room:1',
      event: 'test.event',
      payload: 'live',
    });
    expect(received).toEqual(['live']);

    // Orphan sockets cannot call handlers.
    received.length = 0;
    const stale = allMockWs.filter(ws => ws.readyState === 3);
    for (const ws of stale) {
      ws.triggerMessage({
        type: 'event',
        context: 'room:1',
        event: 'test.event',
        payload: 'orphan',
      });
    }
    expect(received).toHaveLength(0);
  });

  it('ignores a stale connect failure after a newer connect succeeds', async () => {
    vi.useFakeTimers();
    try {
      let rejectStaleToken!: (reason?: unknown) => void;
      const staleToken = new Promise<string>((_resolve, reject) => {
        rejectStaleToken = reject;
      });
      let tokenCalls = 0;
      const getToken = vi.fn(() => {
        tokenCalls += 1;
        return tokenCalls === 1 ? staleToken : Promise.resolve('fresh.token.sig');
      });
      const client = createClient({
        url: 'ws://localhost:8080',
        getToken,
      });

      const staleConnect = client.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(getToken).toHaveBeenCalledTimes(1);

      await client.connect();
      expect(client.isConnected()).toBe(true);
      expect(allMockWs).toHaveLength(1);
      const ws = lastMockWs;

      rejectStaleToken(new Error('stale token fetch failed'));
      await staleConnect;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(allMockWs).toHaveLength(1);
      expect(allMockWs[0]).toBe(ws);
      expect(ws.readyState).toBe(1);
      expect(client.isConnected()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a stale reconnect failure after a newer connect succeeds', async () => {
    vi.useFakeTimers();
    try {
      let rejectReconnectToken!: (reason?: unknown) => void;
      const reconnectToken = new Promise<string>((_resolve, reject) => {
        rejectReconnectToken = reject;
      });
      let tokenCalls = 0;
      const getToken = vi.fn(() => {
        tokenCalls += 1;
        if (tokenCalls === 2) return reconnectToken;
        return Promise.resolve(`token-${tokenCalls}`);
      });
      const client = createClient({
        url: 'ws://localhost:8080',
        getToken,
      });

      await client.connect();
      expect(allMockWs).toHaveLength(1);
      lastMockWs.triggerClose();

      await vi.advanceTimersByTimeAsync(2_000);
      expect(getToken).toHaveBeenCalledTimes(2);
      expect(allMockWs).toHaveLength(1);

      await client.connect();
      expect(client.isConnected()).toBe(true);
      expect(getToken).toHaveBeenCalledTimes(3);
      expect(allMockWs).toHaveLength(2);
      const ws = lastMockWs;

      rejectReconnectToken(new Error('stale reconnect failed'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(allMockWs).toHaveLength(2);
      expect(lastMockWs).toBe(ws);
      expect(ws.readyState).toBe(1);
      expect(client.isConnected()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a superseded handshake and clears only its timer', async () => {
    vi.useFakeTimers();
    try {
      const WebSocketMock = function (url: string, protocols?: string | string[]) {
        lastMockWs = new MockWebSocket(url, protocols);
        allMockWs.push(lastMockWs);
        lastMockWs.readyState = 0; // CONNECTING, opened manually below
        return lastMockWs;
      };
      WebSocketMock.OPEN = 1;
      WebSocketMock.CLOSING = 2;
      WebSocketMock.CLOSED = 3;
      vi.stubGlobal('WebSocket', WebSocketMock);

      const client = makeClient();
      const firstConnect = client.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(allMockWs).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);

      const secondConnect = client.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(allMockWs).toHaveLength(2);
      // The superseded attempt's handshake timer must be cleared so only the
      // new attempt's timer remains armed.
      expect(vi.getTimerCount()).toBe(1);

      allMockWs[1]!.readyState = 1;
      allMockWs[1]!.triggerOpen();
      await Promise.all([firstConnect, secondConnect]);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(allMockWs).toHaveLength(2);
      expect(allMockWs[0]!.closeReason).toBeUndefined();
      expect(allMockWs[1]!.closeCode).toBeUndefined();
      expect(allMockWs[1]!.readyState).toBe(1);
      expect(client.isConnected()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exports HandshakeTimeoutError', () => {
    // Sanity check on the public error type.
    const err = new HandshakeTimeoutError();
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('HandshakeTimeoutError');
  });

  describe('subscribe/unsubscribe refcounting', () => {
    function sentMessages() {
      return lastMockWs.sent.map(s => JSON.parse(s) as unknown);
    }

    it('only sends one wire context.subscribe when two consumers subscribe to the same context', async () => {
      const client = makeClient();
      await client.connect();
      lastMockWs.sent = [];

      client.subscribe(['room:1']);
      client.subscribe(['room:1']);
      await Promise.resolve();

      expect(sentMessages()).toEqual([{ type: 'context.subscribe', contexts: ['room:1'] }]);
    });

    it('keeps the subscription alive when one of two consumers unsubscribes', async () => {
      const client = makeClient();
      await client.connect();
      lastMockWs.sent = [];

      client.subscribe(['room:1']);
      client.subscribe(['room:1']);
      client.unsubscribe(['room:1']);
      await Promise.resolve();

      // Only the initial 0→1 subscribe should have been sent. No unsubscribe yet
      // because the second consumer is still holding a ref.
      expect(sentMessages()).toEqual([{ type: 'context.subscribe', contexts: ['room:1'] }]);
    });

    it('sends context.unsubscribe only when the last consumer drops the ref (1→0)', async () => {
      const client = makeClient();
      await client.connect();
      lastMockWs.sent = [];

      client.subscribe(['room:1']);
      client.subscribe(['room:1']);
      await Promise.resolve();

      client.unsubscribe(['room:1']);
      client.unsubscribe(['room:1']);
      await Promise.resolve();

      expect(sentMessages()).toEqual([
        { type: 'context.subscribe', contexts: ['room:1'] },
        { type: 'context.unsubscribe', contexts: ['room:1'] },
      ]);
    });

    it('handles a mixed batch: only newly-active contexts get sent', async () => {
      const client = makeClient();
      await client.connect();
      client.subscribe(['room:1']);
      await Promise.resolve();
      lastMockWs.sent = [];

      // room:1 already at refcount 1, room:2 is new. Only room:2 should hit the wire.
      client.subscribe(['room:1', 'room:2']);
      await Promise.resolve();

      expect(sentMessages()).toEqual([{ type: 'context.subscribe', contexts: ['room:2'] }]);
    });

    it('extra unsubscribes for an unknown context are no-ops', async () => {
      const client = makeClient();
      await client.connect();
      lastMockWs.sent = [];

      // Never subscribed — must not crash and must not emit a wire message.
      client.unsubscribe(['ghost']);
      await Promise.resolve();

      expect(sentMessages()).toEqual([]);
    });

    it('resubscribe-on-reconnect deduplicates by context (one entry per active context)', async () => {
      vi.useFakeTimers();
      const client = makeClient();
      await client.connect();

      // Two consumers hold the same context.
      client.subscribe(['room:1']);
      client.subscribe(['room:1']);

      // Drop the connection — auto-reconnect kicks in.
      lastMockWs.triggerClose();
      await vi.advanceTimersByTimeAsync(2000);
      expect(allMockWs.length).toBe(2);
      // The second mock socket also auto-triggers open via the global stub.
      await vi.advanceTimersByTimeAsync(0);

      const resubMessages = allMockWs[1].sent
        .map(s => JSON.parse(s) as { type: string; contexts?: string[] })
        .filter(m => m.type === 'context.subscribe');

      // Exactly one resubscribe message containing the context exactly once,
      // regardless of how many consumers hold the ref.
      expect(resubMessages).toHaveLength(1);
      expect(resubMessages[0]?.contexts).toEqual(['room:1']);

      vi.useRealTimers();
    });

    it('coalesces same-turn subscribe and unsubscribe transitions into single frames', async () => {
      const client = makeClient();
      await client.connect();
      lastMockWs.sent = [];

      client.subscribe(['room:1', 'room:2']);
      // No synchronous wire traffic — transitions wait for the microtask flush.
      expect(sentMessages()).toEqual([]);
      await Promise.resolve();

      expect(sentMessages()).toEqual([
        { type: 'context.subscribe', contexts: ['room:1', 'room:2'] },
      ]);

      lastMockWs.sent = [];
      client.unsubscribe(['room:1', 'room:2']);
      expect(sentMessages()).toEqual([]);
      await Promise.resolve();

      expect(sentMessages()).toEqual([
        { type: 'context.unsubscribe', contexts: ['room:1', 'room:2'] },
      ]);
    });

    it('cancels opposite transitions for the same context within a turn', async () => {
      const client = makeClient();
      await client.connect();
      lastMockWs.sent = [];

      // Net-zero churn on a never-subscribed context emits nothing.
      client.subscribe(['room:1']);
      client.unsubscribe(['room:1']);
      await Promise.resolve();
      expect(sentMessages()).toEqual([]);

      // Establish a real subscription, then churn it in one turn.
      client.subscribe(['room:1']);
      await Promise.resolve();
      lastMockWs.sent = [];

      client.unsubscribe(['room:1']);
      client.subscribe(['room:1']);
      await Promise.resolve();
      expect(sentMessages()).toEqual([]);
    });

    it('flushes unsubscribes before subscribes', async () => {
      const client = makeClient();
      await client.connect();
      client.subscribe(['room:old']);
      await Promise.resolve();
      lastMockWs.sent = [];

      client.subscribe(['room:new']);
      client.unsubscribe(['room:old']);
      await Promise.resolve();

      expect(sentMessages()).toEqual([
        { type: 'context.unsubscribe', contexts: ['room:old'] },
        { type: 'context.subscribe', contexts: ['room:new'] },
      ]);
    });

    it('chunks context arrays to MAX_CONTEXTS per frame', async () => {
      const client = makeClient();
      await client.connect();
      lastMockWs.sent = [];

      const contexts = Array.from({ length: 201 }, (_, i) => `room:${i}`);
      client.subscribe(contexts);
      await Promise.resolve();

      const messages = sentMessages() as Array<{ type: string; contexts: string[] }>;
      expect(messages).toEqual([
        { type: 'context.subscribe', contexts: contexts.slice(0, 200) },
        { type: 'context.subscribe', contexts: contexts.slice(200) },
      ]);
    });

    it('clears pending transitions on disconnect so stale deltas do not leak', async () => {
      const client = makeClient();
      await client.connect();
      lastMockWs.sent = [];

      client.subscribe(['room:1']);
      client.disconnect();
      await Promise.resolve();
      expect(lastMockWs.sent).toEqual([]);

      await client.connect();
      const ws = lastMockWs;
      expect(ws.sent.map(s => JSON.parse(s) as unknown)).toEqual([
        { type: 'context.subscribe', contexts: ['room:1'] },
      ]);
    });

    it('clears pending transitions on close before resubscribing the snapshot', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        await client.connect();
        lastMockWs.sent = [];

        client.subscribe(['room:1']);
        lastMockWs.triggerClose();
        await vi.advanceTimersByTimeAsync(2000);
        await vi.advanceTimersByTimeAsync(0);

        expect(allMockWs).toHaveLength(2);
        const messages = allMockWs[1]!.sent
          .map(s => JSON.parse(s) as { type: string; contexts?: string[] })
          .filter(m => m.type === 'context.subscribe' || m.type === 'context.unsubscribe');
        expect(messages).toEqual([{ type: 'context.subscribe', contexts: ['room:1'] }]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('onConnected', () => {
    it('fires on first connect', async () => {
      const client = makeClient();
      const calls: number[] = [];
      client.onConnected(() => calls.push(1));
      await client.connect();
      expect(calls).toHaveLength(1);
    });

    it('fires on reconnect after the connection drops', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        const calls: number[] = [];
        client.onConnected(() => calls.push(1));

        await client.connect();
        expect(calls).toHaveLength(1);

        lastMockWs.triggerClose();
        await vi.advanceTimersByTimeAsync(2000);
        // second WS opens via the global stub
        await vi.advanceTimersByTimeAsync(0);

        expect(allMockWs).toHaveLength(2);
        expect(calls).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fires immediately if called while already connected', async () => {
      const client = makeClient();
      await client.connect();
      expect(client.isConnected()).toBe(true);

      const calls: number[] = [];
      client.onConnected(() => calls.push(1));
      // Should have fired synchronously
      expect(calls).toHaveLength(1);
    });

    it('unsubscribe stops further firings', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        const calls: number[] = [];
        const off = client.onConnected(() => calls.push(1));

        await client.connect();
        expect(calls).toHaveLength(1);

        off();

        lastMockWs.triggerClose();
        await vi.advanceTimersByTimeAsync(2000);
        await vi.advanceTimersByTimeAsync(0);

        expect(allMockWs).toHaveLength(2);
        // No additional calls after unsubscribe
        expect(calls).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('multiple handlers all fire independently', async () => {
      const client = makeClient();
      const callsA: number[] = [];
      const callsB: number[] = [];
      client.onConnected(() => callsA.push(1));
      client.onConnected(() => callsB.push(1));
      await client.connect();
      expect(callsA).toHaveLength(1);
      expect(callsB).toHaveLength(1);
    });

    it('does NOT fire on disconnect', async () => {
      const client = makeClient();
      const calls: number[] = [];
      client.onConnected(() => calls.push(1));

      await client.connect();
      expect(calls).toHaveLength(1);

      client.disconnect();
      // Still only one call
      expect(calls).toHaveLength(1);
    });

    it('handler registered before synchronous fire — still fires on reconnect even if first call throws', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        await client.connect();
        expect(client.isConnected()).toBe(true);

        let callCount = 0;
        // Subscribe while already connected — the handler throws on its first (synchronous) call.
        expect(() => {
          client.onConnected(() => {
            callCount++;
            if (callCount === 1) throw new Error('first call throws');
          });
        }).toThrow('first call throws');

        // The handler must have been added to the set before the synchronous fire,
        // so it should still fire when the connection drops and recovers.
        lastMockWs.triggerClose();
        await vi.advanceTimersByTimeAsync(2000);
        await vi.advanceTimersByTimeAsync(0);

        expect(allMockWs).toHaveLength(2);
        expect(callCount).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('onResync and sequence gap detection', () => {
    function eventWithSeq(seq: number, event = 'message.created') {
      return { type: 'event', context: 'room:1', event, payload: { id: seq }, seq };
    }

    function eventWithoutSeq(event = 'message.created') {
      return { type: 'event', context: 'room:1', event, payload: {} };
    }

    it('in-order events emit no resync', async () => {
      const client = makeClient();
      await client.connect();

      const resyncCalls: number[] = [];
      client.onResync(() => resyncCalls.push(1));

      const received: unknown[] = [];
      client.on('message.created', (_, payload) => received.push(payload));

      lastMockWs.triggerMessage(eventWithSeq(1));
      lastMockWs.triggerMessage(eventWithSeq(2));
      lastMockWs.triggerMessage(eventWithSeq(3));

      expect(resyncCalls).toHaveLength(0);
      expect(received).toHaveLength(3);
    });

    it('a gap emits exactly one resync and delivers the triggering event', async () => {
      const client = makeClient();
      await client.connect();

      const resyncCalls: number[] = [];
      client.onResync(() => resyncCalls.push(1));

      const received: unknown[] = [];
      client.on('message.created', (_, payload) => received.push(payload));

      // Establish baseline: seq 1, 2, 3
      lastMockWs.triggerMessage(eventWithSeq(1));
      lastMockWs.triggerMessage(eventWithSeq(2));
      lastMockWs.triggerMessage(eventWithSeq(3));
      expect(resyncCalls).toHaveLength(0);
      expect(received).toHaveLength(3);

      // Gap: seq 10 arrives instead of expected seq 4
      lastMockWs.triggerMessage(eventWithSeq(10));
      expect(resyncCalls).toHaveLength(1); // one resync
      expect(received).toHaveLength(4); // gap event still delivered
      expect(received[3]).toEqual({ id: 10 });

      // Back to in-order: seq 11
      lastMockWs.triggerMessage(eventWithSeq(11));
      expect(resyncCalls).toHaveLength(1); // no additional resync
      expect(received).toHaveLength(5);
    });

    it('throwing resync handler does not prevent seq state advance', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        await client.connect();
        // Clear pings
        lastMockWs.sent = [];

        // Register a resync handler that throws on first call
        let resyncCallCount = 0;
        client.onResync(() => {
          resyncCallCount++;
          throw new Error('resync throws');
        });

        // Baseline: in-order events
        lastMockWs.triggerMessage(eventWithSeq(1));
        lastMockWs.triggerMessage(eventWithSeq(2));
        expect(resyncCallCount).toBe(0);

        // Trigger a gap (10 > 2 + 1), which fires the throwing resync handler.
        // The seq state must still be advanced despite the throw.
        expect(() => {
          lastMockWs.triggerMessage(eventWithSeq(10));
        }).toThrow('resync throws');

        expect(resyncCallCount).toBe(1);

        // Advance past the ping interval. The client should have advanced
        // highestAckedSeq to 10 despite the throw.
        await vi.advanceTimersByTimeAsync(15_000);

        const messages = lastMockWs.sent.map(s => {
          if (s === 'ping') return s;
          return JSON.parse(s) as unknown;
        });
        expect(messages).toContain('ping');
        expect(messages).toContainEqual({ type: 'ack', seq: 10 });
      } finally {
        vi.useRealTimers();
      }
    });
    it('multiple gaps each trigger their own resync', async () => {
      const client = makeClient();
      await client.connect();

      const resyncCalls: number[] = [];
      client.onResync(() => resyncCalls.push(1));

      const received: unknown[] = [];
      client.on('message.created', (_, payload) => received.push(payload));

      lastMockWs.triggerMessage(eventWithSeq(1));
      expect(resyncCalls).toHaveLength(0);

      // First gap
      lastMockWs.triggerMessage(eventWithSeq(5));
      expect(resyncCalls).toHaveLength(1);

      // Second gap
      lastMockWs.triggerMessage(eventWithSeq(20));
      expect(resyncCalls).toHaveLength(2);

      expect(received).toHaveLength(3);
    });

    it('events without seq do not trigger gap logic', async () => {
      const client = makeClient();
      await client.connect();

      const resyncCalls: number[] = [];
      client.onResync(() => resyncCalls.push(1));

      const received: unknown[] = [];
      client.on('message.created', (_, payload) => received.push(payload));

      // Old-server traffic without seq
      lastMockWs.triggerMessage(eventWithoutSeq());
      lastMockWs.triggerMessage(eventWithoutSeq());
      lastMockWs.triggerMessage(eventWithoutSeq());

      expect(resyncCalls).toHaveLength(0);
      expect(received).toHaveLength(3);

      // Then a seq-bearing event still works correctly
      lastMockWs.triggerMessage(eventWithSeq(5));
      expect(resyncCalls).toHaveLength(1); // 5 > 0 + 1, so gap detected
      expect(received).toHaveLength(4);
    });

    it('duplicate seq does not trigger resync', async () => {
      const client = makeClient();
      await client.connect();

      const resyncCalls: number[] = [];
      client.onResync(() => resyncCalls.push(1));

      const received: unknown[] = [];
      client.on('message.created', (_, payload) => received.push(payload));

      lastMockWs.triggerMessage(eventWithSeq(1));
      lastMockWs.triggerMessage(eventWithSeq(2));
      lastMockWs.triggerMessage(eventWithSeq(3));
      expect(resyncCalls).toHaveLength(0);

      // Duplicate: seq 2 again (already seen)
      lastMockWs.triggerMessage(eventWithSeq(2));
      expect(resyncCalls).toHaveLength(0); // no resync for duplicate
      expect(received).toHaveLength(4); // event still delivered
    });

    it('reconnect invokes resync handlers', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        const resyncCalls: number[] = [];
        client.onResync(() => resyncCalls.push(1));

        await client.connect();
        // First connect — resync does NOT fire (not a reconnect)
        expect(resyncCalls).toHaveLength(0);

        // Drop and reconnect
        lastMockWs.triggerClose();
        await vi.advanceTimersByTimeAsync(2000);
        await vi.advanceTimersByTimeAsync(0);

        expect(allMockWs).toHaveLength(2);
        expect(resyncCalls).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('resync unsubscribe stops further firings', async () => {
      const client = makeClient();
      await client.connect();

      const resyncCalls: number[] = [];
      const off = client.onResync(() => resyncCalls.push(1));

      // First event (no gap)
      lastMockWs.triggerMessage(eventWithSeq(1));

      // Gap triggers resync
      lastMockWs.triggerMessage(eventWithSeq(10));
      expect(resyncCalls).toHaveLength(1);

      off();

      // Another gap — no resync
      lastMockWs.triggerMessage(eventWithSeq(20));
      expect(resyncCalls).toHaveLength(1);
    });

    it('onReconnect and onResync are independent', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        const reconnectCalls: number[] = [];
        const resyncCalls: number[] = [];

        client.onReconnect(() => reconnectCalls.push(1));
        client.onResync(() => resyncCalls.push(1));

        await client.connect();
        expect(reconnectCalls).toHaveLength(0);
        expect(resyncCalls).toHaveLength(0);

        // Gap triggers resync but not reconnect
        lastMockWs.triggerMessage(eventWithSeq(1));
        lastMockWs.triggerMessage(eventWithSeq(10));
        expect(reconnectCalls).toHaveLength(0);
        expect(resyncCalls).toHaveLength(1);

        // Reconnect triggers both
        lastMockWs.triggerClose();
        await vi.advanceTimersByTimeAsync(2000);
        await vi.advanceTimersByTimeAsync(0);

        expect(allMockWs).toHaveLength(2);
        expect(reconnectCalls).toHaveLength(1);
        expect(resyncCalls).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sequence state resets per socket so same seq on new socket is fine', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        const resyncCalls: number[] = [];
        client.onResync(() => resyncCalls.push(1));

        await client.connect();

        // First socket: receive events
        lastMockWs.triggerMessage(eventWithSeq(1));
        lastMockWs.triggerMessage(eventWithSeq(2));
        expect(resyncCalls).toHaveLength(0);

        // Reconnect: sequence state reset
        lastMockWs.triggerClose();
        await vi.advanceTimersByTimeAsync(2000);
        await vi.advanceTimersByTimeAsync(0);

        // resync from reconnect: 1 call
        expect(resyncCalls).toHaveLength(1);

        // New socket starts fresh — seq 1 is not a gap
        allMockWs[1]!.triggerMessage(eventWithSeq(1));
        allMockWs[1]!.triggerMessage(eventWithSeq(2));
        expect(resyncCalls).toHaveLength(1); // no additional gap resync
      } finally {
        vi.useRealTimers();
      }
    });

    it('suppresses unchanged ack frames across idle ping intervals', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        await client.connect();
        lastMockWs.sent = [];

        lastMockWs.triggerMessage(eventWithSeq(1));
        lastMockWs.triggerMessage(eventWithSeq(5));

        await vi.advanceTimersByTimeAsync(15_000);
        expect(lastMockWs.sent).toEqual(['ping', JSON.stringify({ type: 'ack', seq: 5 })]);

        lastMockWs.sent = [];
        await vi.advanceTimersByTimeAsync(15_000);
        expect(lastMockWs.sent).toEqual(['ping']);

        lastMockWs.sent = [];
        lastMockWs.triggerMessage(eventWithSeq(7));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(lastMockWs.sent).toEqual(['ping', JSON.stringify({ type: 'ack', seq: 7 })]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends ack again on a new socket even when the seq matches a previous socket', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        await client.connect();
        lastMockWs.sent = [];

        lastMockWs.triggerMessage(eventWithSeq(3));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(lastMockWs.sent).toEqual(['ping', JSON.stringify({ type: 'ack', seq: 3 })]);

        lastMockWs.triggerClose();
        await vi.advanceTimersByTimeAsync(2000);
        await vi.advanceTimersByTimeAsync(0);
        expect(allMockWs).toHaveLength(2);

        const ws2 = allMockWs[1]!;
        ws2.sent = [];
        ws2.triggerMessage(eventWithSeq(3));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(ws2.sent).toEqual(['ping', JSON.stringify({ type: 'ack', seq: 3 })]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends ack during ping interval', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        await client.connect();
        // Clear pings from connect open + subscribe
        lastMockWs.sent = [];

        // Send events with seq to populate highestAckedSeq
        lastMockWs.triggerMessage(eventWithSeq(1));
        lastMockWs.triggerMessage(eventWithSeq(5));

        // Advance past one ping interval (15s)
        await vi.advanceTimersByTimeAsync(15_000);

        const messages = lastMockWs.sent.map(s => {
          if (s === 'ping') return s;
          return JSON.parse(s) as unknown;
        });

        expect(messages).toContain('ping');
        expect(messages).toContainEqual({ type: 'ack', seq: 5 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not send ack before any seq-bearing event', async () => {
      vi.useFakeTimers();
      try {
        const client = makeClient();
        await client.connect();
        // Clear pings from connect open + subscribe
        lastMockWs.sent = [];

        // No seq events — highestAckedSeq stays at -1
        await vi.advanceTimersByTimeAsync(15_000);

        const messages = lastMockWs.sent.map(s => {
          if (s === 'ping') return s;
          return JSON.parse(s) as unknown;
        });

        expect(messages).toContain('ping');
        expect(
          messages.filter(m => typeof m === 'object' && (m as { type?: string }).type === 'ack')
        ).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('acquire / release refcounting', () => {
    it('two acquires then one release holds the socket open', async () => {
      const client = makeClient();
      client.subscribe(['room:1']);

      await client.acquire();
      expect(client.isConnected()).toBe(true);
      const ws1 = lastMockWs;

      // Second acquire: no new WebSocket, refcount is 2.
      await client.acquire();
      expect(allMockWs).toHaveLength(1);
      expect(client.isConnected()).toBe(true);

      // One release: refcount drops to 1, socket stays open.
      client.release();
      expect(client.isConnected()).toBe(true);
      expect(ws1.readyState).toBe(1);

      // Verify the socket still delivers events.
      const received: unknown[] = [];
      client.on('test.event', (_, payload) => received.push(payload));
      ws1.triggerMessage({
        type: 'event',
        context: 'room:1',
        event: 'test.event',
        payload: 'hello',
      });
      expect(received).toEqual(['hello']);
    });

    it('the last release closes the socket', async () => {
      const client = makeClient();

      await client.acquire();
      expect(client.isConnected()).toBe(true);

      client.release();
      expect(client.isConnected()).toBe(false);
    });

    it('next acquire after full release reconnects', async () => {
      const client = makeClient();

      await client.acquire();
      expect(client.isConnected()).toBe(true);
      expect(allMockWs).toHaveLength(1);

      client.release();
      expect(client.isConnected()).toBe(false);

      await client.acquire();
      expect(client.isConnected()).toBe(true);
      expect(allMockWs).toHaveLength(2);
    });

    it('extra releases are no-ops', async () => {
      const client = makeClient();

      await client.acquire();
      expect(client.isConnected()).toBe(true);
      expect(allMockWs).toHaveLength(1);

      client.release();
      expect(client.isConnected()).toBe(false);

      // Extra release: no crash, no side effects.
      client.release();
      expect(client.isConnected()).toBe(false);
      expect(allMockWs).toHaveLength(1);
    });

    it('acquire after extra release reconnects normally', async () => {
      const client = makeClient();

      await client.acquire();
      client.release();
      client.release(); // extra

      await client.acquire();
      expect(client.isConnected()).toBe(true);
      expect(allMockWs).toHaveLength(2);
    });

    it('reacquire after release triggers resync handlers', async () => {
      const client = makeClient();
      const resyncCalls: number[] = [];
      client.onResync(() => resyncCalls.push(1));

      // First acquire: connect() does NOT fire resync (not a reconnect).
      await client.acquire();
      expect(client.isConnected()).toBe(true);
      expect(resyncCalls).toHaveLength(0);

      // Release closes the socket.
      client.release();
      expect(client.isConnected()).toBe(false);

      // Reacquire: connect() fires resync on reconnect.
      await client.acquire();
      expect(client.isConnected()).toBe(true);
      expect(resyncCalls).toHaveLength(1);
    });
  });

  describe('fetchConnectionTicket deadline', () => {
    it('times out after CONTROL_PLANE_DEADLINE_MS when the ticket endpoint hangs', async () => {
      vi.useFakeTimers();
      try {
        // Override the global fetch to never resolve — simulates a hanging
        // /connect-ticket endpoint. The mock respects the abort signal so
        // the withDeadline timeout actually propagates.
        vi.stubGlobal(
          'fetch',
          vi.fn((_url, init?: RequestInit) => {
            return new Promise<Response>((_resolve, reject) => {
              const signal = init?.signal;
              if (signal) {
                if (signal.aborted) {
                  reject(signal.reason);
                  return;
                }
                signal.addEventListener('abort', () => reject(signal.reason));
              }
            });
          })
        );

        const client = makeClient();
        const connectPromise = client.connect();

        // Advance past the 15s control-plane deadline.
        await vi.advanceTimersByTimeAsync(15_001);

        // connect() catches the error and schedules a reconnect. The promise
        // resolves (connect doesn't propagate the error).
        await connectPromise;

        // No WebSocket was created because the ticket fetch never returned.
        expect(allMockWs).toHaveLength(0);
        expect(client.isConnected()).toBe(false);

        // A reconnect should be scheduled.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(fetch).toHaveBeenCalledTimes(2); // first call timed out, second is reconnect
      } finally {
        vi.useRealTimers();
      }
    });

    it('ticket fetch rejects on deadline, handshake timer stays independent', async () => {
      vi.useFakeTimers();
      try {
        // Fetch hangs forever (with signal respect for deadline).
        vi.stubGlobal(
          'fetch',
          vi.fn((_url, init?: RequestInit) => {
            return new Promise<Response>((_resolve, reject) => {
              const signal = init?.signal;
              if (signal) {
                if (signal.aborted) {
                  reject(signal.reason);
                  return;
                }
                signal.addEventListener('abort', () => reject(signal.reason));
              }
            });
          })
        );

        const client = makeClient();
        const connectPromise = client.connect();

        // Advance to just before the 15s deadline.
        await vi.advanceTimersByTimeAsync(14_000);

        // Ticket has not yet timed out — no WebSocket created.
        expect(allMockWs).toHaveLength(0);

        // Advance past the 15s deadline.
        await vi.advanceTimersByTimeAsync(2_000);
        await connectPromise;

        // Still no WebSocket — ticket fetch timed out before WS creation.
        expect(allMockWs).toHaveLength(0);
        expect(client.isConnected()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('successful ticket fetch creates WebSocket and clears deadline', async () => {
      vi.useFakeTimers();
      try {
        // Fetch resolves just under the 15s deadline.
        vi.stubGlobal(
          'fetch',
          vi.fn(
            () =>
              new Promise<Response>(resolve => {
                setTimeout(() => {
                  resolve(
                    new Response(JSON.stringify({ ticket: 'fast-ticket' }), {
                      headers: { 'content-type': 'application/json' },
                    })
                  );
                }, 5_000);
              })
          )
        );

        const client = makeClient();
        client.subscribe(['room:1']);
        const connectPromise = client.connect();

        // Advance past the 5s fetch resolve.
        await vi.advanceTimersByTimeAsync(6_000);
        await connectPromise;

        // WebSocket was created and opened successfully.
        expect(allMockWs.length).toBeGreaterThanOrEqual(1);
        expect(client.isConnected()).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
