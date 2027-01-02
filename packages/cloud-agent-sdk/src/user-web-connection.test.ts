import { VIEWER_KEEPALIVE_NONCE, VIEWER_PING_FRAME } from '@kilocode/session-ingest-contracts';
import { createCliLiveTransport } from './cli-live-transport';
import { kiloSessionIdSchema } from './schemas';
import { stubTextPart, stubUserMessage } from './test-helpers';
import type { ChatEvent } from './normalizer';
import { configureCloudAgentSdkRuntime, resetCloudAgentSdkRuntime } from './runtime';
import {
  CommandDeliveredError,
  createUserWebConnection,
  UserWebCommandError,
  VIEWER_PING_INTERVAL_MS,
  VIEWER_PONG_TIMEOUT_MS,
} from './user-web-connection';

const WS_URL = 'wss://localhost:9999/api/user/web';

type MockWebSocket = {
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close: jest.Mock;
  send: jest.Mock;
  readyState: number;
};

let sockets: MockWebSocket[];
let webSocketConstructor: jest.Mock;

beforeEach(() => {
  sockets = [];
  webSocketConstructor = jest.fn(() => {
    const ws: MockWebSocket = {
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      close: jest.fn(() => {
        ws.readyState = 3;
      }),
      send: jest.fn(),
      readyState: 0,
    };
    sockets.push(ws);
    return ws;
  });
  // @ts-expect-error minimal WebSocket mock
  global.WebSocket = webSocketConstructor;
  (global.WebSocket as unknown as Record<string, number>).OPEN = 1;
  (global.WebSocket as unknown as Record<string, number>).CONNECTING = 0;
  let nextId = 0;
  configureCloudAgentSdkRuntime({ randomUUID: () => `uuid-${++nextId}` });
});

afterEach(() => {
  resetCloudAgentSdkRuntime();
  // @ts-expect-error cleanup global mock
  delete global.WebSocket;
  jest.restoreAllMocks();
});

function open(ws = sockets.at(-1)): void {
  if (ws) ws.readyState = 1;
  ws?.onopen?.({} as Event);
}

function inbound(msg: Record<string, unknown>, ws = sockets.at(-1)): void {
  ws?.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
}

function createDeferred<T>() {
  let resolvePromise: ((value: T) => void) | null = null;
  let rejectPromise: ((reason: Error) => void) | null = null;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve(value: T) {
      if (!resolvePromise) throw new Error('Deferred promise was not initialized');
      resolvePromise(value);
    },
    reject(reason: Error) {
      if (!rejectPromise) throw new Error('Deferred promise was not initialized');
      rejectPromise(reason);
    },
  };
}

