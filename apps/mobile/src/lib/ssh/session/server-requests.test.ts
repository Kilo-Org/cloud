/* eslint-disable max-lines -- one suite covers request routing, prompt replies, and cancellation. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type HostKeyRequest } from '../../../../modules/kilo-ssh/src';
import { trustHostKey } from '../known-hosts';
import { fail } from './fail';
import { type LiveSession } from './live';
import { type SshHostKeyAwaiting } from './types';
import { handleDisconnect, handleHostKey, respondToHostKey } from './server-requests';

type ConnectingSession = Pick<
  LiveSession,
  | 'attempt'
  | 'connecting'
  | 'connectAttemptId'
  | 'prompts'
  | 'hostKey'
  | 'id'
  | 'nativeSessionId'
  | 'jumpSessionIds'
  | 'reconnecting'
>;

const state = vi.hoisted(() => ({
  live: new Map<string, ConnectingSession>(),
  answerHostKey: vi.fn(),
  answerPrompts: vi.fn(),
  setPhase: vi.fn(),
  sshDatabase: vi.fn(),
  stillOpen: vi.fn<() => boolean>(),
  signOutActive: false,
  canProceedWithSessionWork: vi.fn<() => boolean>(),
  sessionById: vi.fn(),
  findKnownHosts: vi.fn(),
  trustHostKey: vi.fn(),
}));

vi.mock('../native', () => ({
  sshPackage: () =>
    Promise.resolve({
      answerHostKey: state.answerHostKey,
      answerPrompts: state.answerPrompts,
    }),
}));
vi.mock('../store', () => ({
  sshDatabase: state.sshDatabase,
  clearSshStore: () => Promise.resolve(),
}));
vi.mock('../known-hosts', () => ({
  findKnownHosts: state.findKnownHosts,
  trustHostKey: state.trustHostKey,
}));
vi.mock('./fail', () => ({ fail: vi.fn() }));
vi.mock('./connection', () => ({ forgetSession: vi.fn() }));
vi.mock('./session-store', () => ({
  patchSession: vi.fn(),
  sessionById: state.sessionById,
}));
vi.mock('./live', () => ({
  live: state.live,
  setPhase: state.setPhase,
  stillOpen: state.stillOpen,
  canProceedWithSessionWork: state.canProceedWithSessionWork,
}));

function connect(attemptId: string): ConnectingSession {
  const entry: ConnectingSession = {
    id: attemptId,
    attempt: 1,
    connecting: true,
    connectAttemptId: attemptId,
    prompts: null,
    hostKey: null,
    nativeSessionId: `native-${attemptId}`,
    jumpSessionIds: [],
    reconnecting: false,
  };
  state.live.set(attemptId, entry);
  return entry;
}

const hostKey = (attemptId: string): HostKeyRequest => ({
  sessionId: `native-${attemptId}`,
  attemptId,
  requestId: `key-${attemptId}`,
  host: 'same.test',
  port: 22,
  algorithm: 'ssh-ed25519',
  publicKeyBase64: `key-${attemptId}`,
  fingerprintSha256: `SHA256:${attemptId}`,
});

const awaitingHostKey = (requestId: string): SshHostKeyAwaiting => ({
  requestId,
  connectAttemptId: 'attempt-1',
  hostPattern: 'prod.test',
  algorithm: 'ssh-ed25519',
  publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
  fingerprintSha256: 'SHA256:test',
  knownAlgorithm: null,
  knownFingerprintSha256: null,
});

const pinnedKey = (keyAlgorithm: string, fingerprintSha256: string) => ({
  id: `${keyAlgorithm}-${fingerprintSha256}`,
  hostPattern: 'prod.test',
  keyAlgorithm,
  publicKeyBase64: 'AAAAC3NzaC1yc2E',
  fingerprintSha256,
  addedAt: 0,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.live.clear();
  state.signOutActive = false;
  state.sshDatabase.mockResolvedValue({});
  state.stillOpen.mockReturnValue(true);
  state.canProceedWithSessionWork.mockImplementation(
    () => state.stillOpen() && !state.signOutActive
  );
  state.findKnownHosts.mockReturnValue([]);
});

describe('host-key requests', () => {
  it('routes reversed requests for the same host and port to their own attempts', async () => {
    const first = connect('first');
    const second = connect('second');

    handleHostKey(hostKey('second'));
    handleHostKey(hostKey('first'));

    await vi.waitFor(() => {
      expect(second.hostKey?.requestId).toBe('key-second');
      expect(first.hostKey?.requestId).toBe('key-first');
    });
    expect(second.hostKey?.fingerprintSha256).toBe('SHA256:second');
    expect(first.hostKey?.fingerprintSha256).toBe('SHA256:first');
    expect(second.hostKey?.connectAttemptId).toBe('second');
    expect(first.hostKey?.connectAttemptId).toBe('first');
    expect(state.answerHostKey).not.toHaveBeenCalled();
  });

  it('refuses a host-key offer during sign-out even while the attempt is still open', async () => {
    const entry = connect('attempt-1');
    state.signOutActive = true;

    handleHostKey(hostKey('attempt-1'));

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('key-attempt-1', false);
    });
    expect(entry.hostKey).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
  });

  it.each(['', 'previous-attempt'])('refuses an unowned request token %j', async attemptId => {
    const current = connect('current');

    handleHostKey(hostKey(attemptId));

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith(`key-${attemptId}`, false);
    });
    expect(current.hostKey).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
  });

  it('refuses a request whose attempt changed while reading known hosts', async () => {
    const database = Promise.withResolvers<object>();
    state.sshDatabase.mockReturnValue(database.promise);
    const entry = connect('previous');

    handleHostKey(hostKey('previous'));
    entry.connectAttemptId = 'next-hop';
    database.resolve({});

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('key-previous', false);
    });
    expect(entry.hostKey).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
  });

  it('blocks an offered key whose algorithm is unpinned for a pinned host', async () => {
    const entry = connect('attempt-1');
    state.findKnownHosts.mockReturnValue([pinnedKey('ssh-ed25519', 'SHA256:storedEd25519')]);

    handleHostKey({ ...hostKey('attempt-1'), algorithm: 'ssh-rsa' });

    await vi.waitFor(() => {
      expect(entry.hostKey?.knownFingerprintSha256).toBe('SHA256:storedEd25519');
    });
    expect(entry.hostKey?.knownAlgorithm).toBe('ssh-ed25519');
    expect(entry.hostKey?.algorithm).toBe('ssh-rsa');
    expect(state.setPhase).toHaveBeenCalledWith(entry, {
      kind: 'awaiting-host-key',
      hostKey: entry.hostKey,
    });
    expect(state.answerHostKey).not.toHaveBeenCalledWith('key-attempt-1', true);
  });

  it('accepts an offered key with no pinned entries for the host', async () => {
    const entry = connect('attempt-1');

    handleHostKey(hostKey('attempt-1'));

    await vi.waitFor(() => {
      expect(entry.hostKey?.requestId).toBe('key-attempt-1');
    });
    expect(entry.hostKey?.knownFingerprintSha256).toBeNull();
    expect(state.answerHostKey).not.toHaveBeenCalled();
  });
});

describe('disconnect notices', () => {
  it('counts a drop during the initial connection as the connection failing', () => {
    const entry = connect('attempt-1');
    state.sessionById.mockReturnValue({ phase: { kind: 'connecting', attempt: 1 } });

    handleDisconnect({ sessionId: 'native-attempt-1', reason: 'ChannelClosed' });

    expect(vi.mocked(fail)).toHaveBeenCalledWith(entry, 'disconnected', { origin: 'connect' });
  });

  it('counts a drop after the shell opened as a reconnect', () => {
    const entry = connect('attempt-1');
    state.sessionById.mockReturnValue({ phase: { kind: 'connected' } });

    handleDisconnect({ sessionId: 'native-attempt-1', reason: 'ChannelClosed' });

    expect(vi.mocked(fail)).toHaveBeenCalledWith(entry, 'disconnected', { origin: 'session' });
  });

  it('counts a drop during a retry as a reconnect even before the shell opens', () => {
    const entry = connect('attempt-1');
    entry.reconnecting = true;
    state.sessionById.mockReturnValue({ phase: { kind: 'connecting', attempt: 2 } });

    handleDisconnect({ sessionId: 'native-attempt-1', reason: 'ChannelClosed' });

    expect(vi.mocked(fail)).toHaveBeenCalledWith(entry, 'disconnected', { origin: 'session' });
  });
});

describe('host-key decision teardown safety', () => {
  it('trusts and accepts a new key on save', async () => {
    const entry = connect('attempt-1') as LiveSession;

    respondToHostKey(entry, awaitingHostKey('hk-save'), 'save');

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('hk-save', true);
    });
    expect(trustHostKey).toHaveBeenCalledWith(
      {},
      {
        hostPattern: 'prod.test',
        keyAlgorithm: 'ssh-ed25519',
        publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
        fingerprintSha256: 'SHA256:test',
      }
    );
    expect(state.setPhase).toHaveBeenCalledWith(entry, { kind: 'connecting', attempt: 1 });
  });

  it('accepts a new key once without trusting it', async () => {
    const entry = connect('attempt-1') as LiveSession;

    respondToHostKey(entry, awaitingHostKey('hk-once'), 'once');

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('hk-once', true);
    });
    expect(trustHostKey).not.toHaveBeenCalled();
    expect(state.setPhase).toHaveBeenCalledWith(entry, { kind: 'connecting', attempt: 1 });
  });

  it.each(['once', 'save'] as const)(
    'refuses a non-cancel %s decision on a changed host key',
    async decision => {
      const entry = connect('attempt-1') as LiveSession;
      const pending = {
        ...awaitingHostKey('hk-mismatch'),
        knownAlgorithm: 'ssh-ed25519',
        knownFingerprintSha256: 'SHA256:stored',
      };

      respondToHostKey(entry, pending, decision);

      await vi.waitFor(() => {
        expect(state.answerHostKey).toHaveBeenCalledWith('hk-mismatch', false);
      });
      expect(state.answerHostKey).not.toHaveBeenCalledWith('hk-mismatch', true);
      expect(trustHostKey).not.toHaveBeenCalled();
      expect(state.setPhase).not.toHaveBeenCalled();
    }
  );

  it.each(['save', 'once'] as const)(
    'refuses a %s decision when a different key is pinned concurrently after the offer',
    async decision => {
      const entry = connect('attempt-1') as LiveSession;
      state.findKnownHosts.mockReturnValue([pinnedKey('ssh-rsa', 'SHA256:concurrentRsa')]);

      respondToHostKey(entry, awaitingHostKey('hk-concurrent'), decision);

      await vi.waitFor(() => {
        expect(state.answerHostKey).toHaveBeenCalledWith('hk-concurrent', false);
      });
      expect(trustHostKey).not.toHaveBeenCalled();
      expect(state.setPhase).not.toHaveBeenCalled();
    }
  );

  it('rejects without trusting when the session closes while opening sshDatabase', async () => {
    const entry = connect('attempt-1') as LiveSession;
    const dbGate = Promise.withResolvers<Record<string, never>>();
    state.sshDatabase.mockReturnValueOnce(dbGate.promise);
    state.stillOpen.mockReturnValueOnce(true).mockReturnValue(false);

    respondToHostKey(entry, awaitingHostKey('hk-race'), 'save');
    dbGate.resolve({});

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('hk-race', false);
    });
    expect(trustHostKey).not.toHaveBeenCalled();
  });

  it('rejects a host-key decision during sign-out even while the session is still open', async () => {
    const entry = connect('attempt-1') as LiveSession;
    state.signOutActive = true;

    respondToHostKey(entry, awaitingHostKey('hk-signout'), 'save');

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('hk-signout', false);
    });
    expect(state.answerHostKey).not.toHaveBeenCalledWith('hk-signout', true);
    expect(trustHostKey).not.toHaveBeenCalled();
    expect(state.setPhase).not.toHaveBeenCalled();
  });

  it('rejects a host-key decision whose attempt changed while opening sshDatabase', async () => {
    const entry = connect('attempt-1') as LiveSession;
    const dbGate = Promise.withResolvers<Record<string, never>>();
    state.sshDatabase.mockReturnValueOnce(dbGate.promise);

    respondToHostKey(entry, awaitingHostKey('hk-stale-attempt'), 'save');
    entry.connectAttemptId = 'attempt-2';
    dbGate.resolve({});

    await vi.waitFor(() => {
      expect(state.answerHostKey).toHaveBeenCalledWith('hk-stale-attempt', false);
    });
    expect(state.answerHostKey).not.toHaveBeenCalledWith('hk-stale-attempt', true);
    expect(trustHostKey).not.toHaveBeenCalled();
    expect(state.setPhase).not.toHaveBeenCalled();
  });
});
