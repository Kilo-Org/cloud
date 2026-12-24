import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type HostKeyRequest,
  type KeyboardInteractiveRequest,
} from '../../../../modules/kilo-ssh/src';
import { fail } from './fail';
import { type LiveSession } from './live';
import { type SshHostKeyAwaiting } from './types';
import {
  handleDisconnect,
  handleHostKey,
  handlePrompts,
  respondToHostKey,
} from './server-requests';

type ConnectingSession = Pick<
  LiveSession,
  | 'connecting'
  | 'connectAttemptId'
  | 'connectAttemptTarget'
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
}));

vi.mock('../native', () => ({
  sshPackage: () =>
    Promise.resolve({
      answerHostKey: state.answerHostKey,
      answerPrompts: state.answerPrompts,
    }),
}));
vi.mock('../store', () => ({ sshDatabase: state.sshDatabase }));
vi.mock('../known-hosts', () => ({ findKnownHost: () => null, trustHostKey: vi.fn() }));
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

const request = (
  prompts: KeyboardInteractiveRequest['prompts'],
  attemptId = 'attempt-1'
): KeyboardInteractiveRequest => ({
  sessionId: `native-${attemptId}`,
  attemptId,
  requestId: `prompts-${attemptId}`,
  name: '',
  instructions: '',
  prompts,
});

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
  knownFingerprintSha256: null,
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
});

describe('keyboard-interactive rounds', () => {
  it('routes concurrent password prompts to the originating attempt', () => {
    const first = connect('first');
    const second = connect('second');
    const firstPrompts = [{ text: 'First password', echo: false }];
    const secondPrompts = [{ text: 'Second password', echo: false }];

    handlePrompts(request(secondPrompts, 'second'));
    handlePrompts(request(firstPrompts, 'first'));

    expect(second.prompts?.requestId).toBe('prompts-second');
    expect(second.prompts?.prompts).toEqual(secondPrompts);
    expect(first.prompts?.requestId).toBe('prompts-first');
    expect(first.prompts?.prompts).toEqual(firstPrompts);
    expect(state.answerPrompts).not.toHaveBeenCalled();
  });

  it('acknowledges the final empty PAM round without opening an empty sheet', async () => {
    const entry = connect('attempt-1');

    handlePrompts(request([]));

    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith('prompts-attempt-1', []);
    });
    expect(entry.prompts).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
  });

  it('still presents rounds that ask for an answer', () => {
    const entry = connect('attempt-1');
    entry.connectAttemptTarget = 'jump@bastion.test:22';
    const prompts = [{ text: 'Password', echo: false }];

    handlePrompts(request(prompts));

    expect(entry.prompts?.hostTarget).toBe('jump@bastion.test:22');
    expect(entry.prompts?.prompts).toEqual(prompts);
    expect(state.setPhase).toHaveBeenCalledWith(entry, {
      kind: 'awaiting-prompts',
      prompts: entry.prompts,
    });
    expect(state.answerPrompts).not.toHaveBeenCalled();
  });

  it.each(['', 'previous-attempt'])('cancels an unowned round %j', async attemptId => {
    const entry = connect('current');

    handlePrompts(request([{ text: 'Password', echo: false }], attemptId));

    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith(`prompts-${attemptId}`, null);
    });
    expect(entry.prompts).toBeNull();
  });

  it('cancels even an empty round when no connection owns it', async () => {
    handlePrompts(request([]));
    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith('prompts-attempt-1', null);
    });
  });

  it('cancels rounds exceeding prompt count or byte bounds without rendering them', async () => {
    const entry = connect('attempt-1');
    const oversized = 'x'.repeat(4097);
    const chunk = 'a'.repeat(4096);
    const single = [{ text: 'Password', echo: false }];
    const badRounds = [
      request(Array.from({ length: 17 }, (_, i) => ({ text: `Prompt ${i}`, echo: false }))),
      { ...request(single), name: oversized },
      { ...request(single), instructions: oversized },
      request([{ text: oversized, echo: false }]),
      request(Array.from({ length: 5 }, () => ({ text: chunk, echo: false }))),
      // 2049 two-byte UTF-8 chars: 2049 UTF-16 code units (<4096), 4098 UTF-8 bytes (>4096).
      request([{ text: 'é'.repeat(2049), echo: false }]),
    ];
    for (const round of badRounds) {
      handlePrompts(round);
    }
    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledTimes(badRounds.length);
    });
    for (let i = 1; i <= badRounds.length; i += 1) {
      expect(state.answerPrompts).toHaveBeenNthCalledWith(i, 'prompts-attempt-1', null);
    }
    expect(entry.prompts).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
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
  it('rejects without trusting when the session closes while opening sshDatabase', async () => {
    const { trustHostKey } = await import('../known-hosts');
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
    const { trustHostKey } = await import('../known-hosts');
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
    const { trustHostKey } = await import('../known-hosts');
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
