import { beforeEach, describe, expect, it, vi } from 'vitest';

import { startSshReconnectTriggers } from './reconnect-triggers';

const mocks = vi.hoisted(() => ({
  resumeSshSessions: vi.fn(),
  networkListener: null as ((state: { isConnected: boolean | null }) => void) | null,
  unsubscribeNetwork: vi.fn(),
  appStateListener: null as ((state: string) => void) | null,
  removeAppStateListener: vi.fn(),
}));

vi.mock('./manager', () => ({ resumeSshSessions: mocks.resumeSshSessions }));

vi.mock('@react-native-community/netinfo', () => ({
  addEventListener: vi.fn((listener: (state: { isConnected: boolean | null }) => void) => {
    mocks.networkListener = listener;
    return mocks.unsubscribeNetwork;
  }),
}));

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
      mocks.appStateListener = listener;
      return { remove: mocks.removeAppStateListener };
    }),
  },
}));

function emitNetwork(isConnected: boolean | null): void {
  mocks.networkListener?.({ isConnected });
}

describe('startSshReconnectTriggers', () => {
  beforeEach(() => {
    mocks.resumeSshSessions.mockReset();
    mocks.unsubscribeNetwork.mockReset();
    mocks.removeAppStateListener.mockReset();
    mocks.networkListener = null;
    mocks.appStateListener = null;
  });

  it('does not resume on the initial connected replay', () => {
    startSshReconnectTriggers();
    emitNetwork(true);
    expect(mocks.resumeSshSessions).not.toHaveBeenCalled();
  });

  it('does not resume on repeated connected updates', () => {
    startSshReconnectTriggers();
    emitNetwork(true);
    emitNetwork(true);
    emitNetwork(true);
    expect(mocks.resumeSshSessions).not.toHaveBeenCalled();
  });

  it('resumes once when connectivity returns from false to true', () => {
    startSshReconnectTriggers();
    emitNetwork(true);
    emitNetwork(false);
    emitNetwork(true);
    expect(mocks.resumeSshSessions).toHaveBeenCalledTimes(1);
  });

  it('ignores unknown connectivity updates without losing the previous state', () => {
    startSshReconnectTriggers();
    emitNetwork(true);
    emitNetwork(null);
    emitNetwork(true);
    expect(mocks.resumeSshSessions).not.toHaveBeenCalled();

    startSshReconnectTriggers();
    emitNetwork(null);
    emitNetwork(true);
    expect(mocks.resumeSshSessions).not.toHaveBeenCalled();

    startSshReconnectTriggers();
    emitNetwork(false);
    emitNetwork(null);
    emitNetwork(true);
    expect(mocks.resumeSshSessions).toHaveBeenCalledTimes(1);
  });

  it('resumes once per disconnected-to-connected cycle', () => {
    startSshReconnectTriggers();
    emitNetwork(true);
    emitNetwork(false);
    emitNetwork(true);
    emitNetwork(true);
    emitNetwork(false);
    emitNetwork(true);
    expect(mocks.resumeSshSessions).toHaveBeenCalledTimes(2);
  });

  it('resumes when returning to the foreground and cleans up both listeners', () => {
    const stop = startSshReconnectTriggers();
    mocks.appStateListener?.('background');
    mocks.appStateListener?.('active');
    expect(mocks.resumeSshSessions).toHaveBeenCalledTimes(1);

    stop();
    expect(mocks.removeAppStateListener).toHaveBeenCalledOnce();
    expect(mocks.unsubscribeNetwork).toHaveBeenCalledOnce();
  });
});
