/* eslint-disable max-lines -- one suite covers auth-boundary decisions across session operations. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setActiveAccountUserId } from '@/lib/auth/active-account-state';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';
import { handleForwardError } from '../forwards-runtime';
import { type SshHost } from '../hosts';
import {
  closeSession,
  decideHostKey,
  endShell,
  ensureSshEvents,
  openSession,
  resumeSshSessions,
  submitPassphrase,
  submitPassword,
  submitPrompts,
} from './manager';
import { clearSshSessionOwner, recordSshSessionOwner } from './owner';
import { handleDisconnect } from './server-requests';
import { clearSessions, patchSession, sessionById, writeSession } from './session-store';
import { type LiveSession } from './live';
import type * as LiveModule from './live';

const state = vi.hoisted(() => ({
  live: new Map<string, LiveSession>(),
  attempt: vi.fn(),
  fail: vi.fn(),
  stillOpen: vi.fn<() => boolean>(),
  signOutActive: false,
  canProceedWithSessionWork: vi.fn<() => boolean>(),
  openingNativeSessionIds: new Map<string, { appSessionId: string; authEpoch: number }>(),
  answerHostKey: vi.fn<(requestId: string, accept: boolean) => boolean>(),
  answerPrompts: vi.fn<(requestId: string, answers: string[] | null) => boolean>(),
  disconnect: vi.fn<(sessionId: string) => Promise<void>>(),
  closeShell: vi.fn<(shellId: string) => void>(),
  secureStore: new Map<string, string>(),
  listeners: new Map<
    string,
    (notice: { sessionId: string; forwardId?: string; message?: string }) => void
  >(),
}));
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
vi.mock('../id', () => ({ newId: vi.fn(() => 'generated-session-id') }));
vi.mock('../native', () => ({
  sshPackage: vi.fn(() =>
    Promise.resolve({
      answerHostKey: state.answerHostKey,
      answerPrompts: state.answerPrompts,
      disconnect: state.disconnect,
      closeShell: state.closeShell,
      addSshListener: vi.fn(
        (
          event: string,
          listener: (notice: { sessionId: string; forwardId?: string; message?: string }) => void
        ) => {
          state.listeners.set(event, listener);
        }
      ),
    })
  ),
}));
vi.mock('../store', () => ({ sshDatabase: vi.fn() }));
vi.mock('../known-hosts', () => ({ findKnownHosts: vi.fn(), trustHostKey: vi.fn() }));
vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));
vi.mock('../forwards-runtime', () => ({
  handleForwardError: vi.fn(),
  resetSessionForwards: vi.fn(),
}));
vi.mock('./idle-notify', () => ({ forgetIdleNotify: vi.fn() }));
vi.mock('./attempt', () => ({ attempt: state.attempt }));
vi.mock('./fail', () => ({ fail: state.fail }));
vi.mock('./connection', () => ({ forgetSession: vi.fn() }));
vi.mock('./live', async importOriginal => {
  const actual = await importOriginal<typeof LiveModule>();
  return {
    ...actual,
    live: state.live,
    createLiveSession: (
      init: Partial<LiveSession> & Pick<LiveSession, 'id' | 'authEpoch' | 'host'>
    ) => ({
      nativeSessionId: null,
      attempt: 0,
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
      ...init,
    }),
    stillOpen: state.stillOpen,
    canProceedWithSessionWork: state.canProceedWithSessionWork,
    openingNativeSessionIds: state.openingNativeSessionIds,
  };
});

const HOST: SshHost = {
  id: 'host',
  label: 'fixture',
  hostname: 'fixture',
  port: 22,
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

function sessionEntry(): LiveSession {
  const entry = state.live.get('session');
  if (entry === undefined) {
    throw new Error('session fixture missing');
  }
  return entry;
}

beforeEach(async () => {
  vi.clearAllMocks();
  setSignOutActive(false);
  state.signOutActive = false;
  setActiveAccountUserId('user-a');
  await clearSshSessionOwner();
  state.secureStore.clear();
  state.live.clear();
  clearSessions();
  state.openingNativeSessionIds.clear();
  state.stillOpen.mockReturnValue(true);
  state.canProceedWithSessionWork.mockImplementation(
    () => state.stillOpen() && !state.signOutActive
  );
  state.answerHostKey.mockReturnValue(true);
  state.answerPrompts.mockReturnValue(true);
  state.disconnect.mockResolvedValue(undefined);
  state.closeShell.mockImplementation(() => undefined);
  state.live.set('session', {
    id: 'session',
    authEpoch: 0,
    host: HOST,
    nativeSessionId: 'native',
    jumpSessionIds: [],
    attempt: 1,
    reconnecting: false,
    timer: null,
    hostKey: null,
    prompts: null,
    passwords: new Map(),
    authHostId: null,
    passphrase: null,
    connecting: false,
    attemptAbort: null,
    connectAttemptId: null,
  });
  writeSession({
    id: 'session',
    hostId: 'host',
    label: 'fixture',
    target: 'user@fixture:22',
    startedAt: 1,
    phase: { kind: 'connected' },
    shellId: 'shell',
    nativeSessionId: 'native',
    pendingCommand: null,
  });
  state.fail.mockImplementation(() => {
    patchSession('session', {
      shellId: null,
      phase: { kind: 'reconnecting', attempt: 2, reason: 'disconnected' },
    });
  });
});

it('forwards the native forward id to the forward error handler', async () => {
  await ensureSshEvents();
  const listener = state.listeners.get('onForwardError');
  expect(listener).toBeDefined();

  listener?.({ sessionId: 'native', forwardId: 'forward-1', message: 'failed' });

  expect(handleForwardError).toHaveBeenCalledWith('native', 'forward-1');
});

describe('native transport and terminal close ordering', () => {
  it('keeps a disconnect retryable when terminal teardown reports a subsequent close', () => {
    handleDisconnect({ sessionId: 'native', reason: 'Network' });
    endShell('session', null);
    expect(state.fail).toHaveBeenCalledTimes(1);
    expect(sessionById('session')?.phase.kind).toBe('reconnecting');
  });

  it('still handles a remote exit while its shell is current', () => {
    endShell('session', null);
    expect(state.fail).toHaveBeenCalledWith(state.live.get('session'), 'user', {
      origin: 'session',
    });
  });
});

describe('account boundary guards in SSH session manager', () => {
  it('refuses to open or register a session while sign-out is active', () => {
    state.live.clear();
    clearSessions();
    setSignOutActive(true);

    const id = openSession(HOST);

    expect(id).toBe('generated-session-id');
    expect(state.live.size).toBe(0);
    expect(sessionById(id)).toBeNull();
    expect(state.attempt).not.toHaveBeenCalled();
  });

  it('records the active account as owner when opening a session', async () => {
    state.live.clear();
    clearSessions();
    setActiveAccountUserId('user-a');

    const id = openSession(HOST);

    expect(state.live.has(id)).toBe(true);
    await vi.waitFor(() => {
      expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    });
  });

  it('clears credentials, disconnects jump hops when target disconnect rejects, and drops owner on last close', async () => {
    await recordSshSessionOwner('user-a');
    const abortController = new AbortController();
    const entry = sessionEntry();
    entry.jumpSessionIds = ['hop-outer', 'hop-inner'];
    entry.passwords.set('host', 'pw');
    entry.passphrase = 'secret';
    entry.attemptAbort = abortController;
    entry.hostKey = {
      requestId: 'close-hk-1',
      connectAttemptId: 'attempt-1',
      hostPattern: 'fixture',
      algorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
      fingerprintSha256: 'SHA256:test',
      knownAlgorithm: null,
      knownFingerprintSha256: null,
    };
    entry.prompts = {
      requestId: 'close-prompt-1',
      name: '',
      instructions: '',
      prompts: [{ text: 'Token:', echo: false }],
    };
    state.answerHostKey.mockImplementationOnce(() => {
      throw new Error('request expired');
    });
    state.disconnect.mockImplementation(sessionId =>
      sessionId === 'native' ? Promise.reject(new Error('already dropped')) : Promise.resolve()
    );

    await closeSession('session');

    expect(abortController.signal.aborted).toBe(true);
    expect(entry.passwords.size).toBe(0);
    expect(entry.passphrase).toBeNull();
    expect(entry.hostKey).toBeNull();
    expect(entry.prompts).toBeNull();
    expect(state.live.size).toBe(0);
    expect(sessionById('session')).toBeNull();
    expect(state.answerHostKey).toHaveBeenCalledWith('close-hk-1', false);
    expect(state.answerPrompts).toHaveBeenCalledWith('close-prompt-1', null);
    expect(state.closeShell).toHaveBeenCalledWith('shell');
    expect(state.disconnect.mock.calls).toEqual([['native'], ['hop-inner'], ['hop-outer']]);
    await vi.waitFor(() => {
      expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
    });
  });

  it('disconnects in-flight opening hop ids for the closed session in reverse order', async () => {
    state.openingNativeSessionIds.set('opening-hop-1', { appSessionId: 'session', authEpoch: 0 });
    state.openingNativeSessionIds.set('opening-hop-2', { appSessionId: 'session', authEpoch: 0 });
    state.openingNativeSessionIds.set('other-hop', { appSessionId: 'other', authEpoch: 0 });

    await closeSession('session');

    expect(state.openingNativeSessionIds.has('opening-hop-1')).toBe(false);
    expect(state.openingNativeSessionIds.has('opening-hop-2')).toBe(false);
    expect(state.openingNativeSessionIds.has('other-hop')).toBe(true);
    expect(state.disconnect.mock.calls).toEqual([['native'], ['opening-hop-2'], ['opening-hop-1']]);
  });

  it('cancels a host-key decision during sign-out even while the session is still open', async () => {
    const entry = sessionEntry();
    entry.connectAttemptId = 'attempt-1';
    entry.hostKey = {
      requestId: 'decision-hk',
      connectAttemptId: 'attempt-1',
      hostPattern: 'fixture',
      algorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
      fingerprintSha256: 'SHA256:test',
      knownAlgorithm: null,
      knownFingerprintSha256: null,
    };
    setSignOutActive(true);
    state.signOutActive = true;

    decideHostKey('session', 'save');

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('decision-hk', false);
    });
    expect(state.answerHostKey).not.toHaveBeenCalledWith('decision-hk', true);
    expect(entry.hostKey).toBeNull();
    expect(sessionById('session')?.phase).toEqual({ kind: 'connected' });
  });

  it('cancels keyboard-interactive answers during sign-out even while the session is still open', async () => {
    const entry = sessionEntry();
    entry.prompts = {
      requestId: 'decision-prompts',
      name: '',
      instructions: '',
      prompts: [{ text: 'Token:', echo: false }],
    };
    setSignOutActive(true);
    state.signOutActive = true;

    submitPrompts('session', ['1234']);

    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith('decision-prompts', null);
    });
    expect(state.answerPrompts).not.toHaveBeenCalledWith('decision-prompts', ['1234']);
    expect(entry.prompts).toBeNull();
    expect(sessionById('session')?.phase).toEqual({ kind: 'connected' });
  });

  it('republishes the connecting fallback when a sign-out host-key decision clears the sheet', async () => {
    const entry = sessionEntry();
    entry.connectAttemptId = 'attempt-1';
    const pending = {
      requestId: 'stale-hk',
      connectAttemptId: 'attempt-1',
      hostPattern: 'fixture',
      algorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
      fingerprintSha256: 'SHA256:test',
      knownAlgorithm: null,
      knownFingerprintSha256: null,
    };
    entry.hostKey = pending;
    writeSession({
      id: 'session',
      startedAt: 1,
      phase: { kind: 'awaiting-host-key', hostKey: pending },
      shellId: 'shell',
      pendingCommand: null,
    });
    setSignOutActive(true);
    state.signOutActive = true;

    decideHostKey('session', 'save');

    expect(sessionById('session')?.phase).toEqual({ kind: 'connecting', attempt: 1 });
    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('stale-hk', false);
    });
  });

  it('republishes the connecting fallback when a sign-out prompt answer clears the sheet', async () => {
    const entry = sessionEntry();
    const pending = {
      requestId: 'stale-prompts',
      name: '',
      instructions: '',
      prompts: [{ text: 'Token:', echo: false }],
    };
    entry.prompts = pending;
    writeSession({
      id: 'session',
      startedAt: 1,
      phase: { kind: 'awaiting-prompts', prompts: pending },
      shellId: 'shell',
      pendingCommand: null,
    });
    setSignOutActive(true);
    state.signOutActive = true;

    submitPrompts('session', ['1234']);

    expect(sessionById('session')?.phase).toEqual({ kind: 'connecting', attempt: 1 });
    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith('stale-prompts', null);
    });
  });

  it('does not resume reconnecting sessions during sign-out or after epoch change', () => {
    patchSession('session', {
      phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' },
    });

    setSignOutActive(true);
    resumeSshSessions();
    expect(state.attempt).not.toHaveBeenCalled();

    setSignOutActive(false);
    state.stillOpen.mockReturnValue(false);
    resumeSshSessions();
    expect(state.attempt).not.toHaveBeenCalled();
  });

  it('guards password and passphrase submission across auth boundaries', () => {
    const entry = sessionEntry();
    entry.authHostId = 'host';
    state.signOutActive = true;
    setSignOutActive(true);
    submitPassword('session', 'secret');
    submitPassphrase('session', 'passphrase');
    expect([entry.passwords.size, entry.passphrase]).toEqual([0, null]);
    expect(state.attempt).not.toHaveBeenCalled();
    state.signOutActive = false;
    setSignOutActive(false);
    state.stillOpen.mockReturnValue(false);
    submitPassword('session', 'secret');
    submitPassphrase('session', 'passphrase');
    expect([entry.passwords.size, entry.passphrase]).toEqual([0, null]);
    expect(state.attempt).not.toHaveBeenCalled();
    state.stillOpen.mockReturnValue(true);
    submitPassword('session', 'secret');
    submitPassphrase('session', 'passphrase');
    expect([entry.passwords.get('host'), entry.passphrase]).toEqual(['secret', 'passphrase']);
    expect(state.attempt).toHaveBeenCalledTimes(2);
  });
});
