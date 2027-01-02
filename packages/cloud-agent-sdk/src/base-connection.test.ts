import {
  createBaseConnection,
  DEFAULT_STALENESS_TIMEOUT_MS,
  type BaseConnectionConfig,
  type ConnectionLifecycleHooks,
} from './base-connection';

type MockWebSocket = {
  url: string;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close: jest.Mock;
  send: jest.Mock;
  readyState: number;
};

let sockets: MockWebSocket[];
let webSocketMock: jest.Mock;

// Test-specific lifecycle hooks that use EventTarget mocks instead of browser globals
let mockDocument: EventTarget & { visibilityState: string };
let mockWindow: EventTarget;

function createTestLifecycleHooks(): ConnectionLifecycleHooks {
  return {
    onVisibilityChange: (onResume, onHidden) => {
      const handler = () => {
        if (mockDocument.visibilityState === 'hidden') {
          onHidden();
        } else {
          onResume();
        }
      };
      mockDocument.addEventListener('visibilitychange', handler);
      return () => mockDocument.removeEventListener('visibilitychange', handler);
    },
    onPageshow: handler => {
      const wrapped = (e: Event) => {
        const persisted = (e as PageTransitionEvent).persisted;
        handler({ persisted });
      };
      mockWindow.addEventListener('pageshow', wrapped);
      return () => mockWindow.removeEventListener('pageshow', wrapped);
    },
    onOnline: handler => {
      mockWindow.addEventListener('online', handler);
      return () => mockWindow.removeEventListener('online', handler);
    },
  };
}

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
      send: jest.fn(),
      readyState: 1, // WebSocket.OPEN
    };
    sockets.push(socket);
    return socket;
  });

  // @ts-expect-error -- test WebSocket mock
  global.WebSocket = webSocketMock;
  (global.WebSocket as unknown as Record<string, number>).OPEN = 1;
  (global.WebSocket as unknown as Record<string, number>).CLOSED = 3;
  (global.WebSocket as unknown as Record<string, number>).CONNECTING = 0;

  mockDocument = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  mockWindow = new EventTarget();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  // @ts-expect-error -- cleanup test global
  delete global.WebSocket;
});

function createTestConnection(overrides: Partial<BaseConnectionConfig> = {}) {
  const onConnected = jest.fn();
  const onReconnected = jest.fn();
  const onDisconnected = jest.fn();
  const onEvent = jest.fn();
  const onUnexpectedDisconnect = jest.fn();

  const config: BaseConnectionConfig = {
    buildUrl: () => 'ws://localhost:9999/test',
    parseMessage: (data: unknown) => {
      if (typeof data === 'string') {
        return { type: 'event' as const, payload: data };
      }
      return null;
    },
    onEvent,
    onConnected,
    onDisconnected,
    onReconnected,
    onUnexpectedDisconnect,
    lifecycleHooks: createTestLifecycleHooks(),
    ...overrides,
  };

  const connection = createBaseConnection(config);
  return {
    connection,
    onConnected,
    onReconnected,
    onDisconnected,
    onEvent,
    onUnexpectedDisconnect,
  };
}

function connectSocket(socketIndex = 0): void {
  sockets[socketIndex].onmessage?.({ data: 'connected-msg' } as MessageEvent);
}

function closeSocket(socketIndex: number, code = 1006): void {
  sockets[socketIndex].onclose?.({ code, reason: '', wasClean: false } as CloseEvent);
}

function simulateVisibilityChange(state: 'visible' | 'hidden'): void {
  mockDocument.visibilityState = state;
  mockDocument.dispatchEvent(new Event('visibilitychange'));
}

function simulatePageshow(persisted: boolean): void {
  const event = new Event('pageshow');
  Object.defineProperty(event, 'persisted', { value: persisted });
  mockWindow.dispatchEvent(event);
}

it('drops an oversized inbound frame before parsing and reports it', () => {
  const parseMessage = jest.fn(() => null);
  const onError = jest.fn();
  const { connection, onEvent } = createTestConnection({ parseMessage, onError });
  connection.connect();
  sockets[0].onmessage?.({ data: 'x'.repeat(16 * 1024 * 1024 + 1) } as MessageEvent);
  expect(parseMessage).not.toHaveBeenCalled();
  expect(onEvent).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('Inbound message exceeded the size limit');
  connection.destroy();
});

