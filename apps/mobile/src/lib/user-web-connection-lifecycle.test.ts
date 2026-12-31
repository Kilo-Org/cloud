import { createBaseConnection } from '@kilocode/cloud-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNativeUserWebConnectionLifecycleHooks,
  HIDDEN_SOCKET_PAUSE_DELAY_MS,
} from '@/lib/user-web-connection-lifecycle';

type AppState = 'active' | 'background' | 'inactive';
type ConnectivityState = { isConnected: boolean | null; isInternetReachable: boolean | null };
type BannerState = 'online' | 'offline' | 'unknown';

// Only the no-argument factory result reads these modules; the injected-source
// cases pass their own sources. The spies are hoisted so the mock factories can
// reference them and the cases can read their call history.
const nativeMocks = vi.hoisted(() => ({
  appStateAddEventListener:
    vi.fn<(event: string, listener: (state: AppState) => void) => { remove: () => void }>(),
  netInfoAddEventListener: vi.fn<(listener: (state: ConnectivityState) => void) => () => void>(),
}));

const committedConnectivity = vi.hoisted(() => {
  let state: BannerState = 'unknown';
  const listeners = new Set<() => void>();
  return {
    reset() {
      state = 'unknown';
      listeners.clear();
    },
    get(): BannerState {
      return state;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(next: BannerState) {
      state = next;
      for (const listener of listeners) {
        listener();
      }
    },
    listenerCount(): number {
      return listeners.size;
    },
  };
});

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: nativeMocks.appStateAddEventListener },
}));

vi.mock('@react-native-community/netinfo', () => ({
  addEventListener: nativeMocks.netInfoAddEventListener,
}));

vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => committedConnectivity.get(),
  subscribeCommittedConnectivityStatus: (listener: () => void) =>
    committedConnectivity.subscribe(listener),
}));

function createSources(initialAppState: AppState = 'active') {
  let appState = initialAppState;
  let appStateListener: ((state: AppState) => void) | undefined = undefined;
  const removeAppStateListener = vi.fn();

  return {
    sources: {
      getAppState: () => appState,
      onAppStateChange: (listener: (state: AppState) => void) => {
        appStateListener = listener;
        return removeAppStateListener;
      },
    },
    setAppState(nextState: AppState) {
      appState = nextState;
      appStateListener?.(nextState);
    },
    removeAppStateListener,
  };
}

describe('createNativeUserWebConnectionLifecycleHooks', () => {
  beforeEach(() => {
    committedConnectivity.reset();
  });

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

      committedConnectivity.emit('offline');
      committedConnectivity.emit('online');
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

    committedConnectivity.emit('unknown');
    committedConnectivity.emit('online');
    committedConnectivity.emit('online');
    committedConnectivity.emit('offline');
    committedConnectivity.emit('online');
    cleanup?.();

    expect(onOnline).toHaveBeenCalledTimes(2);
    expect(committedConnectivity.listenerCount()).toBe(0);
  });

  it('does not resume while unknown or on unknown → offline', () => {
    const native = createSources();
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    committedConnectivity.emit('unknown');
    committedConnectivity.emit('offline');
    cleanup?.();

    expect(onOnline).not.toHaveBeenCalled();
    expect(committedConnectivity.listenerCount()).toBe(0);
  });

  it('ignores an online subscription baseline and resumes only on a later offline → online', () => {
    const native = createSources();
    committedConnectivity.emit('online');
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    expect(onOnline).not.toHaveBeenCalled();

    committedConnectivity.emit('offline');
    committedConnectivity.emit('online');
    expect(onOnline).toHaveBeenCalledTimes(1);
    cleanup?.();
  });

  it('treats an offline subscription baseline as the baseline and resumes when connectivity returns', () => {
    const native = createSources();
    committedConnectivity.emit('offline');
    const hooks = createNativeUserWebConnectionLifecycleHooks(native.sources);
    const onOnline = vi.fn();
    const cleanup = hooks.onOnline?.(() => {
      onOnline();
    });

    expect(onOnline).not.toHaveBeenCalled();

    committedConnectivity.emit('online');
    expect(onOnline).toHaveBeenCalledTimes(1);
    cleanup?.();
  });

  it('wires the native AppState and committed connectivity sources when created without a sources argument', () => {
    const removeAppStateSubscription = vi.fn<() => void>();
    nativeMocks.appStateAddEventListener.mockReturnValue({ remove: removeAppStateSubscription });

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

    expect(committedConnectivity.listenerCount()).toBe(1);
    expect(nativeMocks.netInfoAddEventListener).not.toHaveBeenCalled();

    // Offline is the baseline, so only the recovery after it resumes a socket.
    committedConnectivity.emit('offline');
    committedConnectivity.emit('online');
    expect(onOnlineCallback).toHaveBeenCalledTimes(1);

    removeOnlineListener();
    expect(committedConnectivity.listenerCount()).toBe(0);
  });
});