describe('createUserWebConnection', () => {
  it('decodes a child transcript invalidation on the parent socket and refreshes the open child', async () => {
    jest.useFakeTimers();
    const parent = kiloSessionIdSchema.parse(`ses_${'1'.repeat(26)}`);
    const child = kiloSessionIdSchema.parse(`ses_${'2'.repeat(26)}`);
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const events: ChatEvent[] = [];
    const childPart = stubTextPart({ id: 'omitted', sessionID: child, messageID: 'child-message' });
    const fetchSnapshotPage = jest.fn(async (id: typeof parent) => ({
      kind: 'success' as const,
      info: { id },
      messages:
        id === child
          ? [
              {
                info: stubUserMessage({ id: childPart.messageID, sessionID: child }),
                parts: [childPart],
              },
            ]
          : [],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    const transport = createCliLiveTransport({
      kiloSessionId: parent,
      userWebConnection: client,
      fetchSnapshotPage,
    })({ onChatEvent: event => events.push(event), onServiceEvent: jest.fn() });
    try {
      transport.connect();
      open();
      await Promise.resolve();
      const childFrame = { type: 'event', sessionId: child, parentSessionId: parent };
      inbound({
        ...childFrame,
        event: 'message.updated',
        data: { info: stubUserMessage({ id: childPart.messageID, sessionID: child }) },
      });
      expect(events.map(event => event.type)).toEqual(['message.updated']);
      inbound({ ...childFrame, event: 'session.transcript.invalidate', data: null });
      await jest.advanceTimersByTimeAsync(5000);
      expect(fetchSnapshotPage.mock.calls.map(([id]) => id)).toEqual([parent, child]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'message.part.updated',
          part: expect.objectContaining({ id: childPart.id }),
        })
      );
      const socket = sockets[0];
      expect(sockets).toHaveLength(1);
      const subscriptions = socket.send.mock.calls
        .map(([raw]: [string]) => JSON.parse(raw))
        .filter(message => message.type === 'subscribe');
      expect(subscriptions).toEqual([{ type: 'subscribe', sessionId: parent }]);
    } finally {
      transport.destroy();
      client.destroy();
      jest.useRealTimers();
    }
  });

  it('retains a global connection until its final release and can be retained again', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });

    const releaseA = client.retain();
    const releaseB = client.retain();
    open();

    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    releaseA();
    expect(sockets[0].close).not.toHaveBeenCalled();
    releaseB();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);

    const releaseC = client.retain();
    expect(webSocketConstructor).toHaveBeenCalledTimes(2);
    releaseC();
    client.destroy();
  });

  it('does not retain the connection for listeners alone', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });

    client.onSystemEvent(jest.fn());
    client.onCliEvent('ses-1', jest.fn());
    client.onReconnect(jest.fn());
    client.onSessionEvent('session.created', jest.fn());

    expect(webSocketConstructor).not.toHaveBeenCalled();
    client.destroy();
  });

  it('uses one stable logical viewer id per instance and safely appends query parameters', () => {
    const client = createUserWebConnection({
      websocketUrl: `${WS_URL}?source=web`,
      getAuthToken: () => 'token with spaces',
    });
    const release = client.retain();

    expect(webSocketConstructor).toHaveBeenCalledWith(
      `${WS_URL}?source=web&ticket=token+with+spaces&connectionId=uuid-1`
    );
    release();

    const secondRelease = client.retain();
    expect(webSocketConstructor).toHaveBeenLastCalledWith(
      `${WS_URL}?source=web&ticket=token+with+spaces&connectionId=uuid-1`
    );
    secondRelease();

    const other = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const otherRelease = other.retain();
    expect(webSocketConstructor).toHaveBeenLastCalledWith(
      `${WS_URL}?ticket=token&connectionId=uuid-2`
    );
    otherRelease();
    client.destroy();
    other.destroy();
  });

  it('pings while globally retained without a session subscription and matching pong keeps it alive', () => {
    jest.useFakeTimers();
    try {
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
      const release = client.retain();
      open();

      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS);
      expect(sockets[0].send).toHaveBeenCalledWith(VIEWER_PING_FRAME);

      inbound({ type: 'pong', nonce: VIEWER_KEEPALIVE_NONCE });
      jest.advanceTimersByTime(VIEWER_PONG_TIMEOUT_MS);
      expect(sockets).toHaveLength(1);

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('defers viewer pings during active inbound traffic and sends static keepalive frames', () => {
    jest.useFakeTimers();
    try {
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
      const release = client.retain();
      open();

      jest.advanceTimersByTime(10_000);
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
      jest.advanceTimersByTime(10_000);
      expect(sockets[0].send).not.toHaveBeenCalled();

      jest.advanceTimersByTime(10_000);
      const pingCalls = sockets[0].send.mock.calls.filter(call =>
        String(call[0]).includes('"type":"ping"')
      );
      expect(pingCalls).toHaveLength(1);
      expect(pingCalls[0][0]).toBe(VIEWER_PING_FRAME);
      expect(JSON.parse(pingCalls[0][0] as string)).toEqual({
        type: 'ping',
        nonce: VIEWER_KEEPALIVE_NONCE,
      });

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps pong internal rather than routing it as a system or session event', () => {
    jest.useFakeTimers();
    try {
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
      const systemListener = jest.fn();
      const sessionListener = jest.fn();
      client.onSystemEvent(systemListener);
      client.onSessionEvent('session.updated', sessionListener);
      const release = client.retain();
      open();

      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS);
      inbound({ type: 'pong', nonce: VIEWER_KEEPALIVE_NONCE });

      expect(systemListener).not.toHaveBeenCalled();
      expect(sessionListener).not.toHaveBeenCalled();
      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('replaces an unresponsive retained socket with refreshed auth and restores subscriptions', async () => {
    jest.useFakeTimers();
    try {
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce('old-token')
        .mockResolvedValue('new-token');
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      const release = client.subscribeToCliSession('ses-1');
      open();

      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS);
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
      inbound({ type: 'pong', nonce: 'wrong-nonce' });
      jest.advanceTimersByTime(VIEWER_PONG_TIMEOUT_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).toHaveBeenLastCalledWith(
        `${WS_URL}?ticket=new-token&connectionId=uuid-1`
      );
      open(sockets[1]);
      expect(sockets[1].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
      );

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('promptly rejects an in-flight command on auth-close refresh and restores subscriptions', async () => {
    const getAuthToken = jest.fn().mockReturnValueOnce('old-token').mockResolvedValue('new-token');
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
    const release = client.subscribeToCliSession('ses-1');
    open();
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    const command = client.sendCommand('ses-1', 'send_message', { ok: true });
    await Promise.resolve();

    sockets[0].onclose?.({ code: 4001 } as CloseEvent);
    await Promise.resolve();
    await Promise.resolve();

    await expect(command).rejects.toThrow('Connection lost during reconnect');
    expect(getAuthToken).toHaveBeenCalledTimes(2);
    open(sockets[1]);
    expect(sockets[1].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
    );
    release();
    client.destroy();
  });

  it('releases command-only ownership when auth-close invalidates its socket', async () => {
    const getAuthToken = jest.fn().mockReturnValueOnce('old-token').mockResolvedValue('new-token');
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
    const command = client.sendCommand('ses-1', 'send_message', { ok: true });
    open();
    await Promise.resolve();

    sockets[0].onclose?.({ code: 4001 } as CloseEvent);
    await expect(command).rejects.toThrow('Connection lost during reconnect');
    await Promise.resolve();
    await Promise.resolve();

    expect(getAuthToken).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    client.destroy();
  });

  it('promptly rejects an in-flight command when ping timeout replaces its retained socket', async () => {
    jest.useFakeTimers();
    try {
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken: jest.fn().mockReturnValueOnce('old-token').mockResolvedValue('new-token'),
      });
      const release = client.subscribeToCliSession('ses-1');
      open();

      jest.advanceTimersByTime(10_000);
      const command = client.sendCommand('ses-1', 'send_message', { ok: true });
      await Promise.resolve();
      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();

      await expect(command).rejects.toThrow('Connection lost during reconnect');
      open(sockets[1]);
      expect(sockets[1].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
      );
      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('releases a command-scoped lifetime when ping timeout replaces its socket', async () => {
    jest.useFakeTimers();
    try {
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce('old-token')
        .mockResolvedValue('new-token');
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      const command = client.sendCommand('ses-1', 'send_message', { ok: true });
      open();
      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS);
      await Promise.resolve();

      jest.advanceTimersByTime(VIEWER_PONG_TIMEOUT_MS);
      await expect(command).rejects.toThrow('Connection lost during reconnect');
      await Promise.resolve();
      await Promise.resolve();

      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);
      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS + VIEWER_PONG_TIMEOUT_MS);
      expect(sockets).toHaveLength(1);
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects a command sent before first inbound data when online replaces the open socket', async () => {
    const onlineHandler: { current: (() => void) | null } = { current: null };
    const getAuthToken = jest.fn().mockReturnValueOnce('old-token').mockResolvedValue('new-token');
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken,
      lifecycleHooks: {
        onOnline: handler => {
          onlineHandler.current = handler;
          return jest.fn();
        },
      },
    });
    const release = client.subscribeToCliSession('ses-1');
    open();
    const command = client.sendCommand('ses-1', 'send_message', { ok: true });
    await Promise.resolve();
    const handleOnline = onlineHandler.current;
    if (!handleOnline) throw new Error('Expected online lifecycle handler');

    handleOnline();
    await Promise.resolve();
    await Promise.resolve();

    await expect(command).rejects.toThrow('Connection lost during reconnect');
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    open(sockets[1]);
    expect(sockets[1].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
    );
    release();
    client.destroy();
  });

  it('rejects an in-flight command on a second terminal auth-close', async () => {
    const getAuthToken = jest.fn().mockReturnValueOnce('old-token').mockResolvedValue('new-token');
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
    const release = client.subscribeToCliSession('ses-1');
    open();
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    sockets[0].onclose?.({ code: 4001 } as CloseEvent);
    await Promise.resolve();
    await Promise.resolve();
    open(sockets[1]);
    const command = client.sendCommand('ses-1', 'send_message', { ok: true });
    await Promise.resolve();

    sockets[1].onclose?.({ code: 4001 } as CloseEvent);

    await expect(command).rejects.toThrow('Connection lost during reconnect');
    expect(getAuthToken).toHaveBeenCalledTimes(2);
    release();
    client.destroy();
  });

  it('promptly rejects an in-flight command when lifecycle recovery replaces its retained socket', async () => {
    const lifecycleHandler: { current: ((event: { persisted: boolean }) => void) | null } = {
      current: null,
    };
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken: jest.fn().mockReturnValueOnce('old-token').mockResolvedValue('new-token'),
      lifecycleHooks: {
        onPageshow: handler => {
          lifecycleHandler.current = handler;
          return jest.fn();
        },
      },
    });
    const release = client.subscribeToCliSession('ses-1');
    open();
    const command = client.sendCommand('ses-1', 'send_message', { ok: true });
    await Promise.resolve();

    const handlePageshow = lifecycleHandler.current;
    if (!handlePageshow) throw new Error('Expected pageshow lifecycle handler');
    handlePageshow({ persisted: true });
    await Promise.resolve();
    await Promise.resolve();

    await expect(command).rejects.toThrow('Connection lost during reconnect');
    open(sockets[1]);
    expect(sockets[1].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
    );
    release();
    client.destroy();
  });

  it('closes the socket, stops pings and mints no ticket while hidden past hiddenPauseDelayMs', async () => {
    jest.useFakeTimers();
    try {
      const visibility: { resume: (() => void) | null; hide: (() => void) | null } = {
        resume: null,
        hide: null,
      };
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce('old-token')
        .mockResolvedValue('new-token');
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        lifecycleHooks: {
          hiddenPauseDelayMs: 15_000,
          onVisibilityChange: (onResume, onHidden) => {
            visibility.resume = onResume;
            visibility.hide = onHidden;
            return jest.fn();
          },
        },
      });
      const release = client.subscribeToCliSession('ses-1');
      open();
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
      expect(client.isConnected()).toBe(true);

      visibility.hide?.();
      jest.advanceTimersByTime(15_000);
      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(client.isConnected()).toBe(false);

      sockets[0].onclose?.({ code: 1006 } as CloseEvent);
      const sendsAfterPause = sockets[0].send.mock.calls.length;
      jest.advanceTimersByTime(10 * VIEWER_PING_INTERVAL_MS);
      await Promise.resolve();
      expect(sockets).toHaveLength(1);
      expect(sockets[0].send).toHaveBeenCalledTimes(sendsAfterPause);
      expect(getAuthToken).toHaveBeenCalledTimes(1);

      visibility.resume?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(sockets).toHaveLength(2);
      open(sockets[1]);
      expect(sockets[1].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
      );
      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('promptly rejects an in-flight command when its socket unexpectedly disconnects', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const release = client.subscribeToCliSession('ses-1');
    open();
    const command = client.sendCommand('ses-1', 'send_message', { ok: true });
    let rejectionMessage: string | null = null;
    void command.catch(error => {
      rejectionMessage = error instanceof Error ? error.message : String(error);
    });
    await Promise.resolve();

    sockets[0].onclose?.({ code: 1006 } as CloseEvent);
    await Promise.resolve();

    expect(rejectionMessage).toBe('Connection lost during reconnect');
    release();
    client.destroy();
  });

  it('stops liveness probes after destroy', () => {
    jest.useFakeTimers();
    try {
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
      client.retain();
      open();
      client.destroy();

      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS + VIEWER_PONG_TIMEOUT_MS);
      expect(sockets[0].send).not.toHaveBeenCalledWith(expect.stringContaining('"type":"ping"'));
      expect(sockets).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops liveness probes after final release', () => {
    jest.useFakeTimers();
    try {
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
      const release = client.retain();
      open();
      release();

      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS + VIEWER_PONG_TIMEOUT_MS);
      expect(sockets[0].send).not.toHaveBeenCalledWith(expect.stringContaining('"type":"ping"'));
      expect(sockets).toHaveLength(1);
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('uses one socket for multiple consumers', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });

    client.retain();
    client.retain();

    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    expect(webSocketConstructor).toHaveBeenCalledWith(`${WS_URL}?ticket=token&connectionId=uuid-1`);
    client.destroy();
  });

  it('deduplicates async auth and socket startup for concurrent retain calls', async () => {
    const auth = createDeferred<string>();
    const getAuthToken = jest.fn(() => auth.promise);
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });

    client.retain();
    client.retain();
    client.retain();

    expect(getAuthToken).toHaveBeenCalledTimes(1);
    expect(webSocketConstructor).not.toHaveBeenCalled();

    auth.resolve('async-token');
    await Promise.resolve();
    await Promise.resolve();

    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    expect(webSocketConstructor).toHaveBeenCalledWith(
      `${WS_URL}?ticket=async-token&connectionId=uuid-1`
    );
    client.destroy();
  });

  it('shares one pending startup across provider, hooks, transport, and commands', async () => {
    const auth = createDeferred<string>();
    const getAuthToken = jest.fn(() => auth.promise);
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });

    client.retain();
    const release = client.subscribeToCliSession('ses-1');
    const command = client.sendCommand('ses-1', 'send_message', { ok: true });

    expect(getAuthToken).toHaveBeenCalledTimes(1);
    expect(webSocketConstructor).not.toHaveBeenCalled();

    auth.resolve('shared-token');
    await Promise.resolve();
    await Promise.resolve();

    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    open();
    await Promise.resolve();

    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
    );
    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'command',
        id: 'uuid-2',
        command: 'send_message',
        sessionId: 'ses-1',
        data: { ok: true },
      })
    );

    inbound({ type: 'response', id: 'uuid-2', result: { done: true } });
    await expect(command).resolves.toEqual({ done: true });
    release();
    client.destroy();
  });

  it('retries transient initial auth failure while a retain remains active', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const onError = jest.fn();
      const getAuthToken = jest
        .fn()
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockResolvedValueOnce('recovered-token');
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken, onError });
      const release = client.retain();

      await Promise.resolve();
      await Promise.resolve();
      expect(webSocketConstructor).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith('Failed to get auth token');

      jest.advanceTimersByTime(500);
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=recovered-token&connectionId=uuid-1`
      );
      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('recovers on the last allowed initial auth attempt', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const getAuthToken = jest
        .fn()
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockResolvedValueOnce('eventual-token');
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      const release = client.retain();

      for (let attempt = 0; attempt < 7; attempt += 1) {
        await Promise.resolve();
        await Promise.resolve();
        // Step to the retry delay only. A single 60s jump would fire the 30s
        // pre-socket deadline before the pending rejection's microtask could
        // clear it, abandoning the attempt this loop is counting.
        jest.advanceTimersByTime(Math.min(30_000, 1_000 * 2 ** attempt) / 2);
      }
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(8);
      expect(client.isReconnectExhausted()).toBe(false);
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=eventual-token&connectionId=uuid-1`
      );
      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('publishes exhaustion once token acquisition uses up its bounded retries', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const onError = jest.fn();
      const listener = jest.fn();
      const getAuthToken = jest.fn(() => Promise.reject(new Error('token unavailable')));
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        maxReconnectAttempts: 2,
        onError,
      });
      client.onReconnectExhaustionChange(listener);
      const release = client.retain();

      await Promise.resolve();
      await Promise.resolve();
      expect(client.isReconnectExhausted()).toBe(false);
      expect(onError).toHaveBeenCalledWith('Failed to get auth token');

      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(true);
      expect(client.isReconnectExhausted()).toBe(true);
      expect(webSocketConstructor).not.toHaveBeenCalled();

      jest.advanceTimersByTime(600_000);
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledTimes(1);

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps post-open reconnect retries at the configured budget', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      let rejectRefresh = false;
      const getAuthToken = jest.fn(() =>
        rejectRefresh ? Promise.reject(new Error('token unavailable')) : 'initial-token'
      );
      const listener = jest.fn();
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        maxReconnectAttempts: 2,
        onError: jest.fn(),
      });
      client.onReconnectExhaustionChange(listener);
      const release = client.retain();
      open();
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });

      rejectRefresh = true;
      sockets[0].onclose?.({ code: 1006 } as CloseEvent);
      jest.advanceTimersByTime(500);
      await Promise.resolve();
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(client.isReconnectExhausted()).toBe(false);
      expect(listener).not.toHaveBeenCalled();

      // One failed post-open refresh still leaves the configured reconnect
      // budget intact instead of exhausting at the smaller initial-auth cap.
      jest.advanceTimersByTime(1_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(3);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(true);
      expect(webSocketConstructor).toHaveBeenCalledTimes(1);

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps reconnect retries at the configured budget when the socket closes before opening', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      let rejectRefresh = false;
      const getAuthToken = jest.fn(() =>
        rejectRefresh ? Promise.reject(new Error('token unavailable')) : 'initial-token'
      );
      const listener = jest.fn();
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        maxReconnectAttempts: 2,
        onError: jest.fn(),
      });
      client.onReconnectExhaustionChange(listener);
      const release = client.retain();

      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);
      // The handshake never opens, so the initial-auth series must still be
      // considered over once the first ticket succeeded.
      sockets[0].onclose?.({ code: 1006 } as CloseEvent);

      rejectRefresh = true;
      jest.advanceTimersByTime(500);
      await Promise.resolve();
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(client.isReconnectExhausted()).toBe(false);
      expect(listener).not.toHaveBeenCalled();

      // One failed post-ticket reconnect refresh still leaves the configured
      // reconnect budget intact instead of exhausting at the initial-auth cap.
      jest.advanceTimersByTime(1_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(3);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(true);
      expect(webSocketConstructor).toHaveBeenCalledTimes(1);

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('continues auth retry scheduling when the deadline reporter throws', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const hung = createDeferred<string>();
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce(hung.promise)
        .mockResolvedValueOnce('recovered-token');
      const onError = jest.fn(() => {
        throw new Error('onError exploded');
      });
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        onError,
        maxReconnectAttempts: 2,
      });
      const release = client.retain();

      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(() => jest.advanceTimersByTime(30_000)).toThrow('onError exploded');
      for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();

      // The rejected refresh still reached the base connection, so its retry
      // timer runs instead of the gate staying held forever.
      jest.advanceTimersByTime(500);
      for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=recovered-token&connectionId=uuid-1`
      );

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('replaces a connected viewer and restores its subscriptions on manual retry', async () => {
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken: jest
        .fn()
        .mockReturnValueOnce('initial-ticket')
        .mockResolvedValue('retry-ticket'),
    });
    const release = client.subscribeToCliSession('ses-1');
    try {
      open();
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
      client.retryConnection();
      await Promise.resolve();
      await Promise.resolve();

      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(client.isConnected()).toBe(false);
      open(sockets[1]);
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } }, sockets[1]);
      expect(client.isConnected()).toBe(true);
      expect(sockets[1].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
      );
    } finally {
      release();
      client.destroy();
    }
  });

  it('rejects an interrupted command without replaying it during manual retry', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'ticket' });
    const release = client.subscribeToCliSession('ses-1');
    try {
      open();
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
      const command = client.sendCommand('ses-1', 'send_message', { text: 'Synthetic message' });
      const rejected = expect(command).rejects.toThrow('Connection lost during reconnect');
      await Promise.resolve();
      client.retryConnection();
      await rejected;
      await Promise.resolve();
      open(sockets[1]);

      expect(sockets[1].send).toHaveBeenCalledTimes(1);
      expect(sockets[1].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
      );
    } finally {
      release();
      client.destroy();
    }
  });

  it('grants a manual retry a fresh token attempt budget before any socket exists', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const listener = jest.fn();
      const getAuthToken = jest
        .fn()
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockResolvedValueOnce('recovered-token');
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        maxReconnectAttempts: 2,
      });
      client.onReconnectExhaustionChange(listener);
      const release = client.retain();

      await Promise.resolve();
      await Promise.resolve();
      // Step to the retry delay and flush the retry's rejection, so the series
      // exhausts on the failure budget rather than on the 30s pre-socket
      // deadline that a 60s jump would fire first.
      jest.advanceTimersByTime(500);
      await Promise.resolve();
      await Promise.resolve();
      expect(client.isReconnectExhausted()).toBe(true);

      client.retryConnection();
      await Promise.resolve();
      await Promise.resolve();

      expect(client.isReconnectExhausted()).toBe(false);
      expect(listener).toHaveBeenLastCalledWith(false);

      // The fresh budget schedules one more retry before giving up again, so a
      // single failure after a manual retry does not re-enter exhaustion.
      expect(getAuthToken).toHaveBeenCalledTimes(3);
      expect(client.isReconnectExhausted()).toBe(false);

      jest.advanceTimersByTime(500);
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(4);
      expect(client.isReconnectExhausted()).toBe(false);
      expect(listener).toHaveBeenLastCalledWith(false);
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=recovered-token&connectionId=uuid-1`
      );

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('restarts the token attempt series on online after exhaustion', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const onlineHandler: { current: (() => void) | null } = { current: null };
      const listener = jest.fn();
      const getAuthToken = jest
        .fn()
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockResolvedValueOnce('online-token');
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        maxReconnectAttempts: 2,
        lifecycleHooks: {
          onOnline: handler => {
            onlineHandler.current = handler;
            return () => {};
          },
        },
      });
      client.onReconnectExhaustionChange(listener);
      const release = client.retain();

      await Promise.resolve();
      await Promise.resolve();
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(client.isReconnectExhausted()).toBe(true);

      const handleOnline = onlineHandler.current;
      if (!handleOnline)
        throw new Error('Expected online lifecycle handler before socket creation');
      handleOnline();
      await Promise.resolve();
      await Promise.resolve();

      expect(client.isReconnectExhausted()).toBe(false);
      expect(listener).toHaveBeenLastCalledWith(false);

      // The resume restarts the series, so the failed probe schedules a retry
      // instead of stopping at the spent budget.
      expect(getAuthToken).toHaveBeenCalledTimes(3);
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(4);
      expect(client.isReconnectExhausted()).toBe(true);

      handleOnline();
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(5);
      expect(client.isReconnectExhausted()).toBe(false);
      expect(listener).toHaveBeenLastCalledWith(false);
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=online-token&connectionId=uuid-1`
      );

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts a second token request on manual retry while the first is still pending', async () => {
    jest.useFakeTimers();
    try {
      const first = createDeferred<string>();
      const second = createDeferred<string>();
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValue(second.promise);
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      const release = client.retain();

      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(webSocketConstructor).not.toHaveBeenCalled();

      client.retryConnection();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).not.toHaveBeenCalled();

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('joins a fresh pre-socket token request on resume and supersedes a stuck one', async () => {
    jest.useFakeTimers();
    try {
      const onlineHandler: { current: (() => void) | null } = { current: null };
      const first = createDeferred<string>();
      const second = createDeferred<string>();
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValue(second.promise);
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        lifecycleHooks: {
          onOnline: handler => {
            onlineHandler.current = handler;
            return () => {};
          },
        },
      });
      const release = client.retain();
      const handleOnline = onlineHandler.current;
      if (!handleOnline)
        throw new Error('Expected online lifecycle handler before socket creation');

      // Inside the join window one resume must not abandon the request the
      // wake already started.
      jest.advanceTimersByTime(10_000);
      handleOnline();
      expect(getAuthToken).toHaveBeenCalledTimes(1);

      // Past the window the request counts as stuck and is superseded.
      jest.advanceTimersByTime(6_000);
      handleOnline();
      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).not.toHaveBeenCalled();

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('routes a hung token request into the bounded series on the pre-socket deadline', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const onError = jest.fn();
      const first = createDeferred<string>();
      const second = createDeferred<string>();
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValue(second.promise);
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        onError,
        maxReconnectAttempts: 2,
      });
      const release = client.retain();

      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();

      jest.advanceTimersByTime(30_000);
      await Promise.resolve();

      expect(onError).toHaveBeenCalledWith('Failed to get auth token');
      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(client.isReconnectExhausted()).toBe(false);

      // The first timeout spends one attempt and still schedules the next one.
      jest.advanceTimersByTime(500);
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(client.isReconnectExhausted()).toBe(false);

      // The second timeout reaches the cap and publishes exhaustion instead of
      // retrying forever.
      jest.advanceTimersByTime(30_000);
      await Promise.resolve();

      expect(onError).toHaveBeenCalledTimes(2);
      expect(client.isReconnectExhausted()).toBe(true);
      expect(getAuthToken).toHaveBeenCalledTimes(2);

      jest.advanceTimersByTime(600_000);
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).not.toHaveBeenCalled();

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not report failure when a superseded token deadline fires', async () => {
    jest.useFakeTimers();
    try {
      const onError = jest.fn();
      const first = createDeferred<string>();
      const second = createDeferred<string>();
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValue(second.promise);
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken, onError });
      const release = client.retain();

      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(10_000);
      client.retryConnection();
      expect(getAuthToken).toHaveBeenCalledTimes(2);

      const command = client.sendCommand('ses-1', 'send_message', { ok: true });
      let settled = false;
      void command.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      // Cross the superseded request's 30s deadline while the replacement
      // attempt still has 10s left.
      jest.advanceTimersByTime(20_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(onError).not.toHaveBeenCalled();
      expect(webSocketConstructor).not.toHaveBeenCalled();

      second.resolve('fresh-token');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=fresh-token&connectionId=uuid-1`
      );
      open();
      await Promise.resolve();
      inbound({ type: 'response', id: 'uuid-2', result: { done: true } });
      await expect(command).resolves.toEqual({ done: true });
      expect(onError).not.toHaveBeenCalled();

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a token that resolves after a manual retry superseded it', async () => {
    jest.useFakeTimers();
    try {
      const first = createDeferred<string>();
      const second = createDeferred<string>();
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValue(second.promise);
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      const release = client.retain();

      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(1);

      client.retryConnection();
      expect(getAuthToken).toHaveBeenCalledTimes(2);

      first.resolve('stale-token');
      await Promise.resolve();
      await Promise.resolve();

      expect(webSocketConstructor).not.toHaveBeenCalled();
      expect(webSocketConstructor).not.toHaveBeenCalledWith(
        `${WS_URL}?ticket=stale-token&connectionId=uuid-1`
      );

      second.resolve('fresh-token');
      await Promise.resolve();
      await Promise.resolve();

      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=fresh-token&connectionId=uuid-1`
      );

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a token that resolves after the pre-socket deadline abandoned it', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const hung = createDeferred<string>();
      const getAuthToken = jest.fn(() => hung.promise);
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      const release = client.retain();

      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(30_000);
      await Promise.resolve();
      expect(webSocketConstructor).not.toHaveBeenCalled();

      hung.resolve('late-token');
      await Promise.resolve();
      await Promise.resolve();

      expect(webSocketConstructor).not.toHaveBeenCalled();

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects a command queued behind a hung token request when the deadline fires', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const hung = createDeferred<string>();
      const getAuthToken = jest.fn(() => hung.promise);
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });

      const command = client.sendCommand('ses-1', 'send_message', { ok: true });
      const rejected = expect(command).rejects.toThrow('Failed to get auth token');
      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(webSocketConstructor).not.toHaveBeenCalled();

      jest.advanceTimersByTime(30_000);
      await rejected;

      expect(webSocketConstructor).not.toHaveBeenCalled();

      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the restarted attempt deadline when a failure signal retries synchronously', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const first = createDeferred<string>();
      const second = createDeferred<string>();
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValue(second.promise);
      // A surface that retries the moment the failure reaches it, before the
      // failed attempt settles. The retry keeps the same generation.
      let retried = false;
      const onError = jest.fn(() => {
        if (retried) return;
        retried = true;
        client.retryConnection();
      });
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        onError,
        // A spent budget: the retry must reach exhaustion through its own
        // deadline rather than through another scheduled retry.
        maxReconnectAttempts: 1,
      });
      const release = client.retain();

      await Promise.resolve();
      expect(getAuthToken).toHaveBeenCalledTimes(1);

      first.reject(new Error('token unavailable'));
      // Flush the failed attempt's rejection and its `.finally` links.
      for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(client.isReconnectExhausted()).toBe(false);

      // The restarted attempt is still pending, so its deadline must still be
      // armed: advancing it reports the failure instead of leaving the attempt
      // parked forever.
      jest.advanceTimersByTime(30_000);
      for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();

      expect(onError).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).not.toHaveBeenCalled();

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('recovers immediately on online while retained in initial auth backoff', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const onlineHandler: { current: (() => void) | null } = { current: null };
      const removeOnline = jest.fn();
      const getAuthToken = jest
        .fn()
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockResolvedValueOnce('online-token');
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        lifecycleHooks: {
          onOnline: handler => {
            onlineHandler.current = handler;
            return removeOnline;
          },
        },
      });

      expect(onlineHandler.current).toBeNull();
      const release = client.retain();
      await Promise.resolve();
      await Promise.resolve();
      const handleOnline = onlineHandler.current;
      if (!handleOnline)
        throw new Error('Expected online lifecycle handler before socket creation');
      handleOnline();
      handleOnline();
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=online-token&connectionId=uuid-1`
      );
      expect(removeOnline).not.toHaveBeenCalled();
      open();
      jest.advanceTimersByTime(1_000);
      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).toHaveBeenCalledTimes(1);
      release();
      expect(removeOnline).toHaveBeenCalledTimes(1);
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('recovers immediately on persisted pageshow while retained in initial auth backoff', async () => {
    jest.useFakeTimers();
    try {
      const pageshowHandler: { current: ((event: { persisted: boolean }) => void) | null } = {
        current: null,
      };
      const getAuthToken = jest
        .fn()
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockResolvedValueOnce('restored-token');
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        lifecycleHooks: {
          onPageshow: handler => {
            pageshowHandler.current = handler;
            return jest.fn();
          },
        },
      });
      const release = client.retain();
      await Promise.resolve();
      await Promise.resolve();

      const handlePageshow = pageshowHandler.current;
      if (!handlePageshow) throw new Error('Expected pageshow handler before socket creation');
      handlePageshow({ persisted: false });
      expect(getAuthToken).toHaveBeenCalledTimes(1);
      handlePageshow({ persisted: true });
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=restored-token&connectionId=uuid-1`
      );
      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('recovers immediately on foreground while retained in initial auth backoff', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const resumeHandler: { current: (() => void) | null } = { current: null };
      const getAuthToken = jest
        .fn()
        .mockRejectedValueOnce(new Error('token unavailable'))
        .mockResolvedValueOnce('foreground-token');
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        lifecycleHooks: {
          onVisibilityChange: onResume => {
            resumeHandler.current = onResume;
            return jest.fn();
          },
        },
      });
      const release = client.subscribeToCliSession('ses-1');
      await Promise.resolve();
      await Promise.resolve();

      const handleResume = resumeHandler.current;
      if (!handleResume) throw new Error('Expected foreground handler before socket creation');
      handleResume();
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).toHaveBeenCalledWith(
        `${WS_URL}?ticket=foreground-token&connectionId=uuid-1`
      );
      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cleans up pre-socket lifecycle recovery and delayed auth work on final release', async () => {
    jest.useFakeTimers();
    try {
      const onlineHandler: { current: (() => void) | null } = { current: null };
      const removeOnline = jest.fn();
      const getAuthToken = jest.fn(() => Promise.reject(new Error('token unavailable')));
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken,
        lifecycleHooks: {
          onOnline: handler => {
            onlineHandler.current = handler;
            return removeOnline;
          },
        },
      });

      expect(onlineHandler.current).toBeNull();
      const release = client.retain();
      await Promise.resolve();
      await Promise.resolve();
      const handleOnline = onlineHandler.current;
      if (!handleOnline) throw new Error('Expected retained pre-socket online handler');

      release();
      expect(removeOnline).toHaveBeenCalledTimes(1);
      handleOnline();
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(1);
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('hands lifecycle recovery to the connected base socket without duplicate active listeners', () => {
    const activeOnlineHandlers = new Set<() => void>();
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken: () => 'token',
      lifecycleHooks: {
        onOnline: handler => {
          activeOnlineHandlers.add(handler);
          return () => activeOnlineHandlers.delete(handler);
        },
      },
    });

    expect(activeOnlineHandlers.size).toBe(0);
    const release = client.retain();
    expect(activeOnlineHandlers.size).toBe(1);
    open();
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    for (const handler of activeOnlineHandlers) handler();

    expect(activeOnlineHandlers.size).toBe(1);
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    expect(sockets[0].send).toHaveBeenCalledTimes(1);
    expect(sockets[0].send).toHaveBeenCalledWith(VIEWER_PING_FRAME);
    release();
    expect(activeOnlineHandlers.size).toBe(0);
    client.destroy();
  });

  it('stops initial auth retries when the final retain releases', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const getAuthToken = jest.fn(() => Promise.reject(new Error('token unavailable')));
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      const release = client.retain();

      await Promise.resolve();
      await Promise.resolve();
      release();
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(webSocketConstructor).not.toHaveBeenCalled();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not open a late socket after final release during pending auth', async () => {
    const auth = createDeferred<string>();
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken: () => auth.promise,
    });

    const release = client.retain();
    release();
    auth.resolve('late-token');
    await Promise.resolve();
    await Promise.resolve();

    expect(webSocketConstructor).not.toHaveBeenCalled();
  });

  it('does not open a late socket after destroy during pending auth', async () => {
    const auth = createDeferred<string>();
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken: () => auth.promise,
    });

    client.retain();
    client.destroy();
    auth.resolve('late-token');
    await Promise.resolve();
    await Promise.resolve();

    expect(webSocketConstructor).not.toHaveBeenCalled();
  });

  it('retain is a no-op after destroy', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const release = client.retain();
    open();
    client.destroy();

    const lateRelease = client.retain();
    lateRelease();

    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    release();
  });

  it('does not leak the retain when the start throws', () => {
    const getAuthToken = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('auth unavailable');
      })
      .mockReturnValue('token');
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken,
      onError: () => {
        throw new Error('onError exploded');
      },
    });

    expect(() => client.retain()).toThrow('onError exploded');

    // The failed start must not keep a lifetime: the next retain starts the
    // connection, and its release stops it.
    const release = client.retain();
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    release();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('ref-counts subscribe and unsubscribe for one session and releases its connection lease', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const releaseA = client.subscribeToCliSession('ses-1');
    const releaseB = client.subscribeToCliSession('ses-1');
    open();

    expect(sockets[0].send).toHaveBeenCalledTimes(1);
    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
    );

    releaseA();
    expect(sockets[0].send).toHaveBeenCalledTimes(1);
    expect(sockets[0].close).not.toHaveBeenCalled();
    releaseB();
    expect(sockets[0].send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: 'unsubscribe', sessionId: 'ses-1' })
    );
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('keeps the socket alive when a global lease remains after a session release', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const releaseGlobal = client.retain();
    const releaseSession = client.subscribeToCliSession('ses-1');
    open();

    releaseSession();
    expect(sockets[0].send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: 'unsubscribe', sessionId: 'ses-1' })
    );
    expect(sockets[0].close).not.toHaveBeenCalled();

    releaseGlobal();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('keeps independent ref counts for different sessions', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const releaseA = client.subscribeToCliSession('ses-1');
    const releaseB = client.subscribeToCliSession('ses-2');
    open();

    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
    );
    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'subscribe', sessionId: 'ses-2' })
    );

    releaseA();
    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'unsubscribe', sessionId: 'ses-1' })
    );
    expect(sockets[0].send).not.toHaveBeenCalledWith(
      JSON.stringify({ type: 'unsubscribe', sessionId: 'ses-2' })
    );
    releaseB();
    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'unsubscribe', sessionId: 'ses-2' })
    );
    client.destroy();
  });

  it('resubscribes retained sessions and calls reconnect listeners', async () => {
    jest.useFakeTimers();
    try {
      const onReconnect = jest.fn();
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken: () => 'token',
        onReconnect,
      });
      client.subscribeToCliSession('ses-1');
      open();
      inbound({
        type: 'system',
        event: 'sessions.list',
        data: { connectionId: 'c1', sessions: [] },
      });
      sockets[0].onclose?.({ code: 1006 } as CloseEvent);
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      await Promise.resolve();
      open(sockets[1]);
      inbound(
        { type: 'system', event: 'sessions.list', data: { connectionId: 'c2', sessions: [] } },
        sockets[1]
      );

      expect(sockets[1].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'subscribe', sessionId: 'ses-1' })
      );
      expect(onReconnect).toHaveBeenCalledTimes(1);
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('mints a fresh ticket on a non-auth-failure (1006) reconnect', async () => {
    jest.useFakeTimers();
    try {
      const getAuthToken = jest.fn().mockReturnValueOnce('old-token').mockReturnValue('new-token');
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      client.subscribeToCliSession('ses-1');
      open();
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
      expect(getAuthToken).toHaveBeenCalledTimes(1);
      expect(webSocketConstructor).toHaveBeenLastCalledWith(
        `${WS_URL}?ticket=old-token&connectionId=uuid-1`
      );

      sockets[0].onclose?.({ code: 1006 } as CloseEvent);
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      await Promise.resolve();

      expect(getAuthToken).toHaveBeenCalledTimes(2);
      expect(webSocketConstructor).toHaveBeenLastCalledWith(
        `${WS_URL}?ticket=new-token&connectionId=uuid-1`
      );
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reopens cleanly after final release', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const release = client.retain();
    open();

    release();
    client.retain();

    expect(webSocketConstructor).toHaveBeenCalledTimes(2);
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('reconnects stale shared sockets through browser lifecycle hooks', async () => {
    const lifecycleHandler: { current: ((event: { persisted: boolean }) => void) | null } = {
      current: null,
    };
    const removePageshow = jest.fn();
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken: () => 'token',
      lifecycleHooks: {
        onPageshow: handler => {
          lifecycleHandler.current = handler;
          return removePageshow;
        },
      },
    });

    client.retain();
    open();
    const handlePageshow = lifecycleHandler.current;
    if (!handlePageshow) throw new Error('Expected pageshow lifecycle handler');

    handlePageshow({ persisted: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    expect(webSocketConstructor).toHaveBeenCalledTimes(2);
    client.destroy();
    expect(removePageshow).toHaveBeenCalledTimes(1);
  });

  it('releases the final mobile-style subscription after a completed command', async () => {
    jest.useFakeTimers();
    try {
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
      const release = client.subscribeToCliSession('ses-1');
      open();

      const promise = client.sendCommand('ses-1', 'send_message', { ok: true });
      await Promise.resolve();
      inbound({ type: 'response', id: 'uuid-2', result: { done: true } });
      await expect(promise).resolves.toEqual({ done: true });

      release();
      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS + VIEWER_PONG_TIMEOUT_MS);
      expect(sockets[0].send).not.toHaveBeenCalledWith(expect.stringContaining('"type":"ping"'));
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('releases a provider-style global retain after a completed command', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const release = client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', { ok: true });
    await Promise.resolve();
    inbound({ type: 'response', id: 'uuid-2', result: { done: true } });
    await expect(promise).resolves.toEqual({ done: true });

    release();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('keeps standalone command ownership until every pending command completes', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const first = client.sendCommand('ses-1', 'send_message', { sequence: 1 });
    const second = client.sendCommand('ses-1', 'send_message', { sequence: 2 });
    open();
    await Promise.resolve();

    inbound({ type: 'response', id: 'uuid-2', result: { sequence: 1 } });
    await expect(first).resolves.toEqual({ sequence: 1 });
    expect(sockets[0].close).not.toHaveBeenCalled();

    inbound({ type: 'response', id: 'uuid-3', result: { sequence: 2 } });
    await expect(second).resolves.toEqual({ sequence: 2 });
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('rejects a non-serializable command payload promptly and releases standalone ownership', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const circular: { self?: unknown } = {};
    circular.self = circular;

    const promise = client.sendCommand('ses-1', 'send_message', circular);
    const outcome = promise.then(
      value => ({ status: 'resolved' as const, value }),
      error => ({ status: 'rejected' as const, error })
    );
    open();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const settled = await Promise.race([outcome, Promise.resolve(null)]);
    expect(settled).toMatchObject({ status: 'rejected' });
    if (settled && settled.status === 'rejected') {
      expect(settled.error).toBeInstanceOf(TypeError);
    }
    expect(sockets[0].send).not.toHaveBeenCalled();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('rejects promptly and releases standalone ownership when socket send throws', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const sendError = new Error('socket send failed');

    const promise = client.sendCommand('ses-1', 'send_message', { ok: true });
    const outcome = promise.then(
      value => ({ status: 'resolved' as const, value }),
      error => ({ status: 'rejected' as const, error })
    );
    sockets[0].send.mockImplementationOnce(() => {
      throw sendError;
    });
    open();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const settled = await Promise.race([outcome, Promise.resolve(null)]);
    expect(settled).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: 'socket send failed' }),
    });
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('keeps owner-retained connections open when socket send throws', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const release = client.retain();
    open();
    sockets[0].send.mockImplementationOnce(() => {
      throw new Error('socket send failed');
    });

    const promise = client.sendCommand('ses-1', 'send_message', { ok: true });
    const outcome = promise.then(
      value => ({ status: 'resolved' as const, value }),
      error => ({ status: 'rejected' as const, error })
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const settled = await Promise.race([outcome, Promise.resolve(null)]);
    expect(settled).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: 'socket send failed' }),
    });
    expect(sockets[0].close).not.toHaveBeenCalled();
    release();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('sends the expected owner connection id when provided', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand(
      'ses-1',
      'list_models',
      { protocolVersion: 1 },
      'cli-owner-1'
    );
    await Promise.resolve();

    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'command',
        id: 'uuid-2',
        command: 'list_models',
        sessionId: 'ses-1',
        connectionId: 'cli-owner-1',
        data: { protocolVersion: 1 },
      })
    );
    inbound({ type: 'response', id: 'uuid-2', result: { protocolVersion: 1 } });
    await expect(promise).resolves.toEqual({ protocolVersion: 1 });
    client.destroy();
  });

  it('preserves strict structured relay errors as typed command errors', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', {});
    await Promise.resolve();
    inbound({
      type: 'response',
      id: 'uuid-2',
      error: {
        source: 'relay',
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
      },
    });

    await expect(promise).rejects.toEqual(
      expect.objectContaining({
        name: 'UserWebCommandError',
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
      })
    );
    await expect(promise).rejects.toBeInstanceOf(UserWebCommandError);
    client.destroy();
  });

  it('keeps sanitized CLI error envelopes generic', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', {});
    await Promise.resolve();
    inbound({
      type: 'response',
      id: 'uuid-2',
      error: { source: 'cli', message: 'Command failed' },
    });

    await expect(promise).rejects.toEqual(
      expect.objectContaining({ name: 'Error', message: 'Command failed' })
    );
    await expect(promise).rejects.not.toBeInstanceOf(UserWebCommandError);
    client.destroy();
  });

  it('keeps relay envelopes with extra fields generic', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', {});
    await Promise.resolve();
    inbound({
      type: 'response',
      id: 'uuid-2',
      error: {
        source: 'relay',
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
        ownerConnectionId: 'private-owner',
      },
    });

    await expect(promise).rejects.toEqual(
      expect.objectContaining({ name: 'Error', message: 'Command failed' })
    );
    await expect(promise).rejects.not.toBeInstanceOf(UserWebCommandError);
    client.destroy();
  });

  it('keeps malformed relay error objects generic', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', {});
    await Promise.resolve();
    inbound({
      type: 'response',
      id: 'uuid-2',
      error: { source: 'relay', code: 'UNTRUSTED_CODE', message: { raw: 'internal details' } },
    });

    await expect(promise).rejects.toEqual(
      expect.objectContaining({ name: 'Error', message: 'Command failed' })
    );
    await expect(promise).rejects.not.toBeInstanceOf(UserWebCommandError);
    client.destroy();
  });

  it('preserves CLI string errors', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', {});
    await Promise.resolve();
    inbound({ type: 'response', id: 'uuid-2', error: 'CLI disconnected' });

    await expect(promise).rejects.toEqual(
      expect.objectContaining({ name: 'CommandDeliveredError', message: 'CLI disconnected' })
    );
    await expect(promise).rejects.toBeInstanceOf(CommandDeliveredError);
    await expect(promise).rejects.not.toBeInstanceOf(UserWebCommandError);
    client.destroy();
  });

  it('rejects a reply that carries an empty error instead of resolving its result', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', {});
    await Promise.resolve();
    inbound({ type: 'response', id: 'uuid-2', result: { ok: true }, error: '' });

    await expect(promise).rejects.toEqual(
      expect.objectContaining({ name: 'CommandDeliveredError', message: 'Command failed' })
    );
    client.destroy();
  });

  it('routes command responses by request id', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', { ok: true });
    await Promise.resolve();
    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'command',
        id: 'uuid-2',
        command: 'send_message',
        sessionId: 'ses-1',
        data: { ok: true },
      })
    );
    inbound({ type: 'response', id: 'uuid-2', result: { done: true } });

    await expect(promise).resolves.toEqual({ done: true });
    client.destroy();
  });

  it('routes CLI events by sessionId or parentSessionId', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const events: unknown[] = [];
    client.onCliEvent('ses-1', event => events.push(event));
    client.retain();
    open();

    inbound({ type: 'event', sessionId: 'ses-1', event: 'message.updated', data: { a: 1 } });
    inbound({
      type: 'event',
      sessionId: 'child',
      parentSessionId: 'ses-1',
      event: 'message.part.updated',
      data: { b: 2 },
    });
    inbound({ type: 'event', sessionId: 'other', event: 'message.updated', data: { c: 3 } });

    expect(events).toHaveLength(2);
    client.destroy();
  });

  it('routes workspace events to typed listeners and rejects missing workspace IDs', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const workspaceUpdated = jest.fn();
    client.onSessionEvent('workspace.updated', workspaceUpdated);
    client.retain();
    open();

    const data = { worktreeId: 'worktree_11111111-1111-4111-8111-111111111111' };
    inbound({ type: 'system', event: 'workspace.updated', data });
    inbound({ type: 'system', event: 'workspace.updated', data: {} });

    expect(workspaceUpdated).toHaveBeenCalledTimes(1);
    expect(workspaceUpdated).toHaveBeenCalledWith(data);
    client.destroy();
  });

  it('routes semantic session events to typed listeners', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const created = jest.fn();
    const updated = jest.fn();
    const status = jest.fn();
    const deleted = jest.fn();
    client.onSessionEvent('session.created', created);
    client.onSessionEvent('session.updated', updated);
    client.onSessionEvent('session.status.updated', status);
    client.onSessionEvent('session.deleted', deleted);
    client.retain();
    open();

    inbound({
      type: 'system',
      event: 'session.created',
      data: {
        source: 'v2',
        changedAt: 'now',
        session: {
          source: 'v2',
          sessionId: 'ses-1',
          createdAt: 'now',
          updatedAt: 'now',
          title: null,
          createdOnPlatform: null,
          organizationId: null,
          gitUrl: null,
          gitBranch: null,
          parentSessionId: null,
          worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
          status: null,
          statusUpdatedAt: null,
        },
      },
    });
    inbound({
      type: 'system',
      event: 'session.updated',
      data: {
        source: 'v2',
        changedAt: 'now',
        session: {
          source: 'v2',
          sessionId: 'ses-1',
          createdAt: 'now',
          updatedAt: 'now',
          title: 't',
          createdOnPlatform: null,
          organizationId: null,
          gitUrl: null,
          gitBranch: null,
          parentSessionId: null,
          worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
          status: null,
          statusUpdatedAt: null,
        },
      },
    });
    inbound({
      type: 'system',
      event: 'session.status.updated',
      data: {
        source: 'v2',
        sessionId: 'ses-1',
        previousStatus: null,
        status: 'busy',
        statusUpdatedAt: 'now',
        changedAt: 'now',
      },
    });
    inbound({
      type: 'system',
      event: 'session.status.updated',
      data: {
        source: 'v2',
        session: {
          source: 'v2',
          sessionId: 'ses-1',
          createdAt: 'now',
          updatedAt: 'now',
          title: 't',
          createdOnPlatform: null,
          organizationId: null,
          gitUrl: null,
          gitBranch: null,
          parentSessionId: null,
          worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
          status: 'idle',
          statusUpdatedAt: 'now',
        },
        previousStatus: 'busy',
        status: 'idle',
        statusUpdatedAt: 'now',
        changedAt: 'now',
      },
    });
    inbound({
      type: 'system',
      event: 'session.deleted',
      data: {
        source: 'v2',
        sessionId: 'ses-1',
        parentSessionId: null,
        organizationId: null,
        gitUrl: null,
        gitBranch: null,
        createdOnPlatform: null,
        deletedAt: 'now',
      },
    });

    expect(created).toHaveBeenCalledTimes(1);
    expect(created).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        }),
      })
    );
    expect(updated).toHaveBeenCalledTimes(1);
    expect(updated).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        }),
      })
    );
    expect(status).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        session: expect.objectContaining({
          worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        }),
      })
    );
    expect(deleted).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it('waits for connecting socket before sending commands', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });

    const promise = client.sendCommand('ses-1', 'send_message', { ok: true });
    expect(sockets[0].send).not.toHaveBeenCalled();

    open();
    await Promise.resolve();
    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'command',
        id: 'uuid-2',
        command: 'send_message',
        sessionId: 'ses-1',
        data: { ok: true },
      })
    );
    inbound({ type: 'response', id: 'uuid-2', result: { done: true } });

    await expect(promise).resolves.toEqual({ done: true });
    client.destroy();
  });

  it('rejects commands when token lookup throws before a socket opens', async () => {
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken: () => {
        throw new Error('token unavailable');
      },
    });
    let rejectionMessage: string | null = null;

    try {
      void client.sendCommand('ses-1', 'send_message', {}).catch(error => {
        rejectionMessage = error instanceof Error ? error.message : String(error);
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(rejectionMessage).toBe('Failed to get auth token');
      expect(webSocketConstructor).not.toHaveBeenCalled();
    } finally {
      client.destroy();
    }
  });

  it('rejects commands when async token lookup fails before a socket opens', async () => {
    const client = createUserWebConnection({
      websocketUrl: WS_URL,
      getAuthToken: () => Promise.reject(new Error('token unavailable')),
    });
    let rejectionMessage: string | null = null;

    try {
      void client.sendCommand('ses-1', 'send_message', {}).catch(error => {
        rejectionMessage = error instanceof Error ? error.message : String(error);
      });
      for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();

      expect(rejectionMessage).toBe('Failed to get auth token');
      expect(webSocketConstructor).not.toHaveBeenCalled();
    } finally {
      client.destroy();
    }
  });

  it('releasing a retained connection rejects commands waiting for open', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const release = client.retain();

    const promise = client.sendCommand('ses-1', 'send_message', {});
    release();

    await expect(promise).rejects.toThrow('Connection disconnected');
    client.destroy();
  });

  it('destroy rejects pending commands', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommand('ses-1', 'send_message', {});
    client.destroy();

    await expect(promise).rejects.toThrow('Connection destroyed');
  });
});

describe('createUserWebConnection sendCommandToConnection', () => {
  it('sends a connection-scoped wire frame with connectionId and no sessionId', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommandToConnection({
      command: 'runtime_status',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    await Promise.resolve();

    expect(sockets[0].send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'command',
        id: 'uuid-2',
        command: 'runtime_status',
        connectionId: 'cli-owner-1',
        data: { protocolVersion: 1 },
      })
    );
    expect(JSON.parse(jest.mocked(sockets[0].send).mock.calls[0][0] as string)).not.toHaveProperty(
      'sessionId'
    );

    inbound({
      type: 'response',
      id: 'uuid-2',
      result: { ok: true },
    });
    await expect(promise).resolves.toEqual({ ok: true });
    client.destroy();
  });

  it('correlates response by command id even when no sessionId is on the wire', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommandToConnection({
      command: 'runtime_status',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    await Promise.resolve();

    inbound({ type: 'response', id: 'uuid-other', result: { unrelated: true } });
    await Promise.resolve();
    // Promise is still pending — we can only check via race against a timeout.
    let settled = false;
    void promise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    inbound({
      type: 'response',
      id: 'uuid-2',
      result: { ok: true },
    });
    await expect(promise).resolves.toEqual({ ok: true });
    client.destroy();
  });

  it('times out a connection-scoped command that never gets a response', async () => {
    jest.useFakeTimers();
    try {
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
      client.retain();
      open();

      const promise = client.sendCommandToConnection({
        command: 'runtime_status',
        data: { protocolVersion: 1 },
        expectedConnectionId: 'cli-owner-1',
      });
      await jest.advanceTimersByTimeAsync(0);

      jest.advanceTimersByTime(30_000);
      await expect(promise).rejects.toThrow('Command timed out');
      await expect(promise).rejects.toBeInstanceOf(Error);
      await expect(promise).rejects.not.toBeInstanceOf(CommandDeliveredError);
      await expect(promise).rejects.not.toBeInstanceOf(UserWebCommandError);
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects a connection-scoped command on auth-close refresh', async () => {
    const getAuthToken = jest.fn().mockReturnValueOnce('old-token').mockResolvedValue('new-token');
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
    const release = client.subscribeToCliSession('ses-1');
    open();
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });

    const promise = client.sendCommandToConnection({
      command: 'runtime_status',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    await Promise.resolve();
    sockets[0].onclose?.({ code: 4001 } as CloseEvent);
    await Promise.resolve();
    await Promise.resolve();

    await expect(promise).rejects.toThrow('Connection lost during reconnect');
    release();
    client.destroy();
  });

  it('returns structured UserWebCommandError for relay errors on a connection-scoped command', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommandToConnection({
      command: 'runtime_status',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    await Promise.resolve();

    inbound({
      type: 'response',
      id: 'uuid-2',
      error: {
        source: 'relay',
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Creating remote sessions from mobile requires a newer Kilo CLI.',
      },
    });

    await expect(promise).rejects.toEqual(
      expect.objectContaining({
        name: 'UserWebCommandError',
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Creating remote sessions from mobile requires a newer Kilo CLI.',
      })
    );
    await expect(promise).rejects.toBeInstanceOf(UserWebCommandError);
    client.destroy();
  });

  it('does not subscribe to a CLI session as a side effect of sendCommandToConnection', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommandToConnection({
      command: 'runtime_status',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    await Promise.resolve();

    const sentFrames = sockets[0].send.mock.calls.map(call => JSON.parse(call[0] as string));
    expect(sentFrames).not.toContainEqual(expect.objectContaining({ type: 'subscribe' }));

    inbound({
      type: 'response',
      id: 'uuid-2',
      result: { ok: true },
    });
    await promise;
    client.destroy();
  });

  it('wraps a delivered bare-string error in CommandDeliveredError on a connection-scoped command', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommandToConnection({
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    await Promise.resolve();
    inbound({ type: 'response', id: 'uuid-2', error: 'Session owner not found' });

    await expect(promise).rejects.toEqual(
      expect.objectContaining({
        name: 'CommandDeliveredError',
        message: 'Session owner not found',
      })
    );
    await expect(promise).rejects.toBeInstanceOf(CommandDeliveredError);
    await expect(promise).rejects.not.toBeInstanceOf(UserWebCommandError);
    client.destroy();
  });

  it('leaves structured UserWebCommandError unaffected on a connection-scoped command', async () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.retain();
    open();

    const promise = client.sendCommandToConnection({
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    await Promise.resolve();
    inbound({
      type: 'response',
      id: 'uuid-2',
      error: {
        source: 'relay',
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'upgrade',
      },
    });

    await expect(promise).rejects.toBeInstanceOf(UserWebCommandError);
    await expect(promise).rejects.not.toBeInstanceOf(CommandDeliveredError);
    client.destroy();
  });
});

describe('createUserWebConnection connection-state API', () => {
  it('reports false until the first server message flips it true and true until the final release flips it false', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const listener = jest.fn();
    const unsubscribe = client.onConnectionChange(listener);

    expect(client.isConnected()).toBe(false);

    const release = client.retain();
    open();
    // Open alone does not mark connected — only the first inbound message does
    // (mirroring the base-connection's `onConnected` semantics).
    expect(client.isConnected()).toBe(false);

    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    expect(client.isConnected()).toBe(true);
    expect(listener).toHaveBeenLastCalledWith(true);

    release();
    expect(client.isConnected()).toBe(false);
    expect(listener).toHaveBeenLastCalledWith(false);

    unsubscribe();
    client.destroy();
  });

  it('reports the socket phase before the first inbound message and after close', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });

    expect(client.socketPhase()).toBe('absent');
    expect(client.isConnected()).toBe(false);

    client.retain();
    // The handshake is in flight: no socket is usable yet.
    expect(client.socketPhase()).toBe('connecting');
    expect(client.isConnected()).toBe(false);

    open();
    // The socket is OPEN but no inbound frame has been parsed yet: the
    // transport works, the message-level readiness has not flipped.
    expect(client.socketPhase()).toBe('open');
    expect(client.isConnected()).toBe(false);

    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    expect(client.isConnected()).toBe(true);

    // A closed socket reports `absent` from its readyState alone, before any
    // onclose handler runs.
    sockets[0].readyState = 3;
    expect(client.socketPhase()).toBe('absent');

    sockets[0].onclose?.({ code: 1006 } as CloseEvent);
    expect(client.socketPhase()).toBe('absent');

    client.destroy();
  });

  it('covers a release-then-retain transition (true → release-all → false → retain → true)', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const listener = jest.fn();
    client.onConnectionChange(listener);

    const releaseA = client.retain();
    const releaseB = client.retain();
    open();
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    expect(client.isConnected()).toBe(true);
    const transitionCountAfterFirstConnect = listener.mock.calls.length;

    releaseA();
    expect(client.isConnected()).toBe(true);
    releaseB();
    expect(client.isConnected()).toBe(false);

    const releaseC = client.retain();
    open(sockets[1]);
    expect(client.isConnected()).toBe(false);
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } }, sockets[1]);
    expect(client.isConnected()).toBe(true);

    const transitions = listener.mock.calls.map(call => call[0]);
    expect(transitions).toEqual([true, false, true]);
    expect(listener.mock.calls.length).toBe(transitionCountAfterFirstConnect + 2);

    releaseC();
    client.destroy();
  });

  it('reports false on destroy() even though base-connection.destroy() emits no callback', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const listener = jest.fn();
    client.onConnectionChange(listener);

    client.retain();
    open();
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    expect(client.isConnected()).toBe(true);

    client.destroy();

    expect(client.isConnected()).toBe(false);
    expect(listener.mock.calls.map(call => call[0])).toEqual([true, false]);
  });

  it('does not emit state changes after destroy()', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const listener = jest.fn();
    client.onConnectionChange(listener);

    client.retain();
    open();
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    expect(listener.mock.calls.map(call => call[0])).toEqual([true]);

    client.destroy();
    // destroy() must drive the final false transition; the listener set is
    // cleared as part of teardown so no further notifications can fire.
    expect(listener.mock.calls.map(call => call[0])).toEqual([true, false]);

    // A late inbound on the now-destroyed client must not emit another
    // transition.
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    expect(listener.mock.calls.map(call => call[0])).toEqual([true, false]);
  });

  it('ignores connection-state listeners registered after destroy()', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.destroy();
    const listener = jest.fn();

    const addSpy = jest.spyOn(Set.prototype, 'add');
    try {
      const unsubscribe = client.onConnectionChange(listener);
      expect(addSpy).not.toHaveBeenCalled();
      unsubscribe();
    } finally {
      addSpy.mockRestore();
    }

    expect(listener).not.toHaveBeenCalled();
    expect(client.isConnected()).toBe(false);
  });

  it('flips disconnected → connected across a pong-timeout-triggered reconnect', async () => {
    jest.useFakeTimers();
    try {
      const getAuthToken = jest
        .fn()
        .mockReturnValueOnce('old-token')
        .mockResolvedValue('recovered-token');
      const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken });
      const listener = jest.fn();
      client.onConnectionChange(listener);
      const release = client.retain();
      open();
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
      expect(client.isConnected()).toBe(true);
      const callsAfterFirstConnect = listener.mock.calls.length;

      // Drive the existing ping/pong liveness machinery: the ping fires on
      // the viewer-ping interval, the pong is wrong, then the pong-timeout
      // triggers `reconnectWithRefreshedAuth` — which fires `onDisconnected`
      // before the new socket's first message flips state back to true.
      jest.advanceTimersByTime(VIEWER_PING_INTERVAL_MS);
      inbound({ type: 'pong', nonce: 'wrong-nonce' });
      jest.advanceTimersByTime(VIEWER_PONG_TIMEOUT_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(sockets[1]).toBeDefined();
      expect(client.isConnected()).toBe(false);

      open(sockets[1]);
      expect(client.isConnected()).toBe(false);
      inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } }, sockets[1]);
      expect(client.isConnected()).toBe(true);

      const transitions = listener.mock.calls.slice(callsAfterFirstConnect).map(call => call[0]);
      expect(transitions).toEqual([false, true]);

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('coalesces repeated identical transitions and the unsubscribe is a no-op thereafter', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const listener = jest.fn();
    const unsubscribe = client.onConnectionChange(listener);

    const releaseA = client.retain();
    const releaseB = client.retain();
    open();
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(true);

    releaseA();
    expect(listener).toHaveBeenCalledTimes(1);

    releaseB();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(false);

    unsubscribe();
    const releaseC = client.retain();
    open(sockets[1]);
    inbound({ type: 'system', event: 'sessions.list', data: { sessions: [] } }, sockets[1]);
    expect(listener).toHaveBeenCalledTimes(2);

    releaseC();
    client.destroy();
  });
});

describe('createUserWebConnection reconnect-exhaustion API', () => {
  it('reports false initially and subscribes/unsubscribes listeners', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    const listener = jest.fn();
    const unsubscribe = client.onReconnectExhaustionChange(listener);

    expect(client.isReconnectExhausted()).toBe(false);
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
    client.destroy();
  });

  it('fires the listener on both edges and retryConnection resets the snapshot', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const listener = jest.fn();
      const client = createUserWebConnection({
        websocketUrl: WS_URL,
        getAuthToken: () => 'token',
        maxReconnectAttempts: 2,
      });
      client.onReconnectExhaustionChange(listener);
      const release = client.retain();

      // Drive the base connection to exhaustion without ever opening a socket
      // (no successful message), so `hasEverOpened` stays false and reconnects
      // skip the auth refresh.
      sockets[0].onclose?.({ code: 1006 } as CloseEvent);
      jest.advanceTimersByTime(60_000);
      sockets[1].onclose?.({ code: 1006 } as CloseEvent);
      jest.advanceTimersByTime(60_000);
      sockets[2].onclose?.({ code: 1006 } as CloseEvent);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(true);
      expect(client.isReconnectExhausted()).toBe(true);

      client.retryConnection();
      await Promise.resolve();
      await Promise.resolve();

      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenLastCalledWith(false);
      expect(client.isReconnectExhausted()).toBe(false);
      expect(sockets).toHaveLength(4);

      release();
      client.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores exhaustion listeners registered after destroy()', () => {
    const client = createUserWebConnection({ websocketUrl: WS_URL, getAuthToken: () => 'token' });
    client.destroy();
    const listener = jest.fn();

    const unsubscribe = client.onReconnectExhaustionChange(listener);
    unsubscribe();

    expect(listener).not.toHaveBeenCalled();
    expect(client.isReconnectExhausted()).toBe(false);
  });
});
