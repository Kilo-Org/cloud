import { createConnection } from './cloud-agent-connection';

type MockWebSocket = {
  url: string;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close: jest.Mock;
  readyState: number;
};

function createDeferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

class MockCloseEvent extends Event {
  code: number;
  reason: string;
  wasClean: boolean;

  constructor(init: { code: number; reason: string; wasClean: boolean }) {
    super('close');
    this.code = init.code;
    this.reason = init.reason;
    this.wasClean = init.wasClean;
  }
}

function emitClose(socket: MockWebSocket, close: Partial<CloseEvent>): void {
  socket.onclose?.(
    new MockCloseEvent({
      code: close.code ?? 1006,
      reason: close.reason ?? '',
      wasClean: close.wasClean ?? false,
    })
  );
}

function requireLastSocket(sockets: MockWebSocket[]): MockWebSocket {
  const socket = sockets[sockets.length - 1];
  if (socket === undefined) {
    throw new Error('Expected a WebSocket to be created');
  }
  return socket;
}

describe('createConnection', () => {
  let sockets: MockWebSocket[];
  let webSocketMock: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    sockets = [];

    webSocketMock = jest.fn((url: string) => {
      const socket: MockWebSocket = {
        url,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: jest.fn(),
        readyState: 1,
      };
      sockets.push(socket);
      return socket;
    });

    // @ts-expect-error -- test WebSocket mock
    global.WebSocket = webSocketMock;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    // @ts-expect-error -- cleanup test global
    delete global.WebSocket;
  });

  it('disconnect during async ticket refresh must not reconnect', async () => {
    const refresh = createDeferred<string>();
    const onRefreshTicket = jest.fn(() => refresh.promise);

    const connection = createConnection({
      websocketUrl: 'ws://localhost:9999/stream',
      ticket: 'old-ticket',
      onEvent: jest.fn(),
      onConnected: jest.fn(),
      onDisconnected: jest.fn(),
      onRefreshTicket,
    });

    connection.connect();
    expect(webSocketMock).toHaveBeenCalledTimes(1);

    emitClose(sockets[0], { code: 1008, reason: 'unauthorized' });
    expect(onRefreshTicket).toHaveBeenCalledTimes(1);

    connection.disconnect();
    refresh.resolve('new-ticket');
    await Promise.resolve();
    await Promise.resolve();

    connection.destroy();

    expect(webSocketMock).toHaveBeenCalledTimes(1);
  });

  it('backs off and stops when every connection sends an event and then an auth close', async () => {
    const onRefreshTicket = jest.fn(async () => 'next-ticket');
    const onReconnectExhaustionChange = jest.fn();
    const connection = createConnection({
      websocketUrl: 'ws://localhost:9999/stream',
      ticket: 'first-ticket',
      onEvent: jest.fn(),
      onConnected: jest.fn(),
      onDisconnected: jest.fn(),
      onRefreshTicket,
      onReconnectExhaustionChange,
    });
    const cycle = () => {
      const socket = requireLastSocket(sockets);
      socket.onmessage?.({
        data: JSON.stringify({
          eventId: 1,
          sessionId: 'agent_1',
          streamEventType: 'kilocode',
          timestamp: '2026-01-01T00:00:00Z',
          data: {},
        }),
      } as MessageEvent);
      emitClose(socket, { code: 1008 });
    };

    connection.connect();
    cycle();
    await jest.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);

    // The second auth close waits for the backoff instead of refreshing at once.
    cycle();
    await jest.advanceTimersByTimeAsync(0);
    expect(onRefreshTicket).toHaveBeenCalledTimes(1);

    for (let index = 0; index < 20; index += 1) {
      const before = sockets.length;
      await jest.advanceTimersByTimeAsync(60_000);
      if (sockets.length === before) break;
      cycle();
    }
    expect(onReconnectExhaustionChange).toHaveBeenLastCalledWith(true);
    expect(onRefreshTicket.mock.calls.length).toBeLessThanOrEqual(10);
    connection.destroy();
  });

  it('refreshes an expiring ticket before opening the websocket', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const onRefreshTicket = jest.fn().mockResolvedValue({
      ticket: 'new-ticket',
      expiresAt: nowSeconds + 60,
    });

    const connection = createConnection({
      websocketUrl: 'ws://localhost:9999/stream',
      ticket: {
        ticket: 'old-ticket',
        expiresAt: nowSeconds + 5,
      },
      onEvent: jest.fn(),
      onConnected: jest.fn(),
      onDisconnected: jest.fn(),
      onRefreshTicket,
    });

    connection.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    expect(webSocketMock).toHaveBeenCalledTimes(1);
    expect(sockets[0]?.url).toContain('ticket=new-ticket');
    expect(sockets[0]?.url).not.toContain('ticket=old-ticket');

    connection.destroy();
  });

  it('treats ambiguous 1006 as a reconnectable transport failure', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const onRefreshTicket = jest.fn().mockResolvedValue('new-ticket');

    const connection = createConnection({
      websocketUrl: 'ws://localhost:9999/stream',
      ticket: 'old-ticket',
      onEvent: jest.fn(),
      onConnected: jest.fn(),
      onDisconnected: jest.fn(),
      onRefreshTicket,
    });

    connection.connect();

    const firstSocket = sockets[0];
    if (firstSocket === undefined) {
      throw new Error('Expected initial WebSocket');
    }
    emitClose(firstSocket, { code: 1006, reason: '' });

    expect(onRefreshTicket).not.toHaveBeenCalled();
    expect(webSocketMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(500);

    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    expect(webSocketMock).toHaveBeenCalledTimes(2);
    expect(sockets[1]?.url).toContain('ticket=new-ticket');
    expect(sockets[1]?.url).not.toContain('ticket=old-ticket');

    connection.destroy();
  });

  it('manual connect() must cancel pending reconnect timer', () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);

    const connection = createConnection({
      websocketUrl: 'ws://localhost:9999/stream',
      ticket: 'test-ticket',
      onEvent: jest.fn(),
      onConnected: jest.fn(),
      onDisconnected: jest.fn(),
    });

    connection.connect();
    expect(webSocketMock).toHaveBeenCalledTimes(1);

    emitClose(sockets[0], { code: 1006, reason: 'network' });

    connection.connect();
    expect(webSocketMock).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(500);

    connection.destroy();

    expect(webSocketMock).toHaveBeenCalledTimes(2);
  });

  it.each(['auth service unavailable', 'ticket reissued'])(
    'keeps reconnecting after repeated 1006 closes mentioning %j',
    async reason => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const onRefreshTicket = jest.fn().mockResolvedValue('fresh-ticket');
      const onReconnectExhaustionChange = jest.fn();

      const connection = createConnection({
        websocketUrl: 'ws://localhost:9999/stream',
        ticket: 'test-ticket',
        onEvent: jest.fn(),
        onConnected: jest.fn(),
        onDisconnected: jest.fn(),
        onRefreshTicket,
        onReconnectExhaustionChange,
      });

      connection.connect();
      expect(webSocketMock).toHaveBeenCalledTimes(1);

      const backoffMs = [500, 1000, 2000];
      for (const [index, delay] of backoffMs.entries()) {
        emitClose(requireLastSocket(sockets), { code: 1006, reason });
        await jest.advanceTimersByTimeAsync(delay);

        expect(webSocketMock).toHaveBeenCalledTimes(index + 2);
        expect(sockets[index + 1]?.url).toContain('ticket=fresh-ticket');
      }

      expect(onReconnectExhaustionChange).not.toHaveBeenCalledWith(true);

      connection.destroy();
    }
  );

  it('treats a 1006 close naming an explicit rejection as an auth failure', async () => {
    const onRefreshTicket = jest.fn().mockResolvedValue('new-ticket');

    const connection = createConnection({
      websocketUrl: 'ws://localhost:9999/stream',
      ticket: 'old-ticket',
      onEvent: jest.fn(),
      onConnected: jest.fn(),
      onDisconnected: jest.fn(),
      onRefreshTicket,
    });

    connection.connect();
    emitClose(requireLastSocket(sockets), { code: 1006, reason: '401 Unauthorized' });

    expect(onRefreshTicket).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    await Promise.resolve();

    expect(webSocketMock).toHaveBeenCalledTimes(2);
    expect(sockets[1]?.url).toContain('ticket=new-ticket');

    connection.destroy();
  });

  it('retries the ticket refresh instead of opening with the ticket it could not replace', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const onRefreshTicket = jest.fn(() => Promise.resolve('fresh-ticket'));
    onRefreshTicket.mockRejectedValueOnce(new Error('Unauthorized'));

    const connection = createConnection({
      websocketUrl: 'ws://localhost:9999/stream',
      ticket: 'old-ticket',
      onEvent: jest.fn(),
      onConnected: jest.fn(),
      onDisconnected: jest.fn(),
      onRefreshTicket,
    });

    connection.connect();
    expect(webSocketMock).toHaveBeenCalledTimes(1);

    emitClose(requireLastSocket(sockets), { code: 1006, reason: '' });
    await jest.advanceTimersByTimeAsync(500);

    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    // The refused refresh does not reconnect with the ticket it could not replace.
    expect(webSocketMock).toHaveBeenCalledTimes(1);

    // The retry opens with the ticket a fresh refresh minted.
    await jest.advanceTimersByTimeAsync(1_000);
    expect(onRefreshTicket).toHaveBeenCalledTimes(2);
    expect(webSocketMock).toHaveBeenCalledTimes(2);
    expect(sockets[1]?.url).toContain('ticket=fresh-ticket');
    expect(sockets[1]?.url).not.toContain('ticket=old-ticket');

    connection.destroy();
  });
});
