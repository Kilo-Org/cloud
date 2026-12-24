/* eslint-disable max-lines -- one suite pins account-boundary teardown verification and owner mirror ordering. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ForwardInfo, type SessionInfo } from '../../../../modules/kilo-ssh/src';
import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';
import { type SshHost } from '../hosts';
import { type LiveSession } from './live';

const HOST: SshHost = {
  id: 'host-1',
  label: 'bastion',
  hostname: '172.19.0.4',
  port: 2222,
  username: 'user',
  authMethod: 'password',
  password: null,
  keyId: null,
  jumpHostId: null,
  tmuxAttach: false,
  tmuxSessionName: null,
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  lastConnectedAt: null,
};

const nativeSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  sessionId: 'session-1',
  appSessionId: 'app-session-1',
  viaSessionId: null,
  host: HOST.hostname,
  port: HOST.port,
  username: HOST.username,
  shellIds: ['shell-1'],
  sftpIds: [],
  forwardIds: [],
  ...overrides,
});

function liveEntry(id: string, authEpoch: number, nativeSessionId: string | null): LiveSession {
  return {
    id,
    authEpoch,
    host: HOST,
    nativeSessionId,
    attempt: 1,
    reconnecting: false,
    timer: null,
    hostKey: null,
    prompts: null,
    passwords: new Map(),
    authHostId: null,
    jumpSessionIds: [],
    passphrase: null,
    connecting: false,
    attemptAbort: null,
    connectAttemptId: null,
  };
}

async function tick(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(() => {
    resolve(undefined);
  }, 10);
  await promise;
}

const telemetryMock = vi.hoisted(() => ({ captureTelemetry: vi.fn() }));

const state = vi.hoisted(() => ({
  sessions: [] as SessionInfo[],
  forwards: [] as ForwardInfo[],
  secureStore: new Map<string, string>(),
  sshPackageError: false,
  listForwardsError: false,
  listSessionsError: false,
  forwardsTeardownGates: [] as Promise<void>[],
  forwardsTeardownCalls: 0,
  setItemGate: null as Promise<undefined> | null,
  onSetItem: null as (() => void) | null,
  adoptForwards: vi.fn(),
  disconnect: vi.fn<(sessionId: string) => Promise<void>>(),
  listSessions: vi.fn<() => Promise<SessionInfo[]>>(),
  listForwards: vi.fn<() => Promise<ForwardInfo[]>>(),
  clearSshStore: vi.fn<() => Promise<void>>(),
  clearSshStoreError: false,
  clearSshStoreGate: null as Promise<void> | null,
  closeShell: vi.fn<(shellId: string) => void>(),
  closeSftp: vi.fn<(sftpId: string) => Promise<void>>(),
  stopForwardById: vi.fn<(forwardId: string) => Promise<void>>(),
}));

vi.mock('../../../../modules/kilo-ssh/src', () => ({}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn((key: string) => Promise.resolve(state.secureStore.get(key) ?? null)),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    state.onSetItem?.();
    if (state.setItemGate !== null) {
      const gate = state.setItemGate;
      state.setItemGate = null;
      await gate;
    }
    state.secureStore.set(key, value);
  }),
  deleteItemAsync: vi.fn((key: string) => {
    state.secureStore.delete(key);
    return Promise.resolve();
  }),
}));

vi.mock('../native', () => ({
  nativeErrorCode: () => null,
  sshPackage: () =>
    state.sshPackageError
      ? Promise.reject(new Error('native package unavailable'))
      : Promise.resolve({
          listSessions: state.listSessions,
          listForwards: state.listForwards,
          disconnect: state.disconnect,
          closeShell: state.closeShell,
          closeSftp: state.closeSftp,
          stopForwardById: state.stopForwardById,
          addSshListener: () => ({ remove: () => undefined }),
        }),
}));

vi.mock('../store', () => ({
  clearSshStore: state.clearSshStore,
  sshDatabase: () => Promise.resolve({}),
}));
vi.mock('@/lib/telemetry/error-sink', () => telemetryMock);
vi.mock('../hosts', () => ({
  getHost: vi.fn(),
  listHosts: () => [HOST],
  updateHost: vi.fn(),
}));
vi.mock('../forwards', () => ({ listForwardsForHost: () => [] }));
vi.mock('../forwards-runtime', () => ({
  clearAllSessionForwards: vi.fn(() => {
    const gate = state.forwardsTeardownGates[state.forwardsTeardownCalls];
    state.forwardsTeardownCalls += 1;
    return gate ?? Promise.resolve();
  }),
  adoptForwards: state.adoptForwards,
  autoStartForwards: vi.fn(),
  handleForwardError: vi.fn(),
  resetSessionForwards: () => Promise.resolve(),
}));
vi.mock('../files/cache-cleanup', () => ({ clearSshFileCaches: vi.fn() }));
vi.mock('../files/transfers-state', () => ({ clearAllTransfers: vi.fn() }));
vi.mock('./biometric-state', () => ({ resetKeyAccess: vi.fn() }));
vi.mock('./idle-notify', () => ({
  clearIdleNotify: vi.fn(),
  forgetIdleNotify: vi.fn(),
}));
vi.mock('../keys', () => ({ getKey: vi.fn() }));
vi.mock('../id', () => ({ newId: () => 'generated-id' }));
vi.mock('../analytics', () => ({
  trackSshConnectFailed: vi.fn(),
  trackSshConnectSucceeded: vi.fn(),
  trackSshReconnect: vi.fn(),
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));
vi.mock('../known-hosts', () => ({ findKnownHosts: vi.fn(), trustHostKey: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.sessions = [];
  state.forwards = [];
  state.secureStore.clear();
  state.sshPackageError = false;
  state.listForwardsError = false;
  state.listSessionsError = false;
  state.forwardsTeardownGates = [];
  state.forwardsTeardownCalls = 0;
  state.setItemGate = null;
  state.onSetItem = null;
  state.adoptForwards.mockClear();
  state.clearSshStoreError = false;
  state.clearSshStoreGate = null;
  state.clearSshStore.mockReset();
  state.clearSshStore.mockImplementation(async () => {
    if (state.clearSshStoreGate !== null) {
      await state.clearSshStoreGate;
    }
    if (state.clearSshStoreError) {
      throw new Error('database unavailable');
    }
  });
  state.disconnect.mockImplementation(sessionId => {
    state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    return Promise.resolve();
  });
  state.listSessions.mockImplementation(() =>
    state.listSessionsError
      ? Promise.reject(new Error('registry unavailable'))
      : Promise.resolve(state.sessions)
  );
  state.listForwards.mockImplementation(() =>
    state.listForwardsError
      ? Promise.reject(new Error('forwards unavailable'))
      : Promise.resolve(state.forwards)
  );
  state.closeShell.mockImplementation(() => undefined);
  state.closeSftp.mockResolvedValue(undefined);
  state.stopForwardById.mockImplementation(forwardId => {
    state.forwards = state.forwards.filter(forward => forward.forwardId !== forwardId);
    return Promise.resolve();
  });
});

describe('SSH account-boundary teardown owner verification', () => {
  it('does not overwrite the persisted owner while native teardown is in flight', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native' })];
    const disconnectGate = Promise.withResolvers<undefined>();
    state.disconnect.mockImplementationOnce(async sessionId => {
      await disconnectGate.promise;
      state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    });
    const { recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    const clearing = clearSshSessions();
    await vi.waitFor(() => {
      expect(state.disconnect).toHaveBeenCalledWith('user-a-native');
    });

    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    disconnectGate.resolve(undefined);
    await clearing;

    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-b');
  });

  it('keeps the previous owner when a clear starts while rehydration flushes ownership', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native', appSessionId: 'user-a-app' })];
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { markPreRuntimeSshOwnerVerified, recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');
    const { rehydrateSshSessions } = await import('./rehydrate');

    // Verify the persisted owner first so the rehydration write suspends on the
    // secure-store gate before any owner verification runs.
    await markPreRuntimeSshOwnerVerified();
    const setGate = Promise.withResolvers<undefined>();
    const setStarted = Promise.withResolvers<undefined>();
    state.setItemGate = setGate.promise;
    state.onSetItem = () => {
      setStarted.resolve(undefined);
    };

    const rehydrating = rehydrateSshSessions({
      ownerUserId: 'user-a',
      authEpoch: currentAuthEpoch(),
    });
    await setStarted.promise;

    // A clear starts while rehydration awaits its deferred owner write; make
    // native verification fail so the clear pass stays pending.
    state.listSessionsError = true;
    const clearing = clearSshSessions();
    setGate.resolve(undefined);
    await Promise.all([rehydrating, clearing]);

    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('keeps the previous owner when an empty-registry rehydration overlaps a pending clear', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    const listStarted = Promise.withResolvers<undefined>();
    const listGate = Promise.withResolvers<SessionInfo[]>();
    state.listSessions.mockImplementationOnce(() => {
      listStarted.resolve(undefined);
      return listGate.promise;
    });
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const rehydrating = rehydrateSshSessions({
      ownerUserId: 'user-a',
      authEpoch: currentAuthEpoch(),
    });
    await listStarted.promise;
    state.listSessionsError = true;
    const clearing = clearSshSessions();
    listGate.resolve([]);
    await Promise.all([rehydrating, clearing]);

    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('does not verify ownership while a clear pass is pending', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native' })];
    const disconnectGate = Promise.withResolvers<undefined>();
    state.disconnect.mockImplementationOnce(async sessionId => {
      await disconnectGate.promise;
      state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    });
    const { clearSshSessionOwner, markPreRuntimeSshOwnerVerified, recordSshSessionOwner } =
      await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    const clearing = clearSshSessions();
    await vi.waitFor(() => {
      expect(state.disconnect).toHaveBeenCalledWith('user-a-native');
    });
    await clearSshSessionOwner();
    await markPreRuntimeSshOwnerVerified();
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    disconnectGate.resolve(undefined);
    await clearing;
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-b');
  });

  it('fails closed when a disconnected tracked session remains in the registry', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'stuck-native', appSessionId: 'stuck-app' })];
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { live } = await import('./live');
    live.set('stuck-app', liveEntry('stuck-app', currentAuthEpoch(), 'stuck-native'));
    state.disconnect.mockResolvedValue(undefined);
    const { recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    await clearSshSessions();

    expect(
      state.disconnect.mock.calls.filter(([sessionId]) => sessionId === 'stuck-native')
    ).toHaveLength(2);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('fails closed when listing registry sessions rejects', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.listSessionsError = true;
    const { recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    await clearSshSessions();

    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('fails closed when listing registry forwards rejects', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.listForwardsError = true;
    const { recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    await clearSshSessions();

    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('waits for tracked forward teardown before sweeping the native registry', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native' })];
    const forwardsGate = Promise.withResolvers<undefined>();
    state.forwardsTeardownGates = [forwardsGate.promise];
    const { clearSshSessions } = await import('./teardown');

    const clearing = clearSshSessions();
    await vi.waitFor(() => {
      expect(state.forwardsTeardownCalls).toBe(1);
    });
    await tick();

    expect(state.listSessions).not.toHaveBeenCalled();
    expect(state.listForwards).not.toHaveBeenCalled();
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    forwardsGate.resolve(undefined);
    await clearing;

    expect(state.listSessions).toHaveBeenCalled();
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('prevents a superseded clear pass from verifying a newer clear', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native' })];
    const disconnectGate = Promise.withResolvers<undefined>();
    state.disconnect.mockImplementationOnce(async sessionId => {
      await disconnectGate.promise;
      state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    });
    const secondForwardsGate = Promise.withResolvers<undefined>();
    state.forwardsTeardownGates = [Promise.resolve(), secondForwardsGate.promise];
    const { recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    const first = clearSshSessions();
    await vi.waitFor(() => {
      expect(state.disconnect).toHaveBeenCalledWith('user-a-native');
    });
    const second = clearSshSessions();
    disconnectGate.resolve(undefined);
    await first;
    await tick();

    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    secondForwardsGate.resolve(undefined);
    await second;

    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-b');
  });

  it('fails closed when an in-flight native connect outlives the drain bound', async () => {
    vi.useFakeTimers();
    try {
      state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
      const inFlight = Promise.withResolvers<undefined>();
      const { trackInFlightConnect } = await import('./native-teardown');
      void trackInFlightConnect(inFlight.promise);
      const { clearSshSessions } = await import('./teardown');

      const clearing = clearSshSessions();
      await vi.advanceTimersByTimeAsync(2000);
      await clearing;

      expect(state.listSessions).toHaveBeenCalled();
      expect(state.listForwards).toHaveBeenCalled();
      expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
      inFlight.resolve(undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears persisted SSH tables even when the native package fails to load', async () => {
    state.sshPackageError = true;
    const { clearSshSessions } = await import('./teardown');

    await clearSshSessions();

    expect(state.clearSshStore).toHaveBeenCalledTimes(1);
  });

  it('clears persisted SSH tables when listing native sessions fails', async () => {
    state.listSessionsError = true;
    const { clearSshSessions } = await import('./teardown');

    await clearSshSessions();

    expect(state.clearSshStore).toHaveBeenCalledTimes(1);
  });

  it('reports a persisted SSH table clear failure without rejecting teardown', async () => {
    state.clearSshStoreError = true;
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native' })];
    const { recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    await expect(clearSshSessions()).resolves.toBeUndefined();

    expect(state.disconnect).toHaveBeenCalledWith('user-a-native');
    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        tags: { 'error.subsystem': 'ssh', 'error.operation': 'clear-store' },
      })
    );
    // The persisted owner marker stays in place so a later clean pass retries cleanup.
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('keeps teardown and waitForSshClear pending until persisted SSH cleanup settles', async () => {
    state.sessions = [nativeSession({ sessionId: 'user-a-native' })];
    const storeGate = Promise.withResolvers<undefined>();
    state.clearSshStoreGate = storeGate.promise;
    const { waitForSshClear } = await import('./native-teardown');
    const { clearSshSessions } = await import('./teardown');

    const clearing = clearSshSessions();
    let cleared = false;
    const trackCleared = (async () => {
      await clearing;
      cleared = true;
    })();
    await vi.waitFor(() => {
      expect(state.clearSshStore).toHaveBeenCalledTimes(1);
    });
    let waited = false;
    const trackWaited = (async () => {
      await waitForSshClear();
      waited = true;
    })();
    await tick();

    expect(cleared).toBe(false);
    expect(waited).toBe(false);

    storeGate.resolve(undefined);
    await Promise.all([trackCleared, trackWaited]);

    expect(cleared).toBe(true);
    expect(waited).toBe(true);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('waits for tracked forward teardown when the native package fails to load', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sshPackageError = true;
    const forwardsGate = Promise.withResolvers<undefined>();
    state.forwardsTeardownGates = [forwardsGate.promise];
    const { markPreRuntimeSshOwnerVerified, recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');
    const { enqueueSshClear } = await import('./native-teardown');

    await recordSshSessionOwner('user-a');
    await markPreRuntimeSshOwnerVerified();

    const clearing = clearSshSessions();
    let queuedRan = false;
    const queued = enqueueSshClear(() => {
      queuedRan = true;
      return Promise.resolve();
    });
    await tick();

    expect(queuedRan).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    forwardsGate.resolve(undefined);
    await Promise.all([clearing, queued]);

    expect(queuedRan).toBe(true);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('keeps the owner mirror and removes prior-account resources when a later account rehydrates in the same runtime', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native', appSessionId: 'user-a-app' })];
    state.forwards = [
      {
        forwardId: 'user-a-forward',
        sessionId: 'user-a-native',
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        port: 8080,
      },
    ];
    state.disconnect.mockRejectedValueOnce(new Error('disconnect unavailable'));
    state.stopForwardById.mockRejectedValueOnce(new Error('forward stop unavailable'));
    const { markPreRuntimeSshOwnerVerified, recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    await recordSshSessionOwner('user-a');
    await markPreRuntimeSshOwnerVerified();
    await clearSshSessions();

    expect(state.sessions).toHaveLength(1);
    expect(state.forwards).toHaveLength(1);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');
    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(state.sessions).toEqual([]);
    expect(state.forwards).toEqual([]);
    expect(state.adoptForwards).not.toHaveBeenCalled();
    expect(store.sessionById('user-a-app')).toBeNull();
  });

  it('removes prior-account resources after a failed clear and JavaScript reload', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native', appSessionId: 'user-a-app' })];
    state.forwards = [
      {
        forwardId: 'user-a-forward',
        sessionId: 'user-a-native',
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        port: 8080,
      },
    ];
    state.disconnect.mockRejectedValueOnce(new Error('disconnect unavailable'));
    state.stopForwardById.mockRejectedValueOnce(new Error('forward stop unavailable'));
    const { markPreRuntimeSshOwnerVerified, recordSshSessionOwner } = await import('./owner');
    const { clearSshSessions } = await import('./teardown');

    await recordSshSessionOwner('user-a');
    await markPreRuntimeSshOwnerVerified();
    await clearSshSessions();
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    vi.resetModules();
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');
    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(state.sessions).toEqual([]);
    expect(state.forwards).toEqual([]);
    expect(state.adoptForwards).not.toHaveBeenCalled();
    expect(store.sessionById('user-a-app')).toBeNull();
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });
});
