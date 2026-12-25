import { beforeEach, describe, expect, it, vi } from 'vitest';

import { startSshReconnectTriggers } from './reconnect-triggers';

const state = vi.hoisted(() => ({
  appStateListeners: new Set<(value: string) => void>(),
  networkListeners: new Set<(value: { isConnected: boolean | null }) => void>(),
  appStateRemove: vi.fn(),
  networkUnsubscribe: vi.fn(),
  resumeSshSessions: vi.fn(),
}));

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: vi.fn((_event: string, listener: (value: string) => void) => {
      state.appStateListeners.add(listener);
      return {
        remove: () => {
          state.appStateListeners.delete(listener);
          state.appStateRemove();
        },
      };
    }),
  },
}));

vi.mock('@react-native-community/netinfo', () => ({
  addEventListener: vi.fn((listener: (value: { isConnected: boolean | null }) => void) => {
    state.networkListeners.add(listener);
    return () => {
      state.networkListeners.delete(listener);
      state.networkUnsubscribe();
    };
  }),
}));

vi.mock('./manager', () => ({ resumeSshSessions: state.resumeSshSessions }));

function emitNetwork(isConnected: boolean | null): void {
  for (const listener of state.networkListeners) {
    listener({ isConnected });
  }
}

function emitAppState(nextState: string): void {
  for (const listener of state.appStateListeners) {
    listener(nextState);
  }
}

beforeEach(() => {
  state.appStateListeners.clear();
  state.networkListeners.clear();
  state.appStateRemove.mockClear();
  state.networkUnsubscribe.mockClear();
  state.resumeSshSessions.mockClear();
});

describe('startSshReconnectTriggers', () => {
  it('does not resume on the initial replay of a connected state', () => {
    const stop = startSshReconnectTriggers();

    emitNetwork(true);

    expect(state.resumeSshSessions).not.toHaveBeenCalled();
    stop();
  });

  it('ignores duplicate connected updates after the baseline', () => {
    const stop = startSshReconnectTriggers();
    emitNetwork(true);

    emitNetwork(true);
    emitNetwork(true);
    emitNetwork(true);

    expect(state.resumeSshSessions).not.toHaveBeenCalled();
    stop();
  });

  it('does not resume when an unknown state precedes the first connected update', () => {
    const stop = startSshReconnectTriggers();

    emitNetwork(null);
    emitNetwork(true);

    expect(state.resumeSshSessions).not.toHaveBeenCalled();
    stop();
  });

  it('does not resume when a transient unknown state sits between connected updates', () => {
    const stop = startSshReconnectTriggers();
    emitNetwork(true);

    emitNetwork(null);
    emitNetwork(true);

    expect(state.resumeSshSessions).not.toHaveBeenCalled();
    stop();
  });

  it('preserves a disconnected baseline across an unknown state and resumes once on reconnect', () => {
    const stop = startSshReconnectTriggers();
    emitNetwork(false);

    emitNetwork(null);
    emitNetwork(true);

    expect(state.resumeSshSessions).toHaveBeenCalledTimes(1);
    stop();
  });

  it('resumes once per disconnected-to-connected transition across repeated cycles', () => {
    const stop = startSshReconnectTriggers();
    emitNetwork(true);
    emitNetwork(false);
    emitNetwork(true);
    emitNetwork(true);
    emitNetwork(false);
    emitNetwork(null);
    emitNetwork(true);

    expect(state.resumeSshSessions).toHaveBeenCalledTimes(2);
    stop();
  });

  it('resumes once when the first baseline is disconnected and then connects', () => {
    const stop = startSshReconnectTriggers();

    emitNetwork(false);
    emitNetwork(true);

    expect(state.resumeSshSessions).toHaveBeenCalledTimes(1);
    stop();
  });

  it('keeps AppState foreground resumes and unsubscribes both listeners on cleanup', () => {
    const stop = startSshReconnectTriggers();

    emitAppState('background');
    emitAppState('active');
    emitAppState('active');
    emitAppState('inactive');
    emitAppState('active');

    expect(state.resumeSshSessions).toHaveBeenCalledTimes(2);

    stop();

    expect(state.appStateRemove).toHaveBeenCalledTimes(1);
    expect(state.networkUnsubscribe).toHaveBeenCalledTimes(1);
    expect(state.appStateListeners.size).toBe(0);
    expect(state.networkListeners.size).toBe(0);

    emitNetwork(false);
    emitNetwork(true);
    expect(state.resumeSshSessions).toHaveBeenCalledTimes(2);
  });

  it('work scales with disconnected-to-connected transitions rather than connected updates', () => {
    const transitions = 5;
    const duplicateConnectedUpdates = 200;
    const stop = startSshReconnectTriggers();
    emitNetwork(true);

    for (let transition = 0; transition < transitions; transition += 1) {
      emitNetwork(false);
      emitNetwork(true);
      for (let duplicate = 0; duplicate < duplicateConnectedUpdates; duplicate += 1) {
        emitNetwork(true);
      }
    }

    expect(state.resumeSshSessions).toHaveBeenCalledTimes(transitions);
    stop();
  });
});
