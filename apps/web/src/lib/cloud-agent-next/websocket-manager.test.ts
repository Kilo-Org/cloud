import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  createWebSocketManager,
  type ConnectionState,
  type WebSocketManagerConfig,
} from './websocket-manager';

class MockCloseEvent extends Event {
  code: number;
  reason: string;
  wasClean: boolean;

  constructor(type: string, init: { code: number; reason: string; wasClean: boolean }) {
    super(type);
    this.code = init.code;
    this.reason = init.reason;
    this.wasClean = init.wasClean;
  }
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];

  url: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readyState = 0;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  close() {
    this.readyState = 3;
  }

  simulateMessage(data: string) {
    if (this.onmessage === null) {
      throw new Error('MockWebSocket.simulateMessage called but onmessage handler is not set');
    }
    this.onmessage(new MessageEvent('message', { data }));
  }

  simulateClose(code: number, reason = '') {
    this.readyState = 3;
    this.onclose?.(new MockCloseEvent('close', { code, reason, wasClean: code === 1000 }));
  }

  static reset() {
    MockWebSocket.instances = [];
  }
}

const originalWebSocket = global.WebSocket;

beforeAll(() => {
  Object.defineProperty(global, 'WebSocket', {
    configurable: true,
    writable: true,
    value: MockWebSocket,
  });
});

afterAll(() => {
  Object.defineProperty(global, 'WebSocket', {
    configurable: true,
    writable: true,
    value: originalWebSocket,
  });
});

const mockRandom = jest.spyOn(Math, 'random');

function eventMessage(eventId: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    eventId,
    executionId: 'exec-123',
    sessionId: 'session-123',
    streamEventType: 'status',
    timestamp: new Date().toISOString(),
    data: {},
    ...overrides,
  });
}

function createConfig(overrides: Partial<WebSocketManagerConfig> = {}): WebSocketManagerConfig {
  let refreshed = 0;
  return {
    url: 'wss://example.com/stream?sessionId=test',
    ticket: 'old-ticket',
    onEvent: jest.fn(),
    onStateChange: jest.fn(),
    onRefreshTicket: jest.fn(async () => `refreshed-ticket-${++refreshed}`),
    ...overrides,
  };
}

function socketAt(index: number): MockWebSocket {
  const socket = MockWebSocket.instances[index];
  if (socket === undefined) {
    throw new Error(`Expected WebSocket at index ${index}`);
  }
  return socket;
}

function recordStates() {
  const reconnectAttempts: number[] = [];
  const onStateChange = jest.fn((state: ConnectionState) => {
    if (state.status === 'reconnecting') {
      reconnectAttempts.push(state.attempt);
    }
  });
  return { onStateChange, reconnectAttempts };
}

beforeEach(() => {
  MockWebSocket.reset();
  jest.useFakeTimers();
  mockRandom.mockReturnValue(0.5);
});

afterEach(() => {
  jest.useRealTimers();
  mockRandom.mockReset();
});

