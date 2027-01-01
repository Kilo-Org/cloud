import { createBaseConnection } from '@kilocode/cloud-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createNativeUserWebConnectionLifecycleHooks,
  HIDDEN_SOCKET_PAUSE_DELAY_MS,
} from '@/lib/user-web-connection-lifecycle';

type AppState = 'active' | 'background' | 'inactive';
type ConnectivityStatus = 'online' | 'offline' | 'unknown';

// Only the no-argument factory result reads these modules; the injected-source
// cases pass their own sources. The spies are hoisted so the mock factories can
// reference them and the cases can read their call history.
const nativeMocks = vi.hoisted(() => ({
  appStateAddEventListener:
    vi.fn<(event: string, listener: (state: AppState) => void) => { remove: () => void }>(),
  subscribeCommittedConnectivityStatus: vi.fn<(listener: () => void) => () => void>(),
  getCommittedConnectivityStatus: vi.fn<() => ConnectivityStatus>(),
}));

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: nativeMocks.appStateAddEventListener },
}));

vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  subscribeCommittedConnectivityStatus: nativeMocks.subscribeCommittedConnectivityStatus,
  getCommittedConnectivityStatus: nativeMocks.getCommittedConnectivityStatus,
}));

function createSources(
  initialAppState: AppState = 'active',
  initialConnectivity: ConnectivityStatus = 'unknown'
) {
  let appState = initialAppState;
  let appStateListener: ((state: AppState) => void) | undefined = undefined;
  let connectivityStatus = initialConnectivity;
  let connectivityListener: (() => void) | undefined = undefined;
  const removeAppStateListener = vi.fn();
  const removeConnectivityListener = vi.fn();

  return {
    sources: {
      getAppState: () => appState,
      onAppStateChange: (listener: (state: AppState) => void) => {
        appStateListener = listener;
        return removeAppStateListener;
      },
      getConnectivityStatus: () => connectivityStatus,
      onConnectivityChange: (listener: () => void) => {
        connectivityListener = listener;
        return removeConnectivityListener;
      },
    },
    setAppState(nextState: AppState) {
      appState = nextState;
      appStateListener?.(nextState);
    },
    setConnectivity(nextState: ConnectivityStatus) {
      connectivityStatus = nextState;
      connectivityListener?.();
    },
    removeAppStateListener,
    removeConnectivityListener,
  };
}

