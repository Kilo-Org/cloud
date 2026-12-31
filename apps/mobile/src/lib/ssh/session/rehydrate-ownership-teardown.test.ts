/* eslint-disable max-lines -- one suite pins rehydration teardown races, registry snapshots, and owner/forward cleanup. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ForwardInfo, type SessionInfo } from '../../../../modules/kilo-ssh/src';
import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';
import { type SshForward } from '../forwards';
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

const state = vi.hoisted(() => ({
  sessions: [] as SessionInfo[],
  forwards: [] as ForwardInfo[],
  secureStore: new Map<string, string>(),
  listSessionsError: false,
  listSessionsGate: null as Promise<SessionInfo[]> | null,
  onListSessions: null as (() => void) | null,
  getItemGate: null as Promise<string | null> | null,
  onGetItem: null as (() => void) | null,
  setItemGate: null as Promise<undefined> | null,
  onSetItem: null as (() => void) | null,
  forwardsForHost: [] as SshForward[],
  adoptForwards: vi.fn(),
  disconnect: vi.fn<(sessionId: string) => Promise<void>>(),
  answerHostKey: vi.fn<(requestId: string, accept: boolean) => void>(),
  answerPrompts: vi.fn<(requestId: string, answers: string[] | null) => void>(),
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
  nativeErrorCode: () => null,
  sshPackage: () =>
    Promise.resolve({
      listSessions: () => {
        state.onListSessions?.();
        if (state.listSessionsError) {
          return Promise.reject(new Error('registry unavailable'));
        }
        const gate = state.listSessionsGate;
        state.listSessionsGate = null;
        return gate ?? Promise.resolve(state.sessions);
      },
      listForwards: () => Promise.resolve(state.forwards),
      stopForwardById: state.stopForwardById,
      disconnect: state.disconnect,
      answerHostKey: state.answerHostKey,
      answerPrompts: state.answerPrompts,
      closeShell: state.closeShell,
      closeSftp: state.closeSftp,
      addSshListener: () => ({ remove: () => undefined }),
    }),
}));

vi.mock('../store', () => ({ sshDatabase: () => Promise.resolve({}) }));
vi.mock('../hosts', () => ({
  getHost: vi.fn(),
  listHosts: () => [HOST],
  updateHost: vi.fn(),
}));
vi.mock('../forwards', () => ({ listForwards: () => state.forwardsForHost }));
vi.mock('../forwards-runtime', () => ({
  adoptForwards: state.adoptForwards,
  autoStartForwards: vi.fn(),
  handleForwardError: vi.fn(),
  resetSessionForwards: () => Promise.resolve(),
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
vi.mock('./idle-notify', () => ({ forgetIdleNotify: () => undefined }));

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.sessions = [];
  state.forwards = [];
  state.secureStore.clear();
  state.listSessionsError = false;
  state.listSessionsGate = null;
  state.onListSessions = null;
  state.getItemGate = null;
  state.onGetItem = null;
  state.setItemGate = null;
  state.onSetItem = null;
  state.forwardsForHost = [];
  state.disconnect.mockImplementation(sessionId => {
    state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    return Promise.resolve();
  });
  state.answerHostKey.mockImplementation(() => undefined);
  state.answerPrompts.mockImplementation(() => undefined);
  state.closeShell.mockImplementation(() => undefined);
  state.closeSftp.mockResolvedValue(undefined);
  state.stopForwardById.mockResolvedValue(undefined);
});

describe('SSH rehydration ownership teardown invariants', () => {
  it('does not publish incoming owner or mark rehydration complete when a foreign disconnect fails', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [
      nativeSession({ sessionId: 'foreign-1', appSessionId: 'a1' }),
      nativeSession({ sessionId: 'foreign-2', appSessionId: 'a2' }),
    ];
    state.disconnect.mockImplementation(sessionId => {
      if (sessionId === 'foreign-1') {
        return Promise.reject(new Error('disconnect refused'));
      }
      state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
      return Promise.resolve();
    });
    const { recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    await recordSshSessionOwner('user-b');
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(store.sessionsRehydrated()).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    expect(state.disconnect).toHaveBeenCalledWith('foreign-1');
    expect(state.disconnect).toHaveBeenCalledWith('foreign-2');
  });

  it('persists ownerUserId for adopted pre-runtime sessions after current owner was cleared', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'user-a-native', appSessionId: 'user-a-app' })];
    const readGate = Promise.withResolvers<string | null>();
    const readStarted = Promise.withResolvers<undefined>();
    state.getItemGate = readGate.promise;
    state.onGetItem = () => {
      readStarted.resolve(undefined);
    };
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { clearCurrentSshSessionOwner, recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const authEpoch = currentAuthEpoch();
    const pending = rehydrateSshSessions({ ownerUserId: 'user-a', authEpoch });
    await readStarted.promise;

    // User opens and closes a session before initial rehydration finishes,
    // clearing currentOwnerState to null while unverified.
    const recordPromise = recordSshSessionOwner('user-a');
    const clearPromise = clearCurrentSshSessionOwner();
    readGate.resolve('user-a');
    const result = await pending;
    await Promise.all([recordPromise, clearPromise]);

    expect(result.adopted).toBe(1);
    expect(store.sessionsRehydrated()).toBe(true);
    expect(store.sessionById('user-a-app')).not.toBeNull();
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('does not mark rehydration complete when the native registry cannot be read', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession()];
    state.listSessionsError = true;
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-a' });

    expect(result.adopted).toBe(0);
    expect(store.sessionList()).toEqual([]);
    expect(store.sessionsRehydrated()).toBe(false);
  });

  it('does not exempt a prior-epoch opening session from foreign-session teardown', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'prior-opening', appSessionId: '' })];
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { openingNativeSessionIds } = await import('./live');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');
    const epoch = currentAuthEpoch();
    openingNativeSessionIds.set('prior-opening', {
      appSessionId: 'prior-app',
      authEpoch: epoch - 1,
    });

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b', authEpoch: epoch });

    expect(result.closed).toBe(1);
    expect(state.disconnect).toHaveBeenCalledWith('prior-opening');
    expect(store.sessionsRehydrated()).toBe(true);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('closes stale live entries and clears a stale owner on an empty native registry', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { live } = await import('./live');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');
    const epoch = currentAuthEpoch();
    vi.useFakeTimers();
    const abort = new AbortController();
    const timer = setTimeout(() => undefined, 60_000);
    const hostKey: NonNullable<LiveSession['hostKey']> = {
      requestId: 'stale-host-key',
      connectAttemptId: 'stale-attempt',
      hostPattern: '172.19.0.4',
      algorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAA',
      fingerprintSha256: 'fingerprint',
      knownAlgorithm: null,
      knownFingerprintSha256: null,
    };
    const prompts: NonNullable<LiveSession['prompts']> = {
      requestId: 'stale-prompts',
      name: 'Prompt',
      instructions: 'Prompt',
      prompts: [],
      hostTarget: null,
    };
    live.set('stale-app', {
      id: 'stale-app',
      authEpoch: epoch - 1,
      host: HOST,
      nativeSessionId: 'stale-native',
      attempt: 1,
      reconnecting: false,
      timer,
      hostKey,
      prompts,
      passwords: new Map([[HOST.id, 'stale-password']]),
      authHostId: HOST.id,
      jumpSessionIds: ['stale-jump'],
      passphrase: 'stale-passphrase',
      connecting: true,
      attemptAbort: abort,
      connectAttemptId: 'stale-attempt',
      connectAttemptTarget: 'user@172.19.0.4:2222',
    });
    store.writeSession({
      id: 'stale-app',
      hostId: HOST.id,
      label: HOST.label,
      target: 'user@172.19.0.4:2222',
      startedAt: 1,
      phase: { kind: 'connected' },
      shellId: 'stale-shell',
      nativeSessionId: 'stale-native',
      pendingCommand: null,
    });

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b', authEpoch: epoch });

    expect(result).toEqual({ adopted: 0, closed: 1, orphans: 0, unmatched: 0 });
    const stale = live.get('stale-app');
    expect(stale?.nativeSessionId).toBeNull();
    expect(stale?.jumpSessionIds).toEqual([]);
    expect(stale?.connecting).toBe(false);
    expect(stale?.timer).toBeNull();
    expect(abort.signal.aborted).toBe(true);
    expect(stale?.attemptAbort).toBeNull();
    expect(stale?.passwords.size).toBe(0);
    expect(stale?.passphrase).toBeNull();
    expect(stale?.authHostId).toBeNull();
    expect(stale?.hostKey).toBeNull();
    expect(stale?.prompts).toBeNull();
    expect(stale?.connectAttemptId).toBeNull();
    expect(stale?.connectAttemptTarget).toBeNull();
    expect(store.sessionById('stale-app')?.phase).toEqual({
      kind: 'closed',
      reason: 'disconnected',
      retryable: false,
    });
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
    expect(store.sessionsRehydrated()).toBe(true);
    expect(state.answerHostKey).toHaveBeenCalledWith('stale-host-key', false);
    expect(state.answerPrompts).toHaveBeenCalledWith('stale-prompts', null);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed when stopping a foreign forward rejects', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.forwards = [
      {
        forwardId: 'foreign-fwd',
        sessionId: 'foreign-session',
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        port: 8080,
      },
    ];
    state.stopForwardById.mockRejectedValueOnce(new Error('stop failed'));
    const { recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');
    await recordSshSessionOwner('user-b');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(store.sessionsRehydrated()).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    expect(state.stopForwardById).toHaveBeenCalledWith('foreign-fwd');
  });

  it('keeps a live session that gains a native id while the empty registry read is pending', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    const listGate = Promise.withResolvers<SessionInfo[]>();
    const listStarted = Promise.withResolvers<undefined>();
    state.listSessionsGate = listGate.promise;
    state.onListSessions = () => {
      listStarted.resolve(undefined);
    };
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');
    const authEpoch = currentAuthEpoch();
    live.set('healthy-app', liveEntry('healthy-app', authEpoch, null));

    const pending = rehydrateSshSessions({ ownerUserId: 'user-a', authEpoch });
    await listStarted.promise;
    const healthy = live.get('healthy-app');
    if (healthy === undefined) {
      throw new Error('live fixture missing');
    }
    healthy.nativeSessionId = 'fresh-native';
    listGate.resolve([]);

    const result = await pending;

    expect(result.closed).toBe(0);
    expect(live.get('healthy-app')).toBe(healthy);
    expect(healthy.nativeSessionId).toBe('fresh-native');
  });

  it('keeps a live session whose native id changes or survives during a non-empty registry read', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [
      nativeSession({ sessionId: 'stable-native', appSessionId: 'stable-app' }),
      nativeSession({ sessionId: 'other-native', appSessionId: 'other-app' }),
    ];
    const listGate = Promise.withResolvers<SessionInfo[]>();
    const listStarted = Promise.withResolvers<undefined>();
    state.listSessionsGate = listGate.promise;
    state.onListSessions = () => {
      listStarted.resolve(undefined);
    };
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');
    const authEpoch = currentAuthEpoch();
    live.set('stable-app', liveEntry('stable-app', authEpoch, 'stable-native'));
    live.set('changed-app', liveEntry('changed-app', authEpoch, 'old-native'));
    live.set('stale-app', liveEntry('stale-app', authEpoch, 'gone-native'));

    const pending = rehydrateSshSessions({ ownerUserId: 'user-a', authEpoch });
    await listStarted.promise;
    const changed = live.get('changed-app');
    if (changed === undefined) {
      throw new Error('live fixture missing');
    }
    changed.nativeSessionId = 'fresh-native';
    listGate.resolve(state.sessions);

    const result = await pending;

    expect(result.closed).toBe(1);
    expect(live.get('stable-app')?.nativeSessionId).toBe('stable-native');
    expect(live.get('changed-app')).toBe(changed);
    expect(changed.nativeSessionId).toBe('fresh-native');
    expect(live.get('stale-app')?.nativeSessionId).toBeNull();
  });

  it('omits an adopted session closed before owner verification and stops its forwards as orphans', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [
      nativeSession({
        sessionId: 'adopted-native',
        appSessionId: 'adopted-app',
        shellIds: ['adopted-shell'],
        forwardIds: ['adopted-fwd'],
      }),
    ];
    state.forwards = [
      {
        forwardId: 'adopted-fwd',
        sessionId: 'adopted-native',
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        port: 8080,
      },
    ];
    state.forwardsForHost = [
      {
        id: 'stored-fwd',
        hostId: HOST.id,
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        destinationHost: 'db.internal',
        destinationPort: 5432,
        autoStart: true,
        label: null,
      },
    ];
    const setGate = Promise.withResolvers<undefined>();
    const setStarted = Promise.withResolvers<undefined>();
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { markPreRuntimeSshOwnerVerified, recordSshSessionOwner } = await import('./owner');

    // Move the tracked mirror away from user-a so rehydration has a real owner
    // write to suspend on rather than an identical-value no-op.
    await markPreRuntimeSshOwnerVerified();
    await recordSshSessionOwner('user-b');
    state.setItemGate = setGate.promise;
    state.onSetItem = () => {
      setStarted.resolve(undefined);
    };
    const store = await import('./session-store');
    const { closeSession } = await import('./manager');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');
    const authEpoch = currentAuthEpoch();

    const pending = rehydrateSshSessions({ ownerUserId: 'user-a', authEpoch });
    await setStarted.promise;
    expect(live.has('adopted-app')).toBe(true);

    await closeSession('adopted-app');
    setGate.resolve(undefined);

    const result = await pending;

    expect(result.orphans).toBe(1);
    expect(live.has('adopted-app')).toBe(false);
    expect(store.sessionById('adopted-app')).toBeNull();
    expect(state.adoptForwards).not.toHaveBeenCalled();
    expect(state.stopForwardById).toHaveBeenCalledWith('adopted-fwd');
  });

  it('fails closed when a stopped foreign forward remains in listForwards', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.forwards = [
      {
        forwardId: 'surviving-fwd',
        sessionId: 'foreign-session',
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        port: 8080,
      },
    ];
    const { recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');
    await recordSshSessionOwner('user-b');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(store.sessionsRehydrated()).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('fails closed when a disconnected foreign session remains in listSessions', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [
      nativeSession({ sessionId: 'surviving-session', appSessionId: 'foreign-app' }),
    ];
    state.disconnect.mockResolvedValue(undefined);
    const { recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');
    await recordSshSessionOwner('user-b');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result).toEqual({ adopted: 0, closed: 0, orphans: 0, unmatched: 0 });
    expect(store.sessionsRehydrated()).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    expect(state.disconnect).toHaveBeenCalledWith('surviving-session');
  });

  it('fails closed when listSessions rejects after disconnecting a foreign session', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ sessionId: 'foreign-session', appSessionId: 'foreign-app' })];
    let listCalls = 0;
    state.onListSessions = () => {
      listCalls += 1;
      if (listCalls > 1) {
        state.listSessionsError = true;
      }
    };
    const { recordSshSessionOwner } = await import('./owner');
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');
    await recordSshSessionOwner('user-b');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result).toEqual({ adopted: 0, closed: 0, orphans: 0, unmatched: 0 });
    expect(store.sessionsRehydrated()).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    expect(state.disconnect).toHaveBeenCalledWith('foreign-session');
  });
});
