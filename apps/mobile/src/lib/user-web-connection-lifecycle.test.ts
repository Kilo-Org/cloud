import { createBaseConnection } from '@kilocode/cloud-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createNativeUserWebConnectionLifecycleHooks,
  HIDDEN_SOCKET_PAUSE_DELAY_MS,
} from '@/lib/user-web-connection-lifecycle';

type AppState = 'active' | 'background' | 'inactive';
type CommittedConnectivity = 'online' | 'offline' | 'unknown';

// Only the no-argument factory result reads these modules; the injected-source
// cases pass their own sources. The spies are hoisted so the mock factories can
// reference them and the cases can read their call history.
const nativeMocks = vi.hoisted(() => ({
  appStateAddEventListener:
    vi.fn<(event: string, listener: (state: AppState) => void) => { remove: () => void }>(),
  netInfoAddEventListener: vi.fn(),
  getCommittedConnectivityStatus: vi.fn<() => CommittedConnectivity>(() => 'unknown'),
  subscribeCommittedConnectivityStatus: vi.fn<(listener: () => void) => () => void>(),
}));

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: nativeMocks.appStateAddEventListener },
}));

vi.mock('@react-native-community/netinfo', () => ({
  addEventListener: nativeMocks.netInfoAddEventListener,
}));

vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: nativeMocks.getCommittedConnectivityStatus,
  subscribeCommittedConnectivityStatus: nativeMocks.subscribeCommittedConnectivityStatus,
}));

function createSources(initialAppState: AppState = 'active') {
  let appState = initialAppState;
  let committedStatus: CommittedConnectivity = 'unknown';
  let appStateListener: ((state: AppState) => void) | undefined = undefined;
  const connectivityListeners = new Set<() => void>();
  const removeAppStateListener = vi.fn();
  const removeConnectivityListener = vi.fn();

  return {
    sources: {
      getAppState: () => appState,
      onAppStateChange: (listener: (state: AppState) => void) => {
        appStateListener = listener;
        return removeAppStateListener;
      },
      getConnectivityStatus: () => committedStatus,
      onConnectivityChange: (listener: () => void) => {
        connectivityListeners.add(listener);
        return () => {
          connectivityListeners.delete(listener);
          removeConnectivityListener();
        };
      },
    },
    setAppState(nextState: AppState) {
      appState = nextState;
      appStateListener?.(nextState);
    },
    setCommittedConnectivity(nextStatus: CommittedConnectivity) {
      committedStatus = nextStatus;
      for (const listener of connectivityListeners) {
        listener();
      }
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

      native.setCommittedConnectivity('offline');
      native.setCommittedConnectivity('online');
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

    // Boot is unknown: no resume until committed connectivity is online.
    native.setCommittedConnectivity('online');
    // A repeat online notification does not resume again.
    native.setCommittedConnectivity('online');
    // Going offline does not resume.
    native.setCommittedConnectivity('offline');
    // Recovery resumes once more (offline → online).
    native.setCommittedConnectivity('online');
    cleanup?.();

    expect(onOnline).toHaveBeenCalledTimes(2);
    expect(native.removeConnectivityListener).toHaveBeenCalledTimes(1);
  });

  it('does not resume on unknown → offline', () => {
    const native = createSources();
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    native.setCommittedConnectivity('offline');
    cleanup?.();

    expect(onOnline).not.toHaveBeenCalled();
    expect(native.removeConnectivityListener).toHaveBeenCalledTimes(1);
  });

  it('does not resume on online → unknown but resumes when committed connectivity returns', () => {
    const native = createSources();
    native.setCommittedConnectivity('online');
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    native.setCommittedConnectivity('unknown');
    expect(onOnline).not.toHaveBeenCalled();

    native.setCommittedConnectivity('online');
    expect(onOnline).toHaveBeenCalledTimes(1);
    cleanup?.();
  });

  it('ignores the baseline online state and resumes only on a later offline → online', () => {
    const native = createSources();
    native.setCommittedConnectivity('online');
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    expect(onOnline).not.toHaveBeenCalled();

    native.setCommittedConnectivity('offline');
    native.setCommittedConnectivity('online');
    expect(onOnline).toHaveBeenCalledTimes(1);
    cleanup?.();
  });

  it('treats a baseline offline state as the baseline and resumes when connectivity returns', () => {
    const native = createSources();
    native.setCommittedConnectivity('offline');
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    expect(onOnline).not.toHaveBeenCalled();

    native.setCommittedConnectivity('online');
    expect(onOnline).toHaveBeenCalledTimes(1);
    cleanup?.();
  });

  it('wires the committed connectivity store and native AppState when created without a sources argument', () => {
    const removeAppStateSubscription = vi.fn<() => void>();
    nativeMocks.appStateAddEventListener.mockReturnValue({ remove: removeAppStateSubscription });
    const removeOnlineListener = vi.fn<() => void>();
    nativeMocks.subscribeCommittedConnectivityStatus.mockReturnValue(removeOnlineListener);
    let committedStatus: CommittedConnectivity = 'unknown';
    nativeMocks.getCommittedConnectivityStatus.mockImplementation(() => committedStatus);

    const hooks = createNativeUserWebConnectionLifecycleHooks();

    expect(hooks.hiddenPauseDelayMs).toBe(HIDDEN_SOCKET_PAUSE_DELAY_MS);
    expect(nativeMocks.netInfoAddEventListener).not.toHaveBeenCalled();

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
    const removeOnlineListenerForHook = onOnline(onOnlineCallback);

    expect(nativeMocks.getCommittedConnectivityStatus).toHaveBeenCalled();
    expect(nativeMocks.subscribeCommittedConnectivityStatus).toHaveBeenCalledTimes(1);
    expect(nativeMocks.netInfoAddEventListener).not.toHaveBeenCalled();
    const connectivityListener =
      nativeMocks.subscribeCommittedConnectivityStatus.mock.calls[0]?.[0];
    if (!connectivityListener) {
      throw new Error('the committed connectivity store must receive the listener');
    }

    // Committed offline is the baseline; only a committed offline → online
    // transition resumes the socket.
    committedStatus = 'offline';
    connectivityListener();
    committedStatus = 'online';
    connectivityListener();
    connectivityListener();
    expect(onOnlineCallback).toHaveBeenCalledTimes(1);

    removeOnlineListenerForHook();
    expect(removeOnlineListener).toHaveBeenCalledTimes(1);
  });
});