describe('createBaseConnection – stale WebSocket recovery', () => {
  describe('visibility change', () => {
    it('reconnects with reset attempts when tab becomes visible and WS is dead', () => {
      const { connection } = createTestConnection();
      connection.connect();
      connectSocket(0);

      sockets[0].readyState = 3; // WebSocket.CLOSED

      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');

      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('reconnects if no server message within timeout when tab becomes visible with open WS', () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');

      expect(sockets).toHaveLength(1);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      expect(sockets[0].close).toHaveBeenCalled();
      expect(onDisconnected).toHaveBeenCalled();
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('anchors staleness clock to the new socket after reconnect', () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);

      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS + 1000);

      // Force a reconnect via socket close + minimal backoff.
      // With Math.random()=0, backoff for attempt 0 = 500ms.
      closeSocket(0);
      jest.advanceTimersByTime(500);

      // New socket created — connectInternal resets lastMessageTime to Date.now()
      expect(sockets).toHaveLength(2);

      // Tab becomes visible immediately after new socket is created.
      // Without the lastMessageTime reset, the old socket's stale timestamp
      // would cause a spurious staleness-timeout reconnect here.
      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);
      expect(sockets).toHaveLength(2);
      expect(onDisconnected).toHaveBeenCalledTimes(1); // only from the first close

      connection.destroy();
    });

    it('skips staleness check when a message was received recently', () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      expect(sockets).toHaveLength(1);
      expect(onDisconnected).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('cancels staleness timeout if a server message arrives before deadline', () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');

      sockets[0].onmessage?.({ data: 'server-reply' } as MessageEvent);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      expect(sockets).toHaveLength(1);
      expect(onDisconnected).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('clears staleness timeout when tab is hidden', () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      simulateVisibilityChange('visible');

      simulateVisibilityChange('hidden');

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      expect(sockets).toHaveLength(1);
      expect(onDisconnected).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('reconnects immediately on resume when hidden for the full staleness window (zombie socket)', async () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      simulateVisibilityChange('hidden');
      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      // Socket still reports OPEN (zombie) — resume should reconnect without
      // waiting for another full staleness window.
      simulateVisibilityChange('visible');

      // No advanceTimersByTime here — reconnect should happen right away
      // (refreshAndConnect resolves on a microtask when no refreshAuth is configured).
      await Promise.resolve();
      await Promise.resolve();

      expect(sockets[0].close).toHaveBeenCalled();
      expect(onDisconnected).toHaveBeenCalled();
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('preserves the passive staleness wait when hidden only briefly', () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      simulateVisibilityChange('hidden');
      jest.advanceTimersByTime(5000);
      simulateVisibilityChange('visible');

      expect(sockets).toHaveLength(1);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      expect(sockets[0].close).toHaveBeenCalled();
      expect(onDisconnected).toHaveBeenCalled();
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });
  });

  describe('BFCache (pageshow)', () => {
    it('force-closes WS and reconnects on pageshow with persisted=true', () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      simulatePageshow(true);

      expect(sockets[0].close).toHaveBeenCalled();
      expect(onDisconnected).toHaveBeenCalled();
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('does nothing on pageshow with persisted=false', () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      simulatePageshow(false);

      expect(sockets[0].close).not.toHaveBeenCalled();
      expect(onDisconnected).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(1);

      connection.destroy();
    });
  });

  describe('online event', () => {
    it('resets attempts and reconnects when online fires while disconnected', () => {
      const { connection } = createTestConnection();
      connection.connect();
      closeSocket(0);

      const socketsBeforeOnline = sockets.length;
      mockWindow.dispatchEvent(new Event('online'));

      expect(sockets.length).toBeGreaterThan(socketsBeforeOnline);

      connection.destroy();
    });

    it('does nothing when online fires while already connected', () => {
      const { connection, onDisconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      mockWindow.dispatchEvent(new Event('online'));

      expect(sockets).toHaveLength(1);
      expect(onDisconnected).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('notifies route replacement when online replaces an open socket before first inbound data', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const onReplacingConnection = jest.fn();
      const { connection } = createTestConnection({ refreshAuth, onReplacingConnection });
      connection.connect();

      mockWindow.dispatchEvent(new Event('online'));
      await Promise.resolve();
      await Promise.resolve();

      expect(onReplacingConnection).toHaveBeenCalledTimes(1);
      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(2);
      connection.destroy();
    });

    it('keeps one socket when online fires while the first socket is still connecting', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const onReplacingConnection = jest.fn();
      const { connection, onConnected } = createTestConnection({
        refreshAuth,
        onReplacingConnection,
      });
      connection.connect();

      // Socket 1 is still CONNECTING (readyState 0) when the first NetInfo
      // `unknown → online` report arrives. handleOnline schedules a reconnect,
      // which awaits refreshAuth before opening a replacement socket.
      sockets[0].readyState = 0; // WebSocket.CONNECTING
      mockWindow.dispatchEvent(new Event('online'));

      // During the async refreshAuth gap, socket 1 finishes its handshake and
      // receives its first inbound message (connected becomes true).
      sockets[0].readyState = 1; // WebSocket.OPEN
      connectSocket(0);

      await Promise.resolve();
      await Promise.resolve();

      // The refresh completed, but the re-validation in refreshAndConnect saw
      // that socket 1 established during the gap and left it alone — one socket
      // per open, no duplicate `/stream` socket.
      expect(sockets).toHaveLength(1);
      expect(onConnected).toHaveBeenCalledTimes(1);
      expect(onReplacingConnection).not.toHaveBeenCalled();
      expect(sockets[0].close).not.toHaveBeenCalled();
      expect(refreshAuth).toHaveBeenCalledTimes(1);

      connection.destroy();
    });

    it('joins one resume that arrives through both the visibility and online triggers', async () => {
      // The first refresh stays pending while the other resume triggers fire.
      let releaseRefresh!: () => void;
      const pendingRefresh = new Promise<void>(resolve => {
        releaseRefresh = resolve;
      });
      const refreshAuth = jest.fn(() => pendingRefresh);
      const onReplacingConnection = jest.fn();
      const { connection } = createTestConnection({ refreshAuth, onReplacingConnection });
      connection.connect();

      // Socket 1 is still CONNECTING when the resume triggers fire.
      sockets[0].readyState = 0; // WebSocket.CONNECTING

      // A backgrounded tab that comes back also reports `online`: the visibility
      // resume and the NetInfo report are two triggers of one resume.
      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');
      mockWindow.dispatchEvent(new Event('online'));

      // The online trigger joins the refresh the visibility resume started
      // instead of minting a second ticket for the same resume.
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);

      releaseRefresh();
      await Promise.resolve();
      await Promise.resolve();

      // One resume costs one refresh and one replacement socket.
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(2);
      // Socket 1 is the only socket the replacement actually supersedes, so the
      // joined trigger adds no second route-loss report.
      expect(onReplacingConnection).toHaveBeenCalledTimes(1);

      connection.destroy();
    });

    it('leaves a stuck refresh so a later trigger can recover, and an explicit retry always can', async () => {
      // The first refresh never settles: a mobile auth call on a dead link.
      let releaseFirstRefresh!: () => void;
      const stuckRefresh = new Promise<void>(resolve => {
        releaseFirstRefresh = resolve;
      });
      const refreshAuth = jest
        .fn()
        .mockImplementationOnce(() => stuckRefresh)
        .mockImplementation(() => Promise.resolve());
      const { connection } = createTestConnection({ refreshAuth });
      connection.connect();

      sockets[0].readyState = 0; // WebSocket.CONNECTING
      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');
      expect(refreshAuth).toHaveBeenCalledTimes(1);

      // Past the join window a later trigger starts a fresh attempt instead of
      // waiting forever on the one that never settled.
      jest.advanceTimersByTime(20_000);
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(2);
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);

      // An explicit retry is the immediate escape, with no wait at all.
      connection.retryReconnect();
      expect(refreshAuth).toHaveBeenCalledTimes(3);

      releaseFirstRefresh();
      connection.destroy();
    });

    it('does not let an abandoned refresh release the gate a newer attempt owns', async () => {
      let releaseFirstRefresh!: () => void;
      const stuckRefresh = new Promise<void>(resolve => {
        releaseFirstRefresh = resolve;
      });
      let releaseSecondRefresh!: () => void;
      const secondRefresh = new Promise<void>(resolve => {
        releaseSecondRefresh = resolve;
      });
      const refreshAuth = jest.fn(() => stuckRefresh);
      const { connection } = createTestConnection({ refreshAuth });
      connection.connect();

      // The initial connect opened a socket that stays CONNECTING.
      sockets[0].readyState = 0;
      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');
      expect(refreshAuth).toHaveBeenCalledTimes(1);

      // Abandon the first attempt and start a second that is still in flight.
      refreshAuth.mockImplementationOnce(() => secondRefresh);
      jest.advanceTimersByTime(20_000);
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(2);

      // The abandoned attempt settling must not open the gate: a reconnect
      // timer firing now would open a socket with the ticket attempt 2 is
      // still replacing.
      releaseFirstRefresh();
      await Promise.resolve();
      await Promise.resolve();
      // Freeze the backoff jitter so the reconnect timer is guaranteed to fire
      // inside the advance below; otherwise this test could pass without the
      // timer ever running.
      jest.spyOn(Math, 'random').mockReturnValue(0);
      closeSocket(0);
      jest.advanceTimersByTime(500);
      expect(sockets).toHaveLength(1);

      releaseSecondRefresh();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });
  });

  describe('reconnect attempts reset after exhaustion', () => {
    function exhaustReconnectAttempts(startSocketIndex: number) {
      jest.spyOn(Math, 'random').mockReturnValue(0);

      for (let i = 0; i < 8; i++) {
        const idx = startSocketIndex + i;
        closeSocket(idx);
        jest.advanceTimersByTime(60_000);
      }
    }

    it('visibilitychange to visible resets counter and reconnects after exhausting retries', () => {
      const { connection } = createTestConnection();
      connection.connect();

      exhaustReconnectAttempts(0);

      const socketsAfterExhaustion = sockets.length;

      closeSocket(sockets.length - 1);
      jest.advanceTimersByTime(60_000);

      expect(sockets.length).toBe(socketsAfterExhaustion);

      sockets[sockets.length - 1].readyState = 3; // WebSocket.CLOSED
      simulateVisibilityChange('visible');

      expect(sockets.length).toBe(socketsAfterExhaustion + 1);

      connection.destroy();
    });

    it('online event resets counter and reconnects after exhausting retries', () => {
      const { connection } = createTestConnection();
      connection.connect();

      exhaustReconnectAttempts(0);

      const socketsAfterExhaustion = sockets.length;

      closeSocket(sockets.length - 1);
      jest.advanceTimersByTime(60_000);

      expect(sockets.length).toBe(socketsAfterExhaustion);

      mockWindow.dispatchEvent(new Event('online'));

      expect(sockets.length).toBe(socketsAfterExhaustion + 1);

      connection.destroy();
    });
  });

  describe('reconnect exhaustion signal', () => {
    function exhaustWithCap(onReconnectExhaustionChange: jest.Mock) {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const { connection } = createTestConnection({
        maxReconnectAttempts: 2,
        onReconnectExhaustionChange,
      });
      connection.connect();

      closeSocket(0);
      jest.advanceTimersByTime(60_000);
      closeSocket(1);
      jest.advanceTimersByTime(60_000);
      closeSocket(2);

      return connection;
    }

    it('fires true exactly once at the cap', () => {
      const onReconnectExhaustionChange = jest.fn();
      const connection = exhaustWithCap(onReconnectExhaustionChange);

      expect(onReconnectExhaustionChange).toHaveBeenCalledTimes(1);
      expect(onReconnectExhaustionChange).toHaveBeenCalledWith(true);

      connection.destroy();
    });

    it('retryReconnect fires false and reconnects', () => {
      const onReconnectExhaustionChange = jest.fn();
      const connection = exhaustWithCap(onReconnectExhaustionChange);
      const socketsAfterExhaustion = sockets.length;

      connection.retryReconnect();

      expect(onReconnectExhaustionChange).toHaveBeenLastCalledWith(false);
      expect(sockets.length).toBe(socketsAfterExhaustion + 1);

      connection.destroy();
    });

    it('online event after exhaustion fires false and reconnects', () => {
      const onReconnectExhaustionChange = jest.fn();
      const connection = exhaustWithCap(onReconnectExhaustionChange);
      const socketsAfterExhaustion = sockets.length;

      sockets[sockets.length - 1].readyState = 3; // WebSocket.CLOSED
      mockWindow.dispatchEvent(new Event('online'));

      expect(onReconnectExhaustionChange).toHaveBeenLastCalledWith(false);
      expect(sockets.length).toBe(socketsAfterExhaustion + 1);

      connection.destroy();
    });

    it('a message on the recovery socket keeps exhaustion cleared', () => {
      const onReconnectExhaustionChange = jest.fn();
      const connection = exhaustWithCap(onReconnectExhaustionChange);

      connection.retryReconnect();
      connectSocket(sockets.length - 1);

      expect(onReconnectExhaustionChange).toHaveBeenLastCalledWith(false);
      expect(onReconnectExhaustionChange).toHaveBeenCalledTimes(2);

      connection.destroy();
    });

    it('ignores a late message from a replaced socket', () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const onReconnectExhaustionChange = jest.fn();
      const { connection, onEvent, onReconnected } = createTestConnection({
        maxReconnectAttempts: 2,
        onReconnectExhaustionChange,
      });
      connection.connect();
      connectSocket(0);

      closeSocket(0);
      jest.advanceTimersByTime(60_000);
      closeSocket(1);
      jest.advanceTimersByTime(60_000);
      closeSocket(2);

      expect(onReconnectExhaustionChange).toHaveBeenCalledWith(true);
      const socketsAfterExhaustion = sockets.length;
      onEvent.mockClear();
      onReconnected.mockClear();

      // The socket replaced two reconnects ago delivers a late message.
      sockets[0].onmessage?.({ data: 'late-msg' } as MessageEvent);

      expect(onEvent).not.toHaveBeenCalled();
      expect(onReconnected).not.toHaveBeenCalled();
      expect(onReconnectExhaustionChange).toHaveBeenCalledTimes(1);
      expect(sockets.length).toBe(socketsAfterExhaustion);

      connection.destroy();
    });

    it('connect() while exhausted fires false', () => {
      const onReconnectExhaustionChange = jest.fn();
      const connection = exhaustWithCap(onReconnectExhaustionChange);

      connection.connect();

      expect(onReconnectExhaustionChange).toHaveBeenLastCalledWith(false);

      connection.destroy();
    });

    it('reaches the cap for a live session whose reconnects all go through refreshAndConnect', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const onReconnectExhaustionChange = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        shouldRefreshAuthBeforeConnect: () => true,
        maxReconnectAttempts: 2,
        onReconnectExhaustionChange,
      });

      connection.connect();
      await Promise.resolve();
      await Promise.resolve();
      connectSocket(0);

      // Live session loses its server. Every reconnect now goes through
      // refreshAndConnect because shouldRefreshAuthBeforeConnect is true.
      closeSocket(0);
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      await Promise.resolve();

      closeSocket(1);
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      await Promise.resolve();

      closeSocket(2);

      expect(onReconnectExhaustionChange).toHaveBeenCalledTimes(1);
      expect(onReconnectExhaustionChange).toHaveBeenCalledWith(true);

      // The attempt counter now accumulates through refreshAndConnect, so the
      // socket count grows past the cap attempt (2).
      expect(sockets.length).toBeGreaterThan(2);

      // A recovery path resets the counter and fires false.
      connection.retryReconnect();
      await Promise.resolve();
      await Promise.resolve();

      expect(onReconnectExhaustionChange).toHaveBeenLastCalledWith(false);

      connection.destroy();
    });
  });

  describe('onReconnected vs onConnected', () => {
    it('fires onConnected on first successful connection', () => {
      const { connection, onConnected, onReconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      expect(onConnected).toHaveBeenCalledTimes(1);
      expect(onReconnected).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('fires onReconnected on subsequent connections after disconnect', () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);

      const { connection, onConnected, onReconnected } = createTestConnection();
      connection.connect();
      connectSocket(0);

      expect(onConnected).toHaveBeenCalledTimes(1);

      closeSocket(0);
      jest.advanceTimersByTime(60_000);

      connectSocket(1);

      expect(onConnected).toHaveBeenCalledTimes(1);
      expect(onReconnected).toHaveBeenCalledTimes(1);

      connection.destroy();
    });
  });

  describe('proactive auth refresh on reconnect', () => {
    it('assimilates a custom thenable returned by refreshAuth', async () => {
      const thenable = {
        then(resolve: () => void) {
          resolve();
          return undefined;
        },
      } as unknown as Promise<void>;
      const refreshAuth = jest.fn(() => thenable);
      const { connection, onConnected } = createTestConnection({
        refreshAuth,
        shouldRefreshAuthBeforeConnect: () => true,
      });
      connection.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(1);
      connectSocket(0);
      expect(onConnected).toHaveBeenCalledTimes(1);
      connection.destroy();
    });

    it.each([
      { label: 'an auth failure close code', code: 1008, reason: '' },
      { label: 'a session auth rejection close code', code: 4001, reason: '' },
      {
        label: 'an explicit unauthorized rejection reason',
        code: 1006,
        reason: '401 Unauthorized',
      },
    ])('detects $label as an auth failure by default', async ({ code, reason }) => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const { connection } = createTestConnection({ refreshAuth });
      connection.connect();
      connectSocket(0);

      sockets[0].onclose?.({ code, reason } as CloseEvent);
      await Promise.resolve();
      await Promise.resolve();

      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(2);
      connection.destroy();
    });

    it('lets a custom isAuthFailure predicate override the default auth-close detection', () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const isAuthFailure = jest.fn(() => false);
      const { connection, onUnexpectedDisconnect } = createTestConnection({
        refreshAuth,
        isAuthFailure,
      });
      connection.connect();
      connectSocket(0);

      closeSocket(0, 1008);

      expect(isAuthFailure).toHaveBeenCalledTimes(1);
      expect(refreshAuth).not.toHaveBeenCalled();
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);
      connection.destroy();
    });

    it('notifies replacement before refreshing after an authenticated socket closes for auth failure', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const onReplacingConnection = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        onReplacingConnection,
        isAuthFailure: event => event.code === 4001 || event.code === 1008,
      });
      connection.connect();
      connectSocket(0);

      closeSocket(0, 4001);

      expect(onReplacingConnection).toHaveBeenCalledTimes(1);
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('notifies route loss when the refreshed socket also closes for auth failure', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const onReplacingConnection = jest.fn();
      const onReconnectExhaustionChange = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        onReplacingConnection,
        onReconnectExhaustionChange,
        isAuthFailure: event => event.code === 4001 || event.code === 1008,
      });
      connection.connect();
      connectSocket(0);
      closeSocket(0, 4001);
      await Promise.resolve();
      await Promise.resolve();

      expect(sockets).toHaveLength(2);
      closeSocket(1, 4001);

      expect(onReplacingConnection).toHaveBeenCalledTimes(2);
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(onReconnectExhaustionChange).toHaveBeenCalledTimes(1);
      expect(onReconnectExhaustionChange).toHaveBeenCalledWith(true);
      jest.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(2);
      connection.destroy();
    });

    it('force-replaces an open socket after refreshing auth', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const onReplacingConnection = jest.fn();
      const { connection, onDisconnected } = createTestConnection({
        refreshAuth,
        onReplacingConnection,
      });
      connection.connect();
      connectSocket(0);

      connection.reconnectWithRefreshedAuth?.();

      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(onReplacingConnection).toHaveBeenCalledTimes(1);
      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(onDisconnected).toHaveBeenCalledTimes(1);

      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('replaces the socket in notify, close, disconnect, refresh order', async () => {
      const order: string[] = [];
      const refreshAuth = jest.fn(() => {
        order.push('refreshAuth');
        return Promise.resolve();
      });
      const { connection } = createTestConnection({
        refreshAuth,
        onReplacingConnection: () => order.push('onReplacingConnection'),
        onDisconnected: () => order.push('onDisconnected'),
      });
      connection.connect();
      connectSocket(0);
      sockets[0].close.mockImplementation(() => order.push('close'));

      connection.reconnectWithRefreshedAuth?.();

      expect(order).toEqual(['onReplacingConnection', 'close', 'onDisconnected', 'refreshAuth']);

      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('calls refreshAuth before reconnecting after staleness timeout', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const onReplacingConnection = jest.fn();
      const { connection } = createTestConnection({ refreshAuth, onReplacingConnection });
      connection.connect();
      connectSocket(0);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);
      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(onReplacingConnection).toHaveBeenCalledTimes(1);

      await Promise.resolve();
      await Promise.resolve();

      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('calls refreshAuth before reconnecting after BFCache restore', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const onReplacingConnection = jest.fn();
      const { connection } = createTestConnection({ refreshAuth, onReplacingConnection });
      connection.connect();
      connectSocket(0);

      simulatePageshow(true);

      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(onReplacingConnection).toHaveBeenCalledTimes(1);

      await Promise.resolve();
      await Promise.resolve();

      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('calls refreshAuth before reconnecting after online event while disconnected', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const { connection } = createTestConnection({ refreshAuth });
      connection.connect();
      closeSocket(0);

      jest.advanceTimersByTime(0);

      refreshAuth.mockClear();
      mockWindow.dispatchEvent(new Event('online'));

      expect(refreshAuth).toHaveBeenCalledTimes(1);

      await Promise.resolve();
      await Promise.resolve();

      const socketsAfter = sockets.length;
      expect(socketsAfter).toBeGreaterThan(1);

      connection.destroy();
    });

    it('keeps a socket that becomes healthy while a rejecting refresh is pending', async () => {
      let promoteRefresh = false;
      let rejectRefresh!: (error: Error) => void;
      const pendingRefresh = new Promise<void>((_resolve, reject) => {
        rejectRefresh = reject;
      });
      const refreshAuth = jest.fn(() => pendingRefresh);
      const onUnexpectedDisconnect = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        shouldRefreshAuthBeforeConnect: () => promoteRefresh,
        onUnexpectedDisconnect,
      });
      connection.connect();
      expect(sockets).toHaveLength(1);

      promoteRefresh = true;
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(1);

      // The socket finishes its handshake and delivers its first message while
      // the refresh is still pending.
      connectSocket(0);

      rejectRefresh(new Error('refresh failed'));
      await Promise.resolve();
      await Promise.resolve();

      // The healthy socket is the route the refresh was for: the rejection
      // reports no loss and opens no second socket.
      expect(onUnexpectedDisconnect).not.toHaveBeenCalled();
      expect(webSocketMock).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);

      connection.destroy();
    });

    it('keeps one pending reconnect when a close and a rejecting resume refresh both schedule', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      let rejectRefresh!: (error: Error) => void;
      const pendingRefresh = new Promise<void>((_resolve, reject) => {
        rejectRefresh = reject;
      });
      const refreshAuth = jest.fn(() => pendingRefresh);
      const onUnexpectedDisconnect = jest.fn();
      const { connection } = createTestConnection({ refreshAuth, onUnexpectedDisconnect });
      connection.connect();
      expect(webSocketMock).toHaveBeenCalledTimes(1);

      // A resume starts the refresh while the first socket has not delivered.
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(1);

      // The socket closes before the refresh settles, so the close handler
      // reports the loss and schedules the next attempt. The rejection must not
      // report it again or add a second timer.
      closeSocket(0, 1006);
      rejectRefresh(new Error('refresh failed'));
      await Promise.resolve();
      await Promise.resolve();

      await jest.advanceTimersByTimeAsync(5_000);
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);
      expect(webSocketMock).toHaveBeenCalledTimes(2);

      connection.destroy();
    });

    it('reschedules when the close timer fires before the refresh rejects', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      let rejectRefresh!: (error: Error) => void;
      const pendingRefresh = new Promise<void>((_resolve, reject) => {
        rejectRefresh = reject;
      });
      const refreshAuth = jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => pendingRefresh)
        .mockResolvedValueOnce(undefined);
      const onUnexpectedDisconnect = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        shouldRefreshAuthBeforeConnect: () => true,
        onUnexpectedDisconnect,
      });
      connection.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(webSocketMock).toHaveBeenCalledTimes(1);

      // The resume refresh starts while socket 0 is open but has not delivered.
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(2);

      // The close schedules the next attempt, and that timer fires while the
      // refresh still holds the pre-connect gate, so it opens no socket.
      closeSocket(0, 1006);
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(500);
      expect(webSocketMock).toHaveBeenCalledTimes(1);

      // The rejection must keep a retry because the close's timer is spent.
      rejectRefresh(new Error('refresh failed'));
      await Promise.resolve();
      await Promise.resolve();
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);

      // The retry refreshes and opens the next socket with the fresh auth.
      await jest.advanceTimersByTimeAsync(1_000);
      expect(refreshAuth).toHaveBeenCalledTimes(3);
      expect(webSocketMock).toHaveBeenCalledTimes(2);

      connection.destroy();
    });

    it('does not restart retries when a terminal auth failure stops the connection during a resume refresh', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      let rejectRefresh!: (error: Error) => void;
      const pendingRefresh = new Promise<void>((_resolve, reject) => {
        rejectRefresh = reject;
      });
      const refreshAuth = jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => pendingRefresh);
      const onReconnectExhaustionChange = jest.fn();
      const { connection, onUnexpectedDisconnect } = createTestConnection({
        refreshAuth,
        shouldRefreshAuthBeforeConnect: () => true,
        isAuthFailure: event => event.code === 4001,
        onReconnectExhaustionChange,
      });
      connection.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(1);
      connectSocket(0);

      // The authenticated socket closes for an auth failure, and its one
      // refresh opens socket 1 with the auth-refresh marker set.
      closeSocket(0, 4001);
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);

      // A resume starts a refresh while socket 1 is the pre-refresh socket.
      connection.retryReconnect();
      expect(refreshAuth).toHaveBeenCalledTimes(3);

      // Socket 1 then closes for auth after the one auth refresh was spent:
      // the close handler stops retrying and schedules nothing.
      closeSocket(1, 4001);
      expect(onReconnectExhaustionChange).toHaveBeenCalledTimes(1);
      expect(onReconnectExhaustionChange).toHaveBeenCalledWith(true);

      // The rejection must not restart the terminal stop by scheduling the
      // spent-timer retry: no further refresh and no socket.
      rejectRefresh(new Error('refresh failed'));
      await Promise.resolve();
      await Promise.resolve();
      expect(onUnexpectedDisconnect).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(refreshAuth).toHaveBeenCalledTimes(3);
      expect(webSocketMock).toHaveBeenCalledTimes(2);
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('reports no loss when a paused refresh rejects', async () => {
      let rejectRefresh!: (error: Error) => void;
      const pendingRefresh = new Promise<void>((_resolve, reject) => {
        rejectRefresh = reject;
      });
      const refreshAuth = jest.fn(() => pendingRefresh);
      const onUnexpectedDisconnect = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        lifecycleHooks: { ...createTestLifecycleHooks(), hiddenPauseDelayMs: 0 },
        onUnexpectedDisconnect,
      });
      connection.connect();
      closeSocket(0, 1006);
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);

      // With no socket, the resume refresh starts from a null baseline, so only
      // the paused state can stop its rejection from reporting the loss again.
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(1);

      simulateVisibilityChange('hidden');
      jest.advanceTimersByTime(1);
      rejectRefresh(new Error('refresh failed'));
      await Promise.resolve();
      await Promise.resolve();

      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);
      expect(webSocketMock).toHaveBeenCalledTimes(1);

      connection.destroy();
    });

    it('retries the refresh instead of connecting with the auth it could not replace', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      let refreshFails = false;
      const refreshAuth = jest.fn(() =>
        refreshFails ? Promise.reject(new Error('refresh failed')) : Promise.resolve()
      );
      const onUnexpectedDisconnect = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        shouldRefreshAuthBeforeConnect: () => true,
        onUnexpectedDisconnect,
      });
      connection.connect();
      await Promise.resolve();
      await Promise.resolve();
      connectSocket(0);

      refreshFails = true;
      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);
      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      expect(refreshAuth).toHaveBeenCalledTimes(2);

      await Promise.resolve();
      await Promise.resolve();

      // A failed refresh is a lost route, and no socket opens with the ticket
      // the refresh could not replace.
      expect(onUnexpectedDisconnect).toHaveBeenCalled();
      expect(sockets).toHaveLength(1);

      // The scheduled retry owns a fresh refresh, and its ticket opens the socket.
      refreshFails = false;
      await jest.advanceTimersByTimeAsync(5_000);
      expect(refreshAuth).toHaveBeenCalledTimes(3);
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('does not call refreshAuth when no refreshAuth is configured', () => {
      const { connection } = createTestConnection(); // no refreshAuth
      connection.connect();
      connectSocket(0);

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);
      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');

      jest.advanceTimersByTime(DEFAULT_STALENESS_TIMEOUT_MS);

      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('exhausts the reconnect budget when refreshAuth keeps failing after an auth close', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const refreshAuth = jest.fn(() => Promise.reject(new Error('refresh failed')));
      const onReconnectExhaustionChange = jest.fn();
      const { connection, onUnexpectedDisconnect } = createTestConnection({
        refreshAuth,
        onReconnectExhaustionChange,
        maxReconnectAttempts: 2,
        isAuthFailure: event => event.code === 4001 || event.code === 1008,
      });
      connection.connect();
      expect(sockets).toHaveLength(1);

      closeSocket(0, 4001);
      await Promise.resolve();
      await Promise.resolve();
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);
      jest.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(2);

      closeSocket(1, 4001);
      await Promise.resolve();
      await Promise.resolve();
      expect(refreshAuth).toHaveBeenCalledTimes(2);
      expect(sockets).toHaveLength(2);
      jest.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(3);

      closeSocket(2, 4001);
      await Promise.resolve();
      await Promise.resolve();
      expect(refreshAuth).toHaveBeenCalledTimes(3);
      expect(onReconnectExhaustionChange).toHaveBeenCalledTimes(1);
      expect(onReconnectExhaustionChange).toHaveBeenCalledWith(true);

      // Exhausted: no further retry or refresh after the cap.
      jest.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(3);
      expect(refreshAuth).toHaveBeenCalledTimes(3);
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(3);

      connection.destroy();
    });

    it('does not open a socket with the pre-refresh ticket while a pre-connect refresh is in flight', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      let releaseFirstRefresh!: () => void;
      const firstRefresh = new Promise<void>(resolve => {
        releaseFirstRefresh = resolve;
      });
      let releaseSecondRefresh!: () => void;
      const secondRefresh = new Promise<void>(resolve => {
        releaseSecondRefresh = resolve;
      });
      const refreshAuth = jest
        .fn()
        .mockImplementationOnce(() => firstRefresh)
        .mockImplementationOnce(() => secondRefresh)
        .mockImplementation(() => Promise.resolve());
      const onReplacingConnection = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        onReplacingConnection,
        shouldRefreshAuthBeforeConnect: () => true,
      });
      connection.connect();

      // Complete the first pre-connect refresh so a socket exists, then start
      // a second one whose completion stays pending for the whole window.
      releaseFirstRefresh();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(1);
      connectSocket(0);

      connection.retryReconnect();
      expect(refreshAuth).toHaveBeenCalledTimes(2);
      await Promise.resolve();

      // Socket 0 drops for a non-auth reason while the second refresh is in
      // flight, so the close handler arms the reconnect timer.
      closeSocket(0);
      expect(sockets).toHaveLength(1);
      jest.advanceTimersByTime(500);

      // The timer must not open a socket with the ticket that the in-flight
      // refresh is still replacing.
      expect(sockets).toHaveLength(1);

      // The refresh completes and opens exactly one socket with the new ticket.
      releaseSecondRefresh();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);
      expect(onReplacingConnection).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('joins one auth-close refresh when a resume trigger arrives while it is pending', async () => {
      let releaseRefresh!: () => void;
      const pendingRefresh = new Promise<void>(resolve => {
        releaseRefresh = resolve;
      });
      const refreshAuth = jest.fn(() => pendingRefresh);
      const onReplacingConnection = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        onReplacingConnection,
        isAuthFailure: event => event.code === 4001,
      });
      connection.connect();
      connectSocket(0);

      // The authenticated socket closes for an auth failure, and its refresh
      // stays pending for the whole window.
      closeSocket(0, 4001);
      expect(refreshAuth).toHaveBeenCalledTimes(1);

      // The NetInfo report joins that refresh instead of minting a second
      // ticket for a socket that is already gone.
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);

      releaseRefresh();
      await Promise.resolve();
      await Promise.resolve();

      // One refresh and one replacement socket for both triggers, and only the
      // auth close reports the route loss.
      expect(sockets).toHaveLength(2);
      expect(onReplacingConnection).toHaveBeenCalledTimes(1);
      expect(sockets[0].close).not.toHaveBeenCalled();
      expect(sockets[1].close).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('releases the pre-connect gate when an auth-close refresh never settles', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      jest.spyOn(console, 'error').mockImplementation(() => {});
      // The first refresh never settles: a mobile auth call on a dead link.
      let releaseFirstRefresh!: () => void;
      const stuckRefresh = new Promise<void>(resolve => {
        releaseFirstRefresh = resolve;
      });
      const refreshAuth = jest
        .fn()
        .mockImplementationOnce(() => stuckRefresh)
        .mockImplementation(() => Promise.resolve());
      const { connection } = createTestConnection({
        refreshAuth,
        maxReconnectAttempts: 20,
        isAuthFailure: event => event.code === 4001,
      });
      connection.connect();
      connectSocket(0);

      closeSocket(0, 4001);
      expect(refreshAuth).toHaveBeenCalledTimes(1);

      // Past the join window a later resume trigger starts a fresh attempt and
      // opens its socket while the stuck attempt is still pending.
      jest.advanceTimersByTime(20_000);
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(2);
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);

      // That fresh socket drops for a non-auth reason. The scheduled reconnect
      // must not be swallowed by the gate of the abandoned attempt.
      closeSocket(1, 1006);
      jest.advanceTimersByTime(500);
      expect(sockets).toHaveLength(3);

      releaseFirstRefresh();
      connection.destroy();
    });

    it('keeps the auth loop bound when an auth-classified close joins a pending resume refresh', async () => {
      let releaseRefresh!: () => void;
      const pendingRefresh = new Promise<void>(resolve => {
        releaseRefresh = resolve;
      });
      const refreshAuth = jest
        .fn()
        .mockImplementationOnce(() => Promise.resolve())
        .mockImplementation(() => pendingRefresh);
      const onReplacingConnection = jest.fn();
      const onReconnectExhaustionChange = jest.fn();
      const { connection } = createTestConnection({
        refreshAuth,
        onReplacingConnection,
        onReconnectExhaustionChange,
        shouldRefreshAuthBeforeConnect: () => true,
        isAuthFailure: event => event.code === 4001,
      });
      connection.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(1);
      connectSocket(0);

      // An explicit retry starts a resume refresh that stays pending.
      connection.retryReconnect();
      expect(refreshAuth).toHaveBeenCalledTimes(2);

      // The authenticated socket then closes for an auth failure and joins that
      // pending refresh instead of starting a third one.
      closeSocket(0, 4001);
      expect(refreshAuth).toHaveBeenCalledTimes(2);

      releaseRefresh();
      await Promise.resolve();
      await Promise.resolve();

      expect(sockets).toHaveLength(2);
      expect(onReplacingConnection).toHaveBeenCalledTimes(1);

      // The auth close spent the one refresh, so a second auth close stops
      // retrying instead of minting another ticket.
      closeSocket(1, 4001);
      expect(onReconnectExhaustionChange).toHaveBeenCalledTimes(1);
      expect(onReconnectExhaustionChange).toHaveBeenCalledWith(true);
      expect(refreshAuth).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(2);

      connection.destroy();
    });

    it('does not report a loss for an abandoned auth-close refresh that rejects later', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      // The first refresh never settles: a mobile auth call on a dead link.
      // This package's `lib` target predates `Promise.withResolvers`.
      let rejectStuckRefresh!: (err: Error) => void;
      const stuckRefresh = new Promise<void>((_resolve, reject) => {
        rejectStuckRefresh = reject;
      });
      const refreshAuth = jest
        .fn()
        .mockImplementationOnce(() => stuckRefresh)
        .mockImplementationOnce(() => Promise.reject(new Error('refresh failed')))
        .mockImplementation(() => Promise.resolve());
      const { connection, onUnexpectedDisconnect } = createTestConnection({
        refreshAuth,
        maxReconnectAttempts: 20,
        isAuthFailure: event => event.code === 4001,
      });
      connection.connect();
      connectSocket(0);

      closeSocket(0, 4001);
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(onUnexpectedDisconnect).not.toHaveBeenCalled();

      // Past the join window this resume trigger abandons the stuck auth-close
      // attempt and starts its own refresh, which rejects. A resume rejection
      // reports the loss and spends the retry on a fresh attempt instead of
      // opening with the ticket the refresh could not replace.
      jest.advanceTimersByTime(20_000);
      mockWindow.dispatchEvent(new Event('online'));
      expect(refreshAuth).toHaveBeenCalledTimes(2);
      await Promise.resolve();
      await Promise.resolve();
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);

      // The scheduled retry opens one socket from the newer attempt.
      await jest.advanceTimersByTimeAsync(500);
      expect(sockets).toHaveLength(2);

      // The abandoned attempt's own rejection is what must stay silent: a newer
      // attempt owns the connection and its retry budget now.
      rejectStuckRefresh(new Error('refresh failed'));
      await Promise.resolve();
      await Promise.resolve();
      expect(consoleError).toHaveBeenCalledWith(
        '[Connection] Failed to refresh auth:',
        expect.any(Error)
      );
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(2);

      // No socket from a retry the abandoned attempt must not schedule either.
      jest.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(2);
      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);

      // Two refreshes only: the stuck auth-close attempt, then the resume one.
      expect(refreshAuth).toHaveBeenCalledTimes(2);

      connection.destroy();
    });
  });

  describe('pause while hidden (hiddenPauseDelayMs)', () => {
    const PAUSE_DELAY_MS = 15_000;

    function createPausingConnection(overrides: Partial<BaseConnectionConfig> = {}) {
      return createTestConnection({
        lifecycleHooks: { ...createTestLifecycleHooks(), hiddenPauseDelayMs: PAUSE_DELAY_MS },
        ...overrides,
      });
    }

    it('keeps the socket open during the delay, then closes it', () => {
      const onReplacingConnection = jest.fn();
      const { connection, onDisconnected } = createPausingConnection({ onReplacingConnection });
      connection.connect();
      connectSocket(0);

      simulateVisibilityChange('hidden');
      jest.advanceTimersByTime(PAUSE_DELAY_MS - 1);
      expect(sockets[0].close).not.toHaveBeenCalled();
      expect(onDisconnected).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(onDisconnected).toHaveBeenCalledTimes(1);
      expect(onReplacingConnection).toHaveBeenCalledTimes(1);

      // A late close event from the paused socket schedules nothing.
      closeSocket(0);
      jest.advanceTimersByTime(10 * 60_000);
      expect(sockets).toHaveLength(1);

      connection.destroy();
    });

    it('does not replace a socket that drops while hidden, and refreshes no auth', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const { connection, onUnexpectedDisconnect } = createPausingConnection({
        refreshAuth,
        isAuthFailure: event => event.code === 4001,
      });
      connection.connect();
      connectSocket(0);

      simulateVisibilityChange('hidden');
      closeSocket(0, 4001);
      mockWindow.dispatchEvent(new Event('online'));
      connection.retryReconnect();
      await Promise.resolve();
      jest.advanceTimersByTime(10 * 60_000);

      expect(onUnexpectedDisconnect).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);
      expect(refreshAuth).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('reconnects with refreshed auth when visible again', async () => {
      const refreshAuth = jest.fn(() => Promise.resolve());
      const { connection, onReconnected } = createPausingConnection({ refreshAuth });
      connection.connect();
      connectSocket(0);

      simulateVisibilityChange('hidden');
      jest.advanceTimersByTime(PAUSE_DELAY_MS);
      simulateVisibilityChange('visible');
      await Promise.resolve();
      await Promise.resolve();

      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(2);
      connectSocket(1);
      expect(onReconnected).toHaveBeenCalledTimes(1);

      connection.destroy();
    });

    it('cancels the pause when visible again within the delay', () => {
      const { connection, onDisconnected } = createPausingConnection();
      connection.connect();
      connectSocket(0);

      simulateVisibilityChange('hidden');
      jest.advanceTimersByTime(PAUSE_DELAY_MS - 1);
      connectSocket(0);
      simulateVisibilityChange('visible');
      jest.advanceTimersByTime(PAUSE_DELAY_MS);

      expect(sockets).toHaveLength(1);
      expect(sockets[0].close).not.toHaveBeenCalled();
      expect(onDisconnected).not.toHaveBeenCalled();

      connection.destroy();
    });

    it('keeps reconnecting while hidden without the option', () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const { connection } = createTestConnection();
      connection.connect();
      connectSocket(0);

      simulateVisibilityChange('hidden');
      closeSocket(0);
      jest.advanceTimersByTime(500);

      expect(sockets).toHaveLength(2);

      connection.destroy();
    });
  });

  describe('listener lifecycle', () => {
    it('destroy() removes visibilitychange, pageshow, and online listeners', () => {
      const docRemoveSpy = jest.spyOn(mockDocument, 'removeEventListener');
      const winRemoveSpy = jest.spyOn(mockWindow, 'removeEventListener');

      const { connection } = createTestConnection();
      connection.connect();

      connection.destroy();

      const docRemovedEvents = docRemoveSpy.mock.calls.map(call => call[0]);
      const winRemovedEvents = winRemoveSpy.mock.calls.map(call => call[0]);

      expect(docRemovedEvents).toContain('visibilitychange');
      expect(winRemovedEvents).toContain('pageshow');
      expect(winRemovedEvents).toContain('online');
    });

    it('disconnect() removes visibilitychange, pageshow, and online listeners', () => {
      const docRemoveSpy = jest.spyOn(mockDocument, 'removeEventListener');
      const winRemoveSpy = jest.spyOn(mockWindow, 'removeEventListener');

      const { connection } = createTestConnection();
      connection.connect();

      connection.disconnect();

      const docRemovedEvents = docRemoveSpy.mock.calls.map(call => call[0]);
      const winRemovedEvents = winRemoveSpy.mock.calls.map(call => call[0]);

      expect(docRemovedEvents).toContain('visibilitychange');
      expect(winRemovedEvents).toContain('pageshow');
      expect(winRemovedEvents).toContain('online');
    });
  });

  describe('no lifecycle hooks (CLI-like environment)', () => {
    it('connects and receives messages without lifecycle hooks', () => {
      const { connection, onConnected, onEvent } = createTestConnection({
        lifecycleHooks: undefined,
      });
      connection.connect();
      connectSocket(0);

      expect(onConnected).toHaveBeenCalledTimes(1);
      expect(onEvent).toHaveBeenCalledWith('connected-msg');

      connection.destroy();
    });

    it('ignores visibility and online events when no lifecycle hooks are provided', () => {
      const { connection, onDisconnected } = createTestConnection({
        lifecycleHooks: undefined,
      });
      connection.connect();
      connectSocket(0);

      // These dispatch on mockDocument/mockWindow but should have no effect
      // since no lifecycle hooks are registered
      simulateVisibilityChange('hidden');
      simulateVisibilityChange('visible');
      simulatePageshow(true);
      mockWindow.dispatchEvent(new Event('online'));

      expect(sockets).toHaveLength(1);
      expect(onDisconnected).not.toHaveBeenCalled();

      connection.destroy();
    });
  });
});
