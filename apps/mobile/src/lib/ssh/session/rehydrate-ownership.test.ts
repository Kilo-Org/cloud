/* eslint-disable max-lines -- one suite pins ownership races and clear-barrier serialization for rehydration. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ForwardInfo, type SessionInfo } from '../../../../modules/kilo-ssh/src';
import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';
import { type SshHost } from '../hosts';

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

const state = vi.hoisted(() => ({
  sessions: [] as SessionInfo[],
  forwards: [] as ForwardInfo[],
  secureStore: new Map<string, string>(),
  failNextGetItem: false,
  getItemGate: null as Promise<string | null> | null,
  onGetItem: null as (() => void) | null,
  setItemGate: null as Promise<undefined> | null,
  onSetItem: null as (() => void) | null,
  listSessionsGate: null as Promise<SessionInfo[]> | null,
  disconnect: vi.fn<(sessionId: string) => Promise<void>>(),
  closeShell: vi.fn<(shellId: string) => void>(),
  closeSftp: vi.fn<(sftpId: string) => Promise<void>>(),
  stopForwardById: vi.fn<(forwardId: string) => Promise<void>>(),
}));

vi.mock('../../../../modules/kilo-ssh/src', () => ({}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn((key: string) => {
    state.onGetItem?.();
    if (state.getItemGate !== null) {
      const gate = state.getItemGate;
      state.getItemGate = null;
      return gate;
    }
    if (state.failNextGetItem) {
      state.failNextGetItem = false;
      return Promise.reject(new Error('keychain read error'));
    }
    return Promise.resolve(state.secureStore.get(key) ?? null);
  }),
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
  sshPackage: () =>
    Promise.resolve({
      listSessions: () => {
        const gate = state.listSessionsGate;
        state.listSessionsGate = null;
        return gate ?? Promise.resolve(state.sessions);
      },
      listForwards: () => Promise.resolve(state.forwards),
      stopForwardById: state.stopForwardById,
      disconnect: state.disconnect,
      closeShell: state.closeShell,
      closeSftp: state.closeSftp,
    }),
}));

vi.mock('../store', () => ({ sshDatabase: () => Promise.resolve({}) }));
vi.mock('../hosts', () => ({ listHosts: () => [HOST] }));
vi.mock('../forwards', () => ({ listForwards: () => [] }));
vi.mock('../forwards-runtime', () => ({
  adoptForwards: () => undefined,
  resetSessionForwards: () => Promise.resolve(),
}));
vi.mock('./manager', () => ({ ensureSshEvents: () => Promise.resolve() }));
vi.mock('./idle-notify', () => ({ forgetIdleNotify: () => undefined }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.sessions = [];
  state.forwards = [];
  state.secureStore.clear();
  state.failNextGetItem = false;
  state.getItemGate = null;
  state.onGetItem = null;
  state.setItemGate = null;
  state.onSetItem = null;
  state.listSessionsGate = null;
  state.disconnect.mockImplementation(sessionId => {
    state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    return Promise.resolve();
  });
  state.closeShell.mockImplementation(() => undefined);
  state.closeSftp.mockResolvedValue(undefined);
  state.stopForwardById.mockResolvedValue(undefined);
});

describe('SSH rehydration ownership races and clear barrier serialization', () => {
  it('does not adopt User A’s surviving sessions when User B records ownership before rehydration', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native', appSessionId: 'user-a-app' })];
    const { recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');

    // Incoming account records ownership before initial rehydration verifies
    // the native registry: durable SecureStore must NOT overwrite 'user-a' yet.
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(store.sessionList()).toEqual([]);
    expect(live.size).toBe(0);
    expect(state.disconnect).toHaveBeenCalledWith('user-a-native');
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('fails closed when an incoming account records ownership while rehydration awaits the registry over an absent owner', async () => {
    const listGate = Promise.withResolvers<SessionInfo[]>();
    state.listSessionsGate = listGate.promise;
    const { recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const pending = rehydrateSshSessions({ ownerUserId: 'user-b' });
    await recordSshSessionOwner('user-b');
    listGate.resolve([nativeSession({ sessionId: 'unowned-native', appSessionId: 'unowned-app' })]);

    const result = await pending;

    expect(result.adopted).toBe(0);
    expect(store.sessionList()).toEqual([]);
    expect(live.size).toBe(0);
    expect(state.disconnect).toHaveBeenCalledWith('unowned-native');
  });

  it('fails closed when a foreign session remains listed after teardown disconnects', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'foreign-native', appSessionId: 'foreign-app' })];
    state.disconnect.mockImplementationOnce(() => Promise.resolve());
    const { recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');

    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result).toEqual({ adopted: 0, closed: 0, orphans: 0, unmatched: 0 });
    expect(state.disconnect).toHaveBeenCalledWith('foreign-native');
    expect(store.sessionList()).toEqual([]);
    expect(live.size).toBe(0);
    expect(store.sessionsRehydrated()).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('serializes foreign-session disconnection onto the shared clear barrier', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'foreign-native' })];
    const disconnectGate = Promise.withResolvers<undefined>();
    state.disconnect.mockReturnValueOnce(disconnectGate.promise);
    const { waitForSshClear } = await import('./native-teardown');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const rehydrating = rehydrateSshSessions({ ownerUserId: 'user-b' });
    await vi.waitFor(() => {
      expect(state.disconnect).toHaveBeenCalledWith('foreign-native');
    });

    let barrierSettled = false;
    const waiting = (async () => {
      await waitForSshClear();
      barrierSettled = true;
    })();
    await Promise.resolve();
    expect(barrierSettled).toBe(false);

    disconnectGate.resolve(undefined);
    await Promise.all([waiting, rehydrating]);
    expect(barrierSettled).toBe(true);
  });

  it('does not mark a newer account’s active session stale when epoch bumps during foreign disconnect', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'foreign-native', appSessionId: 'foreign-app' })];
    const disconnectGate = Promise.withResolvers<undefined>();
    state.disconnect.mockImplementationOnce(async sessionId => {
      await disconnectGate.promise;
      state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    });
    const { bumpAuthEpoch, currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const store = await import('./session-store');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const epochBeforeSwitch = currentAuthEpoch();
    const pending = rehydrateSshSessions({ ownerUserId: 'user-b', authEpoch: epochBeforeSwitch });
    await vi.waitFor(() => {
      expect(state.disconnect).toHaveBeenCalledWith('foreign-native');
    });

    // Account switches to User C and opens a live session before the stale
    // mismatch disconnect finishes.
    bumpAuthEpoch();
    const epochAfterSwitch = currentAuthEpoch();
    live.set('user-c-app', {
      id: 'user-c-app',
      authEpoch: epochAfterSwitch,
      host: HOST,
      nativeSessionId: 'user-c-native',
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
    });
    store.writeSession({
      id: 'user-c-app',
      hostId: HOST.id,
      label: HOST.label,
      target: 'user@172.19.0.4:2222',
      startedAt: 1,
      phase: { kind: 'connected' },
      shellId: 'user-c-shell',
      nativeSessionId: 'user-c-native',
      pendingCommand: null,
    });

    disconnectGate.resolve(undefined);
    const result = await pending;

    expect(result.adopted).toBe(0);
    expect(state.sessions).toEqual([]);
    expect(store.sessionById('user-c-app')?.phase).toEqual({ kind: 'connected' });
    expect(store.sessionsRehydrated()).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('does not pin pre-runtime owner lookup when called while protected data is unavailable', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    const { setProtectedDataAvailable } = await import('@/lib/protected-data');
    const { readPreRuntimeSshSessionOwner } = await import('./owner');

    setProtectedDataAvailable(false);
    try {
      expect(await readPreRuntimeSshSessionOwner()).toBeNull();

      setProtectedDataAvailable(true);
      expect(await readPreRuntimeSshSessionOwner()).toBe('user-a');
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('fails closed when the pre-runtime owner read throws before an incoming account overwrites the key', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.failNextGetItem = true;
    state.sessions = [nativeSession({ sessionId: 'user-a-native', appSessionId: 'user-a-app' })];
    const { recordSshSessionOwner, readPreRuntimeSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    // Initial read fails during recordSshSessionOwner; durable SecureStore
    // stays untouched ('user-a') until rehydration verifies pre-runtime ownership.
    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    expect(await readPreRuntimeSshSessionOwner()).toBe('user-a');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(store.sessionList()).toEqual([]);
    expect(state.disconnect).toHaveBeenCalledWith('user-a-native');
  });

  it('preserves and flushes incoming account ownership when opened during pre-runtime owner read', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native', appSessionId: 'user-a-app' })];
    const readGate = Promise.withResolvers<string | null>();
    const readStarted = Promise.withResolvers<undefined>();
    state.getItemGate = readGate.promise;
    state.onGetItem = () => {
      readStarted.resolve(undefined);
    };
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { recordSshSessionOwner } = await import('./owner');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const authEpoch = currentAuthEpoch();
    const pending = rehydrateSshSessions({ ownerUserId: 'user-b', authEpoch });
    await readStarted.promise;

    // User B opens a new live session while rehydration awaits SecureStore.
    live.set('user-b-app', {
      id: 'user-b-app',
      authEpoch,
      host: HOST,
      nativeSessionId: null,
      attempt: 1,
      reconnecting: false,
      timer: null,
      hostKey: null,
      prompts: null,
      passwords: new Map(),
      authHostId: null,
      jumpSessionIds: [],
      passphrase: null,
      connecting: true,
      attemptAbort: null,
      connectAttemptId: null,
    });
    const recordPromise = recordSshSessionOwner('user-b');
    readGate.resolve('user-a');
    await Promise.all([pending, recordPromise]);

    expect(state.disconnect).toHaveBeenCalledWith('user-a-native');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-b');
  });

  it('keeps the owner mirror when the last pre-existing session closes while owner flush awaits SecureStore', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [
      nativeSession({ sessionId: 'preexisting-native', appSessionId: 'preexisting-app' }),
      nativeSession({ sessionId: 'adopt-native', appSessionId: 'adopt-app' }),
    ];
    const setGate = Promise.withResolvers<undefined>();
    const setStarted = Promise.withResolvers<undefined>();
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { clearCurrentSshSessionOwner, markPreRuntimeSshOwnerVerified, recordSshSessionOwner } =
      await import('./owner');

    // Move the tracked mirror away from user-a so rehydration has a real
    // owner write to suspend on rather than an identical-value no-op.
    await markPreRuntimeSshOwnerVerified();
    await recordSshSessionOwner('user-b');
    state.setItemGate = setGate.promise;
    state.onSetItem = () => {
      setStarted.resolve(undefined);
    };
    const store = await import('./session-store');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');
    const authEpoch = currentAuthEpoch();
    live.set('preexisting-app', {
      id: 'preexisting-app',
      authEpoch,
      host: HOST,
      nativeSessionId: 'preexisting-native',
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
    });

    const pending = rehydrateSshSessions({ ownerUserId: 'user-a', authEpoch });
    await setStarted.promise;

    expect(live.has('adopt-app')).toBe(true);
    live.delete('preexisting-app');
    if (live.size === 0) {
      await clearCurrentSshSessionOwner();
    }
    setGate.resolve(undefined);
    await pending;

    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    expect(live.has('adopt-app')).toBe(true);
    expect(store.sessionById('adopt-app')).not.toBeNull();
  });
});