describe('cloud-agent-next websocket-manager', () => {
  it('mints a fresh ticket after a normal non-auth close and preserves fromId', async () => {
    const onRefreshTicket = jest.fn().mockResolvedValue('replacement-1');
    const onStateChange = jest.fn();
    const manager = createWebSocketManager(createConfig({ onRefreshTicket, onStateChange }));

    manager.connect();
    expect(new URL(socketAt(0).url).searchParams.get('ticket')).toBe('old-ticket');

    socketAt(0).simulateMessage(eventMessage(2269));
    socketAt(0).simulateClose(1001, 'Going away');

    expect(onRefreshTicket).not.toHaveBeenCalled();
    expect(onStateChange).toHaveBeenCalledWith({
      status: 'reconnecting',
      lastEventId: 2269,
      attempt: 1,
    });
    expect(MockWebSocket.instances).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1000);

    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    expect(onStateChange).toHaveBeenCalledWith({ status: 'refreshing_ticket' });
    expect(MockWebSocket.instances).toHaveLength(2);
    const second = new URL(socketAt(1).url);
    expect(second.searchParams.get('ticket')).toBe('replacement-1');
    expect(second.searchParams.get('fromId')).toBe('2269');
  });

  it('uses a fresh single-use ticket for every upgrade and preserves the replay cursor', async () => {
    const onRefreshTicket = jest
      .fn()
      .mockResolvedValueOnce('replacement-1')
      .mockResolvedValueOnce('replacement-2')
      .mockRejectedValue(new Error('Revoked'));
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));
    manager.connect();
    socketAt(0).simulateMessage(eventMessage(2269));
    socketAt(0).simulateClose(1000);
    await jest.advanceTimersByTimeAsync(1000);
    const second = new URL(socketAt(1).url);
    expect(second.searchParams.get('ticket')).toBe('replacement-1');
    expect(second.searchParams.get('fromId')).toBe('2269');
    socketAt(1).simulateClose(1006);
    await jest.advanceTimersByTimeAsync(2000);
    const third = new URL(socketAt(2).url);
    expect(third.searchParams.get('ticket')).toBe('replacement-2');
    expect(third.searchParams.get('fromId')).toBe('2269');
    socketAt(2).simulateClose(1006);
    await jest.advanceTimersByTimeAsync(6000);
    expect(MockWebSocket.instances).toHaveLength(3);
    expect(onRefreshTicket).toHaveBeenCalledTimes(3);
    expect(manager.getState()).toMatchObject({ status: 'error', retryable: false });
  });

  it('never reuses a spent ticket across repeated stable disconnects or manual reconnects', async () => {
    let minted = 0;
    const onRefreshTicket = jest.fn(async () => `replacement-${++minted}`);
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));

    manager.connect();
    expect(new URL(socketAt(0).url).searchParams.get('ticket')).toBe('old-ticket');

    socketAt(0).simulateMessage(eventMessage(825));
    await jest.advanceTimersByTimeAsync(35_000);
    socketAt(0).simulateClose(1000, '');
    await jest.advanceTimersByTimeAsync(1000);

    socketAt(1).simulateMessage(eventMessage(826));
    await jest.advanceTimersByTimeAsync(35_000);
    socketAt(1).simulateClose(1000, '');
    await jest.advanceTimersByTimeAsync(1000);

    manager.disconnect();
    manager.connect();
    await jest.advanceTimersByTimeAsync(0);

    const tickets = MockWebSocket.instances.map(ws => new URL(ws.url).searchParams.get('ticket'));
    expect(tickets).toEqual(['old-ticket', 'replacement-1', 'replacement-2', 'replacement-3']);
    expect(new Set(tickets).size).toBe(4);
    expect(new URL(socketAt(1).url).searchParams.get('fromId')).toBe('825');
    expect(new URL(socketAt(2).url).searchParams.get('fromId')).toBe('826');
  });

  it('retries a transient single-use ticket refresh before giving up', async () => {
    const onRefreshTicket = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Transient'), { retryable: true }))
      .mockResolvedValue('replacement-1');
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));
    manager.connect();
    socketAt(0).simulateMessage(eventMessage(2269));
    socketAt(0).simulateClose(1000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(onRefreshTicket).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(500);
    expect(onRefreshTicket).toHaveBeenCalledTimes(2);
    expect(MockWebSocket.instances).toHaveLength(2);
    const retried = new URL(socketAt(1).url);
    expect(retried.searchParams.get('ticket')).toBe('replacement-1');
    expect(retried.searchParams.get('fromId')).toBe('2269');
  });

  it('honors retryAfterMs on a transient ticket refresh before retrying', async () => {
    const onRefreshTicket = jest
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Cooldown'), { retryable: true, retryAfterMs: 4_000 })
      )
      .mockResolvedValue('replacement-after-cooldown');
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));

    manager.connect();
    socketAt(0).simulateMessage(eventMessage(2269));
    socketAt(0).simulateClose(1000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(onRefreshTicket).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(3_999);
    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1);
    expect(onRefreshTicket).toHaveBeenCalledTimes(2);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(new URL(socketAt(1).url).searchParams.get('ticket')).toBe('replacement-after-cooldown');
  });

  it('cancels a pending ticket-refresh cooldown cleanly on disconnect without further retries', async () => {
    const onRefreshTicket = jest
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Cooldown'), { retryable: true, retryAfterMs: 10_000 })
      )
      .mockResolvedValue('should-not-be-used');
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));

    manager.connect();
    socketAt(0).simulateMessage(eventMessage(2269));
    socketAt(0).simulateClose(1000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(onRefreshTicket).toHaveBeenCalledTimes(1);

    manager.disconnect();
    await jest.advanceTimersByTimeAsync(20_000);

    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(manager.getState()).toEqual({ status: 'disconnected' });
  });

  it('gives up after three retryable single-use ticket refreshes', async () => {
    const onRefreshTicket = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('Transient'), { retryable: true }));
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));

    manager.connect();
    socketAt(0).simulateMessage(eventMessage(2269));
    socketAt(0).simulateClose(1000);
    await jest.advanceTimersByTimeAsync(2_500);

    expect(onRefreshTicket).toHaveBeenCalledTimes(3);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(manager.getState()).toEqual({
      status: 'error',
      error: 'Failed to refresh authentication ticket',
      retryable: false,
      code: 'ticket_refresh_failed',
    });
  });

  it('fails a permanent single-use ticket refresh at once without retrying', async () => {
    const onRefreshTicket = jest.fn().mockRejectedValue(new Error('Refused'));
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));
    manager.connect();
    socketAt(0).simulateMessage(eventMessage(2269));
    socketAt(0).simulateClose(1000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(manager.getState()).toMatchObject({ status: 'error', retryable: false });

    await jest.advanceTimersByTimeAsync(5000);
    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    expect(manager.getState()).toMatchObject({ code: 'ticket_refresh_failed' });
  });

  it('mints a fresh single-use ticket after a 1006 close with no reason', async () => {
    const onRefreshTicket = jest.fn().mockResolvedValue('replacement-1');
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));

    manager.connect();
    expect(new URL(socketAt(0).url).searchParams.get('ticket')).toBe('old-ticket');

    socketAt(0).simulateMessage(eventMessage(2269));
    socketAt(0).simulateClose(1006, '');
    await jest.advanceTimersByTimeAsync(1000);

    expect(onRefreshTicket).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(2);
    const reconnected = new URL(socketAt(1).url);
    expect(reconnected.searchParams.get('ticket')).toBe('replacement-1');
    expect(reconnected.searchParams.get('fromId')).toBe('2269');
  });

  it('stops at the attempt cap when every single-use handshake is refused', async () => {
    let minted = 0;
    const onRefreshTicket = jest.fn(async () => `replacement-${++minted}`);
    const manager = createWebSocketManager(createConfig({ onRefreshTicket }));

    manager.connect();
    const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
    for (const delay of delays) {
      socketAt(MockWebSocket.instances.length - 1).simulateClose(1006, '');
      await jest.advanceTimersByTimeAsync(delay);
    }

    expect(onRefreshTicket).toHaveBeenCalledTimes(8);
    expect(MockWebSocket.instances).toHaveLength(9);
    expect(new URL(socketAt(8).url).searchParams.get('ticket')).toBe('replacement-8');

    socketAt(8).simulateClose(1006, '');
    expect(manager.getState()).toEqual({
      status: 'error',
      error: 'Max reconnection attempts exceeded',
      retryable: false,
      code: 'handshake_exhausted',
    });

    await jest.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances).toHaveLength(9);
  });

  it('transitions to connected without executionId when event omits it', () => {
    const onStateChange = jest.fn();
    const onEvent = jest.fn();
    const manager = createWebSocketManager(createConfig({ onStateChange, onEvent }));

    manager.connect();

    const ws = MockWebSocket.instances[0];
    if (ws === undefined) {
      throw new Error('Expected initial WebSocket');
    }

    const { executionId, ...eventWithoutExecId } = JSON.parse(eventMessage(1));
    void executionId;
    ws.simulateMessage(JSON.stringify(eventWithoutExecId));

    expect(onStateChange).toHaveBeenCalledWith({ status: 'connected' });
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it('transitions to connected with executionId when event includes it', () => {
    const onStateChange = jest.fn();
    const manager = createWebSocketManager(createConfig({ onStateChange }));

    manager.connect();

    const ws = MockWebSocket.instances[0];
    if (ws === undefined) {
      throw new Error('Expected initial WebSocket');
    }

    ws.simulateMessage(eventMessage(1));

    expect(onStateChange).toHaveBeenCalledWith({ status: 'connected', executionId: 'exec-123' });
  });

  it('catches synchronous onEvent errors and continues delivering subsequent frames', () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const onEvent = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new TypeError('malformed event');
      })
      .mockImplementation(() => {});
    const manager = createWebSocketManager(createConfig({ onEvent }));

    manager.connect();
    const ws = socketAt(0);

    expect(() => ws.simulateMessage(eventMessage(1))).not.toThrow();
    expect(() => ws.simulateMessage(eventMessage(2))).not.toThrow();

    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('escalates the reconnect delay on repeated closes', async () => {
    const { onStateChange, reconnectAttempts } = recordStates();
    const manager = createWebSocketManager(createConfig({ onStateChange }));

    manager.connect();

    socketAt(0).simulateClose(1011, 'Host shutting down');
    expect(reconnectAttempts).toEqual([1]);

    await jest.advanceTimersByTimeAsync(999);
    expect(MockWebSocket.instances).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(2);

    socketAt(1).simulateClose(1011, 'Host shutting down');
    expect(reconnectAttempts).toEqual([1, 2]);

    await jest.advanceTimersByTimeAsync(1999);
    expect(MockWebSocket.instances).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(3);

    socketAt(2).simulateClose(1011, 'Host shutting down');
    expect(reconnectAttempts).toEqual([1, 2, 3]);

    await jest.advanceTimersByTimeAsync(3999);
    expect(MockWebSocket.instances).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(4);
  });

  it('stops retrying after the maximum number of attempts', async () => {
    const { onStateChange } = recordStates();
    const manager = createWebSocketManager(createConfig({ onStateChange }));

    manager.connect();

    const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
    for (const delay of delays) {
      socketAt(MockWebSocket.instances.length - 1).simulateClose(1011, 'Host shutting down');
      await jest.advanceTimersByTimeAsync(delay);
    }
    socketAt(8).simulateClose(1011, 'Host shutting down');

    expect(onStateChange).toHaveBeenCalledWith({
      status: 'error',
      error: 'Max reconnection attempts exceeded',
      retryable: false,
      code: 'handshake_exhausted',
    });

    const socketCount = MockWebSocket.instances.length;
    await jest.advanceTimersByTimeAsync(60000);
    expect(MockWebSocket.instances).toHaveLength(socketCount);
  });

  it('resets the reconnect budget after a stable connection', async () => {
    const { onStateChange, reconnectAttempts } = recordStates();
    const manager = createWebSocketManager(createConfig({ onStateChange }));

    manager.connect();

    socketAt(0).simulateClose(1011, 'Host shutting down');
    await jest.advanceTimersByTimeAsync(1000);

    socketAt(1).simulateClose(1011, 'Host shutting down');
    await jest.advanceTimersByTimeAsync(2000);

    socketAt(2).simulateMessage(eventMessage(3));
    await jest.advanceTimersByTimeAsync(6000);
    socketAt(2).simulateMessage(eventMessage(4));
    await jest.advanceTimersByTimeAsync(4000);
    socketAt(2).simulateClose(1011, 'Host shutting down');

    expect(reconnectAttempts).toEqual([1, 2, 1]);
  });

  it('keeps the escalation when a socket closes without delivering a frame', async () => {
    const { onStateChange, reconnectAttempts } = recordStates();
    const manager = createWebSocketManager(createConfig({ onStateChange }));

    manager.connect();

    socketAt(0).simulateClose(1011, 'Host shutting down');
    await jest.advanceTimersByTimeAsync(1000);

    await jest.advanceTimersByTimeAsync(30000);
    socketAt(1).simulateClose(1011, 'Host shutting down');

    expect(reconnectAttempts).toEqual([1, 2]);
  });

  it('keeps the escalation when a socket closes before the stability window', async () => {
    const { onStateChange, reconnectAttempts } = recordStates();
    const manager = createWebSocketManager(createConfig({ onStateChange }));

    manager.connect();

    socketAt(0).simulateClose(1011, 'Host shutting down');
    await jest.advanceTimersByTimeAsync(1000);

    socketAt(1).simulateMessage(eventMessage(4));
    await jest.advanceTimersByTimeAsync(9999);
    socketAt(1).simulateClose(1011, 'Host shutting down');

    expect(reconnectAttempts).toEqual([1, 2]);
  });
});

describe('legacy cloud-agent websocket modules', () => {
  it('does not keep the superseded cloud-agent websocket implementation', () => {
    expect(existsSync(join(__dirname, '../cloud-agent/websocket-manager.ts'))).toBe(false);
    expect(existsSync(join(__dirname, '../cloud-agent/event-normalizer.ts'))).toBe(false);
  });
});
