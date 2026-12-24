import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ForwardInfo, type SessionInfo } from '../../../../modules/kilo-ssh/src';
import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';
import { type SshHost } from '../hosts';

/**
 * The route/identity handoff across a JavaScript reload.
 *
 * A reload empties the session store but not the native registry, and the
 * router restores the terminal's route with the id it had before. This suite
 * asserts the two meet: the adopted row keeps the id the route names, and until
 * the adoption pass has run an absent session is not reported as a closed one.
 *
 * Each case imports the modules after `resetModules`: the store and the
 * adoption flag are module singletons, and a reload is exactly a fresh
 * singleton, so a static import could not model one.
 */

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
  listSessionsGate: null as Promise<SessionInfo[]> | null,
  dbGate: null as Promise<Record<string, never>> | null,
  onDbOpen: null as (() => void) | null,
  disconnect: vi.fn<(sessionId: string) => Promise<void>>(),
  closeShell: vi.fn<(shellId: string) => void>(),
  closeSftp: vi.fn<(sftpId: string) => Promise<void>>(),
  stopForwardById: vi.fn<(forwardId: string) => Promise<void>>(),
}));

vi.mock('../../../../modules/kilo-ssh/src', () => ({}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn((key: string) => Promise.resolve(state.secureStore.get(key) ?? null)),
  setItemAsync: vi.fn((key: string, value: string) => {
    state.secureStore.set(key, value);
    return Promise.resolve();
  }),
  deleteItemAsync: vi.fn((key: string) => {
    state.secureStore.delete(key);
    return Promise.resolve();
  }),
}));

vi.mock('../native', () => ({
  sshPackage: () =>
    Promise.resolve({
      listSessions: () => state.listSessionsGate ?? Promise.resolve(state.sessions),
      listForwards: () => Promise.resolve(state.forwards),
      stopForwardById: state.stopForwardById,
      disconnect: state.disconnect,
      closeShell: state.closeShell,
      closeSftp: state.closeSftp,
    }),
}));

vi.mock('../store', () => ({
  sshDatabase: () => {
    state.onDbOpen?.();
    return state.dbGate ?? Promise.resolve({});
  },
  clearSshStore: () => Promise.resolve(),
}));
vi.mock('../hosts', () => ({ listHosts: () => [HOST] }));
vi.mock('../forwards', () => ({ listForwardsForHost: () => [] }));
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
  state.listSessionsGate = null;
  state.dbGate = null;
  state.onDbOpen = null;
  state.disconnect.mockImplementation(sessionId => {
    state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
    return Promise.resolve();
  });
  state.closeShell.mockImplementation(() => undefined);
  state.closeSftp.mockResolvedValue(undefined);
  state.stopForwardById.mockImplementation(forwardId => {
    state.forwards = state.forwards.filter(forward => forward.forwardId !== forwardId);
    return Promise.resolve();
  });
});