describe('createNativeUserWebConnectionLifecycleHooks', () => {
  it('resumes only after the app returns to the foreground', () => {
    const native = createSources();
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onResume = vi.fn();
    const onHidden = vi.fn();
    const cleanup = hooks.onVisibilityChange?.(
      () => {
        onResume();
      },
      () => {
        onHidden();
      }
    );

    native.setAppState('background');
    native.setAppState('active');
    native.setAppState('active');
    cleanup?.();

    expect(onHidden).toHaveBeenCalledTimes(1);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(native.removeAppStateListener).toHaveBeenCalledTimes(1);
  });

  describe('with a socket connection', () => {
    type FakeSocket = {
      readyState: number;
      onmessage: ((event: { data: unknown }) => void) | null;
      onclose: ((event: { code: number }) => void) | null;
      close: () => void;
    };

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    function connectWithNativeHooks(initialAppState: AppState = 'active') {
      vi.useFakeTimers();
      const sockets: FakeSocket[] = [];
      const FakeWebSocket = Object.assign(
        vi.fn(function FakeWebSocket() {
          const socket: FakeSocket = {
            readyState: 1,
            onmessage: null,
            onclose: null,
            close: vi.fn(() => {
              socket.readyState = 3;
            }),
          };
          sockets.push(socket);
          return socket;
        }),
        { OPEN: 1, CLOSED: 3 }
      );
      vi.stubGlobal('WebSocket', FakeWebSocket);
      const native = createSources(initialAppState);
      const refreshAuth = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const transitions: string[] = [];
      const connection = createBaseConnection<string>({
        buildUrl: () => 'wss://example.test/api/user/web',
        parseMessage: data => (typeof data === 'string' ? { type: 'event', payload: data } : null),
        onEvent: payload => {
          transitions.push(`event:${payload}`);
        },
        onConnected: () => {
          transitions.push('connected');
        },
        onDisconnected: () => {
          transitions.push('disconnected');
        },
        refreshAuth,
        lifecycleHooks: createNativeUserWebConnectionLifecycleHooks(native.sources),
      });
      connection.connect();
      sockets[0]?.onmessage?.({ data: 'hello' });
      return { connection, native, refreshAuth, sockets, transitions };
    }

    it('closes the socket after the app stays in the background, and reconnects only when active', async () => {
      const { connection, native, refreshAuth, sockets, transitions } = connectWithNativeHooks();

      native.setAppState('background');
      vi.advanceTimersByTime(HIDDEN_SOCKET_PAUSE_DELAY_MS);
      expect(sockets[0]?.close).toHaveBeenCalledTimes(1);
      expect(transitions).toEqual(['connected', 'event:hello', 'disconnected']);

      native.setConnectivity('offline');
      native.setConnectivity('online');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(sockets).toHaveLength(1);
      expect(refreshAuth).not.toHaveBeenCalled();

      native.setAppState('active');
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(2);
      connection.destroy();
    });

    it('keeps the socket through a short trip out of the app', async () => {
      const { connection, native, refreshAuth, sockets } = connectWithNativeHooks();

      native.setAppState('inactive');
      vi.advanceTimersByTime(HIDDEN_SOCKET_PAUSE_DELAY_MS - 1);
      sockets[0]?.onmessage?.({ data: 'still here' });
      native.setAppState('active');
      await vi.advanceTimersByTimeAsync(HIDDEN_SOCKET_PAUSE_DELAY_MS);

      expect(sockets).toHaveLength(1);
      expect(sockets[0]?.close).not.toHaveBeenCalled();
      expect(refreshAuth).not.toHaveBeenCalled();
      connection.destroy();
    });

    it('keeps reconnecting a connection opened in the background, as a background approve needs', async () => {
      const { connection, sockets } = connectWithNativeHooks('background');

      sockets[0]?.onclose?.({ code: 1006 });
      await vi.advanceTimersByTimeAsync(60_000);

      expect(sockets.length).toBeGreaterThan(1);
      connection.destroy();
    });
  });

  it('resumes on unknown → online (first online after boot) and on offline → online', () => {
    const native = createSources();
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    // First confirmed online resumes the socket (unknown → online).
    native.setConnectivity('online');
    // A repeat online notification does not resume again.
    native.setConnectivity('online');
    // Going offline does not resume.
    native.setConnectivity('offline');
    // Recovery resumes once more (offline → online).
    native.setConnectivity('online');
    cleanup?.();

    expect(onOnline).toHaveBeenCalledTimes(2);
    expect(native.removeConnectivityListener).toHaveBeenCalledTimes(1);
  });

  it('does not resume while unknown or on unknown → offline', () => {
    const native = createSources();
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    native.setConnectivity('unknown');
    native.setConnectivity('offline');
    cleanup?.();

    expect(onOnline).not.toHaveBeenCalled();
    expect(native.removeConnectivityListener).toHaveBeenCalledTimes(1);
  });

  it('ignores the initial online baseline and resumes only on a later offline → online', () => {
    const native = createSources('active', 'online');
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    native.setConnectivity('online');
    expect(onOnline).not.toHaveBeenCalled();

    native.setConnectivity('offline');
    native.setConnectivity('online');
    expect(onOnline).toHaveBeenCalledTimes(1);
    cleanup?.();
  });

  it('treats an offline baseline as committed and resumes when connectivity returns', () => {
    const native = createSources('active', 'offline');
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    native.setConnectivity('offline');
    expect(onOnline).not.toHaveBeenCalled();

    native.setConnectivity('online');
    expect(onOnline).toHaveBeenCalledTimes(1);
    cleanup?.();
  });

  it('wires the native AppState and committed connectivity store when created without a sources argument', () => {
    const removeAppStateSubscription = vi.fn<() => void>();
    nativeMocks.appStateAddEventListener.mockReturnValue({ remove: removeAppStateSubscription });
    const removeConnectivitySubscription = vi.fn<() => void>();
    nativeMocks.getCommittedConnectivityStatus.mockReturnValue('unknown');
    nativeMocks.subscribeCommittedConnectivityStatus.mockReturnValue(
      removeConnectivitySubscription
    );

    const hooks = createNativeUserWebConnectionLifecycleHooks();

    expect(hooks.hiddenPauseDelayMs).toBe(HIDDEN_SOCKET_PAUSE_DELAY_MS);

    const onVisibilityChange = hooks.onVisibilityChange;
    if (!onVisibilityChange) {
      throw new Error('the native hooks must handle visibility changes');
    }
    const onResume = vi.fn<() => void>();
    const onHidden = vi.fn<() => void>();
    const removeVisibilityListener = onVisibilityChange(onResume, onHidden);

    expect(nativeMocks.appStateAddEventListener).toHaveBeenCalledTimes(1);
    const [eventName, appStateListener] = nativeMocks.appStateAddEventListener.mock.calls[0] ?? [];
    expect(eventName).toBe('change');
    if (!appStateListener) {
      throw new Error('AppState must receive the visibility listener');
    }

    // The listener React Native received is the one the hook drives.
    appStateListener('background');
    appStateListener('active');
    expect(onHidden).toHaveBeenCalledTimes(1);
    expect(onResume).toHaveBeenCalledTimes(1);

    removeVisibilityListener();
    expect(removeAppStateSubscription).toHaveBeenCalledTimes(1);

    const onOnline = hooks.onOnline;
    if (!onOnline) {
      throw new Error('the native hooks must handle connectivity changes');
    }
    const onOnlineCallback = vi.fn<() => void>();
    const removeOnlineListener = onOnline(onOnlineCallback);

    expect(nativeMocks.subscribeCommittedConnectivityStatus).toHaveBeenCalledTimes(1);
    const committedListener = nativeMocks.subscribeCommittedConnectivityStatus.mock.calls[0]?.[0];
    if (!committedListener) {
      throw new Error('the committed connectivity store must receive the connectivity listener');
    }

    // The store reports a transition to committed online from the unknown baseline.
    nativeMocks.getCommittedConnectivityStatus.mockReturnValue('online');
    committedListener();
    expect(onOnlineCallback).toHaveBeenCalledTimes(1);

    removeOnlineListener();
    expect(removeConnectivitySubscription).toHaveBeenCalledTimes(1);
  });
});
