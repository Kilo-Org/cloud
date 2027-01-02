/* eslint-disable max-lines -- one suite covers attempt lifecycle, backoff cancellation, and sign-out interruption. */
import { SSH_RECONNECT_EVENT } from '@kilocode/app-shared/analytics';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { captureEvent } from '@/lib/analytics/posthog';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { type SshHost } from '../hosts';
import type * as Biometric from './biometric';
import { attempt } from './attempt';
import { fail } from './fail';
import { createLiveSession } from './attempt.test-helpers';
import { MAX_RECONNECT_ATTEMPTS } from './backoff';
import { live } from './live';
import { closeSession, resumeSshSessions, retrySession } from './manager';
import { enqueueSshClear } from './native-teardown';
import { patchSession, sessionById, writeSession } from './session-store';

vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));

const state = vi.hoisted(() => ({
  remove: vi.fn<() => void>(),
  app: {
    currentState: 'active',
    addEventListener:
      vi.fn<(event: string, listener: (value: string) => void) => { remove: () => void }>(),
  },
  disconnect: vi.fn(),
  closeShell: vi.fn(),
  connect: vi.fn(),
  connectVia: vi.fn(),
  parsePrivateKey: vi.fn(),
  errorCode: 'ChannelClosed',
  getHost: vi.fn<(db: unknown, id: string) => SshHost | null>(),
  openShell: vi.fn(),
  access: vi.fn(),
  host: {
    id: 'host',
    hostname: 'host.test',
    port: 22,
    username: 'user',
    label: 'host',
    authMethod: 'key',
    keyId: 'key',
    jumpHostId: null,
    tmuxAttach: false,
    password: null,
    tmuxSessionName: null,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    lastConnectedAt: null,
  } satisfies SshHost,
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('./idle-notify', () => ({ forgetIdleNotify: vi.fn() }));
vi.mock('../known-hosts', () => ({ findKnownHosts: vi.fn(), trustHostKey: vi.fn() }));
vi.mock('../id', () => ({ newId: vi.fn(() => crypto.randomUUID()) }));
vi.mock('../store', () => ({ sshDatabase: () => Promise.resolve({}) }));
vi.mock('../hosts', () => ({ getHost: state.getHost, updateHost: vi.fn() }));
vi.mock('../keys', () => ({ getKey: () => ({ privateKeyOpenssh: 'key', passphrase: null }) }));
vi.mock('../forwards', () => ({ listForwardsForHost: () => [] }));
vi.mock('../forwards-runtime', () => ({
  autoStartForwards: vi.fn(),
  resetSessionForwards: vi.fn(),
}));
vi.mock('react-native', () => ({ AppState: state.app }));
vi.mock('./biometric', async importOriginal => {
  const original = await importOriginal<typeof Biometric>();
  return { ...original, requireKeyAccess: state.access };
});
vi.mock('../native', () => ({
  nativeErrorCode: () => state.errorCode,
  sshPackage: () =>
    Promise.resolve({
      disconnect: state.disconnect,
      closeShell: state.closeShell,
      connect: state.connect,
      connectVia: state.connectVia,
      openShell: state.openShell,
      parsePrivateKey: state.parsePrivateKey,
    }),
}));

let entry = createLiveSession(state.host);
beforeEach(() => {
  vi.clearAllMocks();
  setSignOutActive(false);
  state.errorCode = 'ChannelClosed';
  state.app.currentState = 'active';
  state.app.addEventListener.mockImplementation(() => ({ remove: state.remove }));
  live.clear();
  entry = createLiveSession(state.host);
  live.set(entry.id, entry);
  writeSession({
    id: 'app',
    hostId: 'host',
    label: 'host',
    target: 'user@host:22',
    startedAt: 0,
    nativeSessionId: 'target',
    shellId: 'shell',
    pendingCommand: null,
    phase: { kind: 'connected' },
  });
  state.getHost.mockReturnValue(state.host);
  state.access.mockResolvedValue(true);
  state.disconnect.mockResolvedValue(undefined);
  state.connect.mockResolvedValue('new-target');
  state.openShell.mockResolvedValue('new-shell');
});

afterEach(() => {
  vi.useRealTimers();
});

function tick(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

it('waits for active and follow-up SSH clears before authenticating or connecting', async () => {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  const first = Promise.withResolvers<undefined>();
  const second = Promise.withResolvers<undefined>();
  let firstClear: Promise<void> | null = null;
  let secondClear: Promise<void> | null = null;
  let pending: Promise<void> | null = null;
  try {
    firstClear = enqueueSshClear(() => first.promise);
    pending = attempt(entry);
    await vi.waitFor(() => {
      expect(sessionById('app')?.phase).toEqual({ kind: 'connecting', attempt: 11 });
    });
    await tick();
    expect(state.access).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();

    secondClear = enqueueSshClear(() => second.promise);
    first.resolve(undefined);
    await tick();
    expect(state.access).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();

    second.resolve(undefined);
    await pending;
    expect(state.access).toHaveBeenCalledTimes(1);
    expect(state.connect).toHaveBeenCalledTimes(1);
    expect(sessionById('app')?.phase.kind).toBe('connected');
  } finally {
    first.resolve(undefined);
    second.resolve(undefined);
    if (firstClear !== null) {
      await firstClear;
    }
    if (secondClear !== null) {
      await secondClear;
    }
    if (pending !== null) {
      await pending;
    }
  }
});

it('halts a connecting attempt when sign-out starts during the SSH clear barrier', async () => {
  const gate = Promise.withResolvers<undefined>();
  let clear: Promise<void> | null = null;
  let pending: Promise<void> | null = null;
  try {
    clear = enqueueSshClear(() => gate.promise);
    pending = attempt(entry);
    await vi.waitFor(() => {
      expect(sessionById('app')?.phase).toEqual({ kind: 'connecting', attempt: 11 });
    });
    await tick();
    expect(state.access).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();

    setSignOutActive(true);
    gate.resolve(undefined);
    await pending;

    expect(state.access).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect(entry.connecting).toBe(false);
    expect(entry.attemptAbort).toBeNull();
    expect(entry.timer).toBeNull();
    expect(sessionById('app')?.phase).toEqual({
      kind: 'closed',
      reason: 'disconnected',
      retryable: true,
    });
    await vi.waitFor(() => {
      expect(state.disconnect.mock.calls.map(call => call[0])).toEqual([
        'target',
        'inner',
        'outer',
      ]);
    });
  } finally {
    setSignOutActive(false);
    gate.resolve(undefined);
    if (clear !== null) {
      await clear;
    }
    if (pending !== null) {
      await pending;
    }
  }
});

it.each(['close', 'failure'] as const)(
  'halts a connecting attempt when the session is %s while awaiting the SSH clear barrier',
  async ending => {
    entry.nativeSessionId = null;
    entry.jumpSessionIds = [];
    const gate = Promise.withResolvers<undefined>();
    let clear: Promise<void> | null = null;
    let pending: Promise<void> | null = null;
    try {
      clear = enqueueSshClear(() => gate.promise);
      pending = attempt(entry);
      await vi.waitFor(() => {
        expect(sessionById('app')?.phase).toEqual({ kind: 'connecting', attempt: 11 });
      });
      await tick();
      if (ending === 'close') {
        await closeSession(entry.id);
      } else {
        fail(entry, 'user');
      }
      gate.resolve(undefined);
      await pending;

      expect(state.access).not.toHaveBeenCalled();
      expect(state.connect).not.toHaveBeenCalled();
      expect(entry.connecting).toBe(false);
      expect(entry.attemptAbort).toBeNull();
      if (ending === 'close') {
        expect(sessionById('app')).toBeNull();
      } else {
        expect(sessionById('app')?.phase).toEqual({
          kind: 'closed',
          reason: 'user',
          retryable: false,
        });
      }
    } finally {
      gate.resolve(undefined);
      if (clear !== null) {
        await clear;
      }
      if (pending !== null) {
        await pending;
      }
    }
  }
);

it('projects an edited host label and target as soon as a reconnect reloads it', async () => {
  const editedHost: SshHost = {
    ...state.host,
    label: 'renamed',
    hostname: 'renamed.test',
    port: 2222,
  };
  state.getHost.mockReturnValue(editedHost);
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  patchSession('app', {
    phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' },
  });
  state.app.currentState = 'background';
  const reconnect = attempt(entry);
  await vi.waitFor(() => {
    expect(state.app.addEventListener).toHaveBeenCalledOnce();
  });

  expect(sessionById('app')?.hostId).toBe(editedHost.id);
  expect(sessionById('app')?.label).toBe('renamed');
  expect(sessionById('app')?.target).toBe('user@renamed.test:2222');

  state.app.currentState = 'active';
  state.app.addEventListener.mock.calls[0]?.[1]('active');
  await reconnect;
  expect(sessionById('app')?.label).toBe('renamed');
  expect(sessionById('app')?.target).toBe('user@renamed.test:2222');
});

it('does not queue an auto-attach command when the stored tmux name contains control characters', async () => {
  const unsafeHost = { ...state.host, tmuxAttach: true, tmuxSessionName: 'work\u0003session' };
  state.getHost.mockReturnValue(unsafeHost);
  entry = createLiveSession(unsafeHost);
  live.set(entry.id, entry);

  await attempt(entry);

  expect(sessionById('app')?.phase.kind).toBe('connected');
  expect(sessionById('app')?.pendingCommand).toBeNull();
});

it('queues a quoted auto-attach command for a printable tmux session name', async () => {
  const safeHost = { ...state.host, tmuxAttach: true, tmuxSessionName: "my 'work' café" };
  state.getHost.mockReturnValue(safeHost);
  entry = createLiveSession(safeHost);
  live.set(entry.id, entry);

  await attempt(entry);

  expect(sessionById('app')?.phase.kind).toBe('connected');
  expect(sessionById('app')?.pendingCommand).toBe("tmux new -A -s 'my '\\''work'\\'' café'\r");
});

it('starts a requested retry immediately and clears the pending backoff timer', async () => {
  vi.useFakeTimers();
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  entry.attempt = 2;
  fail(entry, 'disconnected');
  expect(vi.getTimerCount()).toBe(1);
  expect(sessionById('app')?.phase.kind).toBe('reconnecting');

  state.connect.mockImplementationOnce(() => {
    expect(sessionById('app')?.phase).toEqual({ kind: 'connecting', attempt: 1 });
    return Promise.resolve('new-target');
  });
  retrySession('app');

  expect(entry.timer).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  expect(entry.connecting).toBe(true);
  await vi.waitFor(() => {
    expect(state.connect).toHaveBeenCalledTimes(1);
    expect(sessionById('app')?.phase.kind).toBe('connected');
  });
});

it('leaves an existing background socket untouched when sessions resume', () => {
  state.app.currentState = 'background';
  resumeSshSessions();
  state.app.currentState = 'active';
  resumeSshSessions();
  expect(state.connect).not.toHaveBeenCalled();
  expect(state.access).not.toHaveBeenCalled();
  expect(entry.nativeSessionId).toBe('target');
  expect(sessionById('app')?.phase.kind).toBe('connected');
});

it('keeps a background reconnect pending until the app is active, then unlocks once', async () => {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  entry.attempt = 0;
  patchSession('app', {
    phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' },
  });
  state.app.currentState = 'background';
  const reconnect = attempt(entry);
  await Promise.resolve();
  expect(sessionById('app')?.phase.kind).toBe('reconnecting');
  expect(entry.connecting).toBe(true);
  resumeSshSessions();
  expect(state.access).not.toHaveBeenCalled();
  expect(state.connect).not.toHaveBeenCalled();
  state.app.currentState = 'inactive';
  state.app.addEventListener.mock.calls[0]?.[1]('inactive');
  await Promise.resolve();
  expect(state.access).not.toHaveBeenCalled();
  state.app.currentState = 'active';
  resumeSshSessions();
  state.app.addEventListener.mock.calls[0]?.[1]('active');
  await reconnect;
  expect(state.access).toHaveBeenCalledTimes(1);
  expect(state.connect).toHaveBeenCalledTimes(1);
  expect(sessionById('app')?.phase.kind).toBe('connected');
  expect(state.remove).toHaveBeenCalledOnce();
});

it('disconnects target and hops and clears their ids on a channel ending', async () => {
  fail(entry, 'ChannelClosed');
  await vi.waitFor(() => {
    expect(state.disconnect).toHaveBeenCalledTimes(3);
  });
  expect(state.disconnect.mock.calls.map(call => call[0])).toEqual(['target', 'inner', 'outer']);
  expect(entry.nativeSessionId).toBeNull();
  expect(entry.jumpSessionIds).toEqual([]);
  expect(sessionById('app')?.nativeSessionId).toBeNull();
});

it('disconnects an already connected transport when opening its shell fails', async () => {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  state.openShell.mockRejectedValueOnce(new Error('shell failed'));
  await attempt(entry);
  await vi.waitFor(() => {
    expect(state.disconnect).toHaveBeenCalledWith('new-target');
  });
  expect(entry.nativeSessionId).toBeNull();
});

it('consults the foreground key gate on every automatic attempt before sending a key', async () => {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  await attempt(entry);
  state.access.mockResolvedValue(false);
  await attempt(entry);
  expect(state.access).toHaveBeenCalledTimes(2);
  expect(state.access.mock.calls.map(call => call[0])).toEqual([
    'ssh.session.keyPrompt',
    'ssh.session.keyPrompt',
  ]);
  expect(state.connect).toHaveBeenCalledTimes(1);
  expect(sessionById('app')?.phase).toEqual({
    kind: 'closed',
    reason: 'AuthCancelled',
    retryable: false,
  });
});

it('gives only the target its app row id while keeping hop connections anonymous', async () => {
  const target: SshHost = { ...state.host, jumpHostId: 'jump' };
  const jump: SshHost = { ...state.host, id: 'jump', hostname: 'jump.test' };
  state.getHost.mockImplementation((_db, id) => (id === 'jump' ? jump : target));
  state.connect.mockResolvedValue('hop');
  state.connectVia.mockResolvedValue('target');
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  await attempt(entry);
  expect(state.connect).toHaveBeenCalledWith(
    expect.objectContaining({ appSessionId: '', host: 'jump.test' })
  );
  expect(state.connectVia).toHaveBeenCalledWith(
    'hop',
    expect.objectContaining({ appSessionId: 'app', host: 'host.test' })
  );
  expect(entry.jumpSessionIds).toEqual(['hop']);
  expect(entry.nativeSessionId).toBe('target');
});

it.each(['typed-password', 'keyboard-interactive'])(
  'reconnects %s in the background without waiting for an unlock',
  async authentication => {
    const host: SshHost = {
      ...state.host,
      authMethod: authentication === 'keyboard-interactive' ? 'keyboard_interactive' : 'password',
      password: null,
    };
    state.getHost.mockReturnValue(host);
    if (authentication === 'typed-password') {
      entry.passwords.set(host.id, 'typed');
    }
    patchSession('app', { phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' } });
    state.app.currentState = 'background';
    await attempt(entry);
    expect(state.connect).toHaveBeenCalledOnce();
    expect(state.access).not.toHaveBeenCalled();
    expect(state.app.addEventListener).not.toHaveBeenCalled();
    expect(sessionById('app')?.phase.kind).toBe('connected');
  }
);

it('reconnects a typed password override of a saved password in the background', async () => {
  const host: SshHost = { ...state.host, authMethod: 'password', password: 'saved' };
  state.getHost.mockReturnValue(host);
  entry.passwords.set(host.id, 'typed');
  patchSession('app', { phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' } });
  state.app.currentState = 'background';
  await attempt(entry);
  expect(state.connect).toHaveBeenCalledWith(
    expect.objectContaining({ auth: { type: 'password', password: 'typed' } })
  );
  expect(state.access).not.toHaveBeenCalled();
  expect(state.app.addEventListener).not.toHaveBeenCalled();
});

it('waits for foreground and the device gate before reconnecting a saved password', async () => {
  const host: SshHost = { ...state.host, authMethod: 'password', password: 'saved' };
  state.getHost.mockReturnValue(host);
  patchSession('app', { phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' } });
  state.app.currentState = 'background';
  const reconnect = attempt(entry);
  await vi.waitFor(() => {
    expect(state.app.addEventListener).toHaveBeenCalledOnce();
  });
  expect(state.access).not.toHaveBeenCalled();
  expect(state.connect).not.toHaveBeenCalled();
  state.app.currentState = 'active';
  state.app.addEventListener.mock.calls[0]?.[1]('active');
  await reconnect;
  expect(state.access).toHaveBeenCalledOnce();
  expect(state.connect).toHaveBeenCalledWith(
    expect.objectContaining({ auth: { type: 'password', password: 'saved' } })
  );
  expect(sessionById('app')?.phase.kind).toBe('connected');
});

it('refuses a saved password when the device gate denies access', async () => {
  const host: SshHost = { ...state.host, authMethod: 'password', password: 'saved' };
  state.getHost.mockReturnValue(host);
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  state.access.mockResolvedValue(false);
  await attempt(entry);
  expect(state.access).toHaveBeenCalledOnce();
  expect(state.connect).not.toHaveBeenCalled();
  expect(sessionById('app')?.phase).toEqual({
    kind: 'closed',
    reason: 'AuthCancelled',
    retryable: false,
  });
});

it('sends a saved password when the device gate grants access', async () => {
  const host: SshHost = { ...state.host, authMethod: 'password', password: 'saved' };
  state.getHost.mockReturnValue(host);
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  await attempt(entry);
  expect(state.access).toHaveBeenCalledOnce();
  expect(state.access.mock.calls[0]?.[0]).toBe('ssh.storage.lockedTitle');
  expect(state.connect).toHaveBeenCalledWith(
    expect.objectContaining({ auth: { type: 'password', password: 'saved' } })
  );
  expect(sessionById('app')?.phase.kind).toBe('connected');
});

it('gates a saved password whose session map entry is undefined on background reconnect', async () => {
  const host: SshHost = { ...state.host, authMethod: 'password', password: 'saved' };
  state.getHost.mockReturnValue(host);
  (entry.passwords as Map<string, string | undefined>).set(host.id, undefined);
  patchSession('app', { phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' } });
  state.app.currentState = 'background';
  const reconnect = attempt(entry);
  await vi.waitFor(() => {
    expect(state.app.addEventListener).toHaveBeenCalledOnce();
  });
  expect(state.access).not.toHaveBeenCalled();
  expect(state.connect).not.toHaveBeenCalled();
  state.app.currentState = 'active';
  state.app.addEventListener.mock.calls[0]?.[1]('active');
  await reconnect;
  expect(state.access).toHaveBeenCalledOnce();
  expect(state.access.mock.calls[0]?.[0]).toBe('ssh.storage.lockedTitle');
  expect(state.connect).toHaveBeenCalledWith(
    expect.objectContaining({ auth: { type: 'password', password: 'saved' } })
  );
  expect(sessionById('app')?.phase.kind).toBe('connected');
});

it('waits for foreground when a password target has a saved-password jump host', async () => {
  const target: SshHost = {
    ...state.host,
    authMethod: 'password',
    password: null,
    jumpHostId: 'jump',
  };
  const jump: SshHost = { ...state.host, id: 'jump', authMethod: 'password', password: 'saved' };
  state.getHost.mockImplementation((_db, id) => (id === 'jump' ? jump : target));
  entry.passwords.set(target.id, 'typed');
  state.connect.mockResolvedValue('hop');
  state.connectVia.mockResolvedValue('target');
  patchSession('app', { phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' } });
  state.app.currentState = 'background';
  const reconnect = attempt(entry);
  await vi.waitFor(() => {
    expect(state.app.addEventListener).toHaveBeenCalledOnce();
  });
  expect(state.connect).not.toHaveBeenCalled();
  state.app.currentState = 'active';
  state.app.addEventListener.mock.calls[0]?.[1]('active');
  await reconnect;
  expect(state.access).toHaveBeenCalledOnce();
  expect(state.connect).toHaveBeenCalledOnce();
  expect(state.connectVia).toHaveBeenCalledOnce();
});

it('halts a saved-password attempt when sign-out occurs while awaiting the device gate', async () => {
  const host: SshHost = { ...state.host, authMethod: 'password', password: 'saved' };
  state.getHost.mockReturnValue(host);
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  const accessGate = Promise.withResolvers<boolean>();
  state.access.mockReturnValueOnce(accessGate.promise);
  const pending = attempt(entry);
  await vi.waitFor(() => {
    expect(state.access).toHaveBeenCalledOnce();
  });
  setSignOutActive(true);
  accessGate.resolve(true);
  queueMicrotask(() => {
    setSignOutActive(false);
  });
  await pending;
  expect(state.connect).not.toHaveBeenCalled();
  expect(sessionById('app')?.phase).toEqual({
    kind: 'closed',
    reason: 'disconnected',
    retryable: true,
  });
});

it('waits for foreground when a password target has a key-authenticated jump host', async () => {
  const target: SshHost = {
    ...state.host,
    authMethod: 'password',
    password: 'saved',
    jumpHostId: 'jump',
  };
  const jump: SshHost = { ...state.host, id: 'jump' };
  state.getHost.mockImplementation((_db, id) => (id === 'jump' ? jump : target));
  state.connectVia.mockResolvedValue('target');
  patchSession('app', { phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' } });
  state.app.currentState = 'background';
  const reconnect = attempt(entry);
  await vi.waitFor(() => {
    expect(state.app.addEventListener).toHaveBeenCalledOnce();
  });
  expect(state.connect).not.toHaveBeenCalled();
  state.app.currentState = 'active';
  state.app.addEventListener.mock.calls[0]?.[1]('active');
  await reconnect;
  expect(state.access).toHaveBeenCalledTimes(2);
  expect(state.connectVia).toHaveBeenCalledOnce();
});

it.each(['close', 'failure'])(
  'removes a background reconnect listener on session %s',
  async ending => {
    patchSession('app', { phase: { kind: 'reconnecting', attempt: 1, reason: 'disconnected' } });
    state.app.currentState = 'background';
    const reconnect = attempt(entry);
    await vi.waitFor(() => {
      expect(state.app.addEventListener).toHaveBeenCalledOnce();
    });
    if (ending === 'close') {
      await closeSession(entry.id);
    } else {
      fail(entry, 'user');
    }
    await reconnect;
    expect(state.remove).toHaveBeenCalledOnce();
    expect(entry.connecting).toBe(false);
    expect(entry.attemptAbort).toBeNull();
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.access).not.toHaveBeenCalled();
    if (ending === 'failure') {
      expect(sessionById('app')?.phase).toEqual({
        kind: 'closed',
        reason: 'user',
        retryable: false,
      });
    }
  }
);

it('clears a pending reconnect timer when a later failure closes the session', () => {
  vi.useFakeTimers();
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  entry.attempt = 0;
  fail(entry, 'disconnected');
  expect(entry.timer).not.toBeNull();

  fail(entry, 'AuthFailed');

  expect(entry.timer).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  expect(sessionById('app')?.phase).toEqual({
    kind: 'closed',
    reason: 'AuthFailed',
    retryable: false,
  });
});

it('fails the attempt when sign-out rolls back while abandoning an opened connection', async () => {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  const disconnectGate = Promise.withResolvers<undefined>();
  const disconnectStarted = Promise.withResolvers<undefined>();
  state.disconnect.mockImplementationOnce(async () => {
    disconnectStarted.resolve(undefined);
    await disconnectGate.promise;
  });
  state.connect.mockImplementationOnce(() => {
    setSignOutActive(true);
    return Promise.resolve('new-target');
  });

  const pending = attempt(entry);
  await disconnectStarted.promise;
  setSignOutActive(false);
  disconnectGate.resolve(undefined);
  await pending;

  expect(sessionById('app')?.phase).toEqual({
    kind: 'closed',
    reason: 'disconnected',
    retryable: true,
  });
  expect(entry.connecting).toBe(false);
});

it('reports a failed reconnect when the last retry ends with a session disconnect', () => {
  entry.attempt = MAX_RECONNECT_ATTEMPTS;
  entry.reconnecting = true;

  fail(entry, 'disconnected', { origin: 'session' });

  expect(vi.mocked(captureEvent)).toHaveBeenCalledWith(SSH_RECONNECT_EVENT, {
    outcome: 'failed',
  });
  expect(entry.reconnecting).toBe(false);
  expect(sessionById('app')?.phase.kind).toBe('closed');
});

it('connects with a key without parsing it synchronously on the JS thread', async () => {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];

  await attempt(entry);

  expect(state.parsePrivateKey).not.toHaveBeenCalled();
  expect(state.connect).toHaveBeenCalledWith(
    expect.objectContaining({
      auth: { type: 'key', privateKeyOpenssh: 'key', passphrase: undefined },
    })
  );
  expect(sessionById('app')?.phase.kind).toBe('connected');
});

it('asks for a first passphrase without marking it failed when the native connect rejects', async () => {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  state.errorCode = 'WrongPassphrase';
  state.connect.mockRejectedValueOnce(new Error('wrong passphrase'));

  await attempt(entry);

  expect(sessionById('app')?.phase).toEqual({ kind: 'awaiting-passphrase', failed: false });
  expect(state.parsePrivateKey).not.toHaveBeenCalled();
});

it('marks a supplied passphrase as failed when the native connect rejects it', async () => {
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  entry.passphrase = 'secret';
  entry.reconnecting = true;
  state.errorCode = 'WrongPassphrase';
  state.connect.mockRejectedValueOnce(new Error('wrong passphrase'));

  await attempt(entry);

  expect(state.connect).toHaveBeenCalledWith(
    expect.objectContaining({
      auth: { type: 'key', privateKeyOpenssh: 'key', passphrase: 'secret' },
    })
  );
  expect(sessionById('app')?.phase).toEqual({ kind: 'awaiting-passphrase', failed: true });
  expect(entry.reconnecting).toBe(false);
  expect(vi.mocked(captureEvent)).toHaveBeenCalledWith(SSH_RECONNECT_EVENT, {
    outcome: 'requires_input',
  });
});

it('keeps WrongPassphrase failed by default when no passphrase attempt is reported', () => {
  fail(entry, 'WrongPassphrase');

  expect(sessionById('app')?.phase).toEqual({ kind: 'awaiting-passphrase', failed: true });
});

it('abandons opened hops and closes with the mapped reason on a non-passphrase key error', async () => {
  const target: SshHost = { ...state.host, jumpHostId: 'jump' };
  const jump: SshHost = { ...state.host, id: 'jump', hostname: 'jump.test' };
  state.getHost.mockImplementation((_db, id) => (id === 'jump' ? jump : target));
  state.errorCode = 'KeyParse';
  state.connect.mockResolvedValue('hop');
  state.connectVia.mockRejectedValueOnce(new Error('key parse failed'));
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];

  await attempt(entry);

  expect(state.disconnect).toHaveBeenCalledWith('hop');
  expect(sessionById('app')?.phase).toEqual({
    kind: 'closed',
    reason: 'KeyParse',
    retryable: false,
  });
});
