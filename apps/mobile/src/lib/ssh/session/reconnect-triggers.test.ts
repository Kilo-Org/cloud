import { beforeEach, describe, expect, it, vi } from 'vitest';

import { startSshReconnectTriggers } from './reconnect-triggers';
import { resumeSshSessions } from './manager';

type NetworkListener = (state: { isConnected: boolean | null }) => void;
type AppStateListener = (state: string) => void;

const harness = vi.hoisted(() => ({
  networkListener: undefined as NetworkListener | undefined,
  appStateListener: undefined as AppStateListener | undefined,
  networkUnsubscribe: vi.fn(),
  appStateRemove: vi.fn(),
  appState: { currentState: 'active' },
}));

vi.mock('@react-native-community/netinfo', () => ({
  addEventListener: vi.fn((listener: NetworkListener) => {
    harness.networkListener = listener;
    return harness.networkUnsubscribe;
  }),
}));

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return harness.appState.currentState;
    },
    addEventListener: vi.fn((_event: string, listener: AppStateListener) => {
      harness.appStateListener = listener;
      return { remove: harness.appStateRemove };
    }),
  },
}));

vi.mock('./manager', () => ({
  resumeSshSessions: vi.fn(),
}));

const resume = vi.mocked(resumeSshSessions);

function connect(isConnected: boolean | null) {
  harness.networkListener?.({ isConnected });
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.networkListener = undefined;
  harness.appStateListener = undefined;
  harness.appState.currentState = 'active';
});

describe('startSshReconnectTriggers', () => {
  it('ignores the initial connected replay and repeated connected updates', () => {
    startSshReconnectTriggers();

    connect(true);
    connect(true);

    expect(resume).not.toHaveBeenCalled();
  });

  it('resumes only when the network transitions from disconnected to connected', () => {
    startSshReconnectTriggers();

    connect(false);
    expect(resume).not.toHaveBeenCalled();

    connect(true);
    expect(resume).toHaveBeenCalledTimes(1);

    connect(true);
    expect(resume).toHaveBeenCalledTimes(1);

    connect(false);
    connect(true);
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it('preserves the last known connectivity across transient null updates', () => {
    startSshReconnectTriggers();

    connect(true);
    connect(null);
    connect(true);
    expect(resume).not.toHaveBeenCalled();

    connect(false);
    connect(null);
    connect(true);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('resumes on foreground transitions and cleans up listeners on unsubscribe', () => {
    const stop = startSshReconnectTriggers();

    harness.appStateListener?.('background');
    expect(resume).not.toHaveBeenCalled();

    harness.appStateListener?.('active');
    expect(resume).toHaveBeenCalledTimes(1);

    stop();
    expect(harness.appStateRemove).toHaveBeenCalledTimes(1);
    expect(harness.networkUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it('scopes connectivity tracking to each trigger invocation', () => {
    startSshReconnectTriggers();
    connect(true);
    connect(false);

    startSshReconnectTriggers();
    connect(true);
    expect(resume).not.toHaveBeenCalled();

    connect(false);
    connect(true);
    expect(resume).toHaveBeenCalledTimes(1);
  });
});