describe('rehydrating after a reload', () => {
  it('keeps the id the restored route names, so the terminal finds its row', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession()];
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    await rehydrateSshSessions({ ownerUserId: 'user-a' });

    // The row the route at `/ssh/session/app-session-1` resolves against.
    const adopted = store.sessionById('app-session-1');
    expect(adopted).not.toBeNull();
    expect(adopted?.nativeSessionId).toBe('session-1');
    expect(adopted?.shellId).toBe('shell-1');
    expect(adopted?.phase).toEqual({ kind: 'connected' });
    // No second row for one connection.
    expect(store.sessionList()).toHaveLength(1);
  });

  it('does not invent a row for an anonymous jump connection', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ appSessionId: '' })];
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-a' });

    expect(result.adopted).toBe(0);
    expect(store.sessionList()).toEqual([]);
  });

  it('restores the exact hop ids on the target entry', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [
      nativeSession({ sessionId: 'hop', appSessionId: '', shellIds: [] }),
      nativeSession({ viaSessionId: 'hop' }),
    ];
    const { rehydrateSshSessions } = await import('./rehydrate');
    const { live } = await import('./live');
    const result = await rehydrateSshSessions({ ownerUserId: 'user-a' });
    expect(result.adopted).toBe(1);
    expect(live.get('app-session-1')?.jumpSessionIds).toEqual(['hop']);
    expect(live.size).toBe(1);
  });

  it('replaces a second row the dead runtime left under another id', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession({ appSessionId: 'fresh-id' })];
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    store.writeSession({
      id: 'fresh-id',
      hostId: HOST.id,
      label: HOST.label,
      target: 'user@172.19.0.4:2222',
      startedAt: 1,
      phase: { kind: 'closed', reason: 'disconnected', retryable: false },
      shellId: null,
      nativeSessionId: null,
      pendingCommand: null,
    });
    await rehydrateSshSessions({ ownerUserId: 'user-a' });

    const adopted = store.sessionById('fresh-id');
    expect(adopted?.phase).toEqual({ kind: 'connected' });
    expect(adopted?.shellId).toBe('shell-1');
    expect(store.sessionList()).toHaveLength(1);
  });

  it('reports an absent session only after the adoption pass', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession()];
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    // What the terminal sees on the render that precedes the pass.
    expect(store.sessionsRehydrated()).toBe(false);
    expect(store.sessionById('app-session-1')).toBeNull();

    await rehydrateSshSessions({ ownerUserId: 'user-a' });

    expect(store.sessionsRehydrated()).toBe(true);
    expect(store.sessionById('app-session-1')).not.toBeNull();
  });

  it('leaves the store empty for a session the registry lost', async () => {
    state.sessions = [];
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    await rehydrateSshSessions({ ownerUserId: 'user-a' });

    // A reload starts with an empty store; nothing may invent a row for a
    // connection the registry no longer holds.
    expect(store.sessionList()).toEqual([]);
    expect(store.sessionsRehydrated()).toBe(true);
  });

  it('refuses to adopt another account’s native sessions and disconnects them', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [
      nativeSession({ sessionId: 'hop-1', appSessionId: '', shellIds: [] }),
      nativeSession({
        sessionId: 'target-1',
        appSessionId: 'app-session-1',
        viaSessionId: 'hop-1',
        shellIds: ['shell-1'],
        sftpIds: ['sftp-1'],
        forwardIds: ['fwd-1'],
      }),
    ];
    state.forwards = [
      {
        forwardId: 'fwd-1',
        sessionId: 'target-1',
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        port: 8080,
      },
    ];
    const store = await import('./session-store');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(result.closed).toBe(2);
    expect(result.orphans).toBe(1);
    expect(store.sessionList()).toEqual([]);
    expect(live.size).toBe(0);
    expect(store.sessionsRehydrated()).toBe(true);
    expect(state.closeShell).toHaveBeenCalledWith('shell-1');
    expect(state.closeSftp).toHaveBeenCalledWith('sftp-1');
    expect(state.stopForwardById).toHaveBeenCalledWith('fwd-1');
    expect(state.disconnect.mock.calls).toEqual([['target-1'], ['hop-1']]);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('fails closed and disconnects orphaned sessions when no owner is recorded', async () => {
    state.sessions = [nativeSession({ sessionId: 'orphan-1', shellIds: ['shell-orphan'] })];
    const store = await import('./session-store');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-a' });

    expect(result.adopted).toBe(0);
    expect(store.sessionList()).toEqual([]);
    expect(live.size).toBe(0);
    expect(state.closeShell).toHaveBeenCalledWith('shell-orphan');
    expect(state.disconnect).toHaveBeenCalledWith('orphan-1');
    expect(store.sessionsRehydrated()).toBe(true);
  });

  it('continues disconnecting remaining foreign sessions when one disconnect rejects', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [
      nativeSession({ sessionId: 'foreign-1', appSessionId: 'a1' }),
      nativeSession({ sessionId: 'foreign-2', appSessionId: 'a2' }),
    ];
    state.disconnect.mockImplementation(sessionId => {
      if (sessionId === 'foreign-1') {
        return Promise.reject(new Error('gone'));
      }
      state.sessions = state.sessions.filter(session => session.sessionId !== sessionId);
      return Promise.resolve();
    });
    const store = await import('./session-store');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const result = await rehydrateSshSessions({ ownerUserId: 'user-b' });

    expect(result.adopted).toBe(0);
    expect(store.sessionList()).toEqual([]);
    expect(state.disconnect).toHaveBeenCalledWith('foreign-1');
    expect(state.disconnect).toHaveBeenCalledWith('foreign-2');
    expect(store.sessionsRehydrated()).toBe(false);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
  });

  it('aborts an in-flight rehydration without adopting when the auth epoch advances', async () => {
    state.secureStore.set(SSH_SESSION_OWNER_KEY, 'user-a');
    state.sessions = [nativeSession()];
    const dbGate = Promise.withResolvers<Record<string, never>>();
    const dbEntered = Promise.withResolvers<undefined>();
    state.dbGate = dbGate.promise;
    state.onDbOpen = () => {
      dbEntered.resolve(undefined);
    };
    const { bumpAuthEpoch, currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const store = await import('./session-store');
    const { live } = await import('./live');
    const { rehydrateSshSessions } = await import('./rehydrate');

    const epochBeforeSignOut = currentAuthEpoch();
    const pending = rehydrateSshSessions({ ownerUserId: 'user-a', authEpoch: epochBeforeSignOut });

    await dbEntered.promise;
    bumpAuthEpoch();
    dbGate.resolve({});
    const result = await pending;

    expect(result.adopted).toBe(0);
    expect(store.sessionList()).toEqual([]);
    expect(live.size).toBe(0);
    expect(store.sessionsRehydrated()).toBe(false);
  });
});
