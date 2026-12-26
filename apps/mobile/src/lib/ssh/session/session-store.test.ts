import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshHost } from '../hosts';
import { live, type LiveSession } from './live';
import {
  clearSessions,
  markSessionsRehydrated,
  refreshSession,
  sessionById,
  sessionList,
  sessionsRehydrated,
  setPhase,
  subscribeSessions,
  writeSession,
} from './session-store';
import { type SshSessionPhase } from './types';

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

function makeLiveEntry(id: string, overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id,
    authEpoch: 0,
    host: HOST,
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
    ...overrides,
  };
}

function seed(
  id: string,
  phase?: SshSessionPhase,
  overrides: Partial<LiveSession> = {}
): LiveSession {
  const entry = makeLiveEntry(id, overrides);
  live.set(id, entry);
  writeSession({
    id,
    startedAt: 0,
    phase: phase ?? { kind: 'connected' },
    shellId: null,
    pendingCommand: null,
  });
  return entry;
}

let unsubscribe: (() => void) | null = null;

beforeEach(() => {
  live.clear();
  clearSessions();
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = null;
});

describe('clearSessions', () => {
  it('resets the rehydration latch and notifies subscribers on an empty rehydrated store', () => {
    markSessionsRehydrated();
    const listener = vi.fn<() => void>();
    unsubscribe = subscribeSessions(listener);

    expect(sessionsRehydrated()).toBe(true);
    expect(sessionList()).toEqual([]);

    clearSessions();

    expect(sessionsRehydrated()).toBe(false);
    expect(sessionList()).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('is a no-op when the empty store was never rehydrated', () => {
    const listener = vi.fn<() => void>();
    unsubscribe = subscribeSessions(listener);

    expect(sessionsRehydrated()).toBe(false);

    clearSessions();

    expect(sessionsRehydrated()).toBe(false);
    expect(sessionList()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  });

  it('removes session rows, resets the rehydration latch, and notifies subscribers on a populated store', () => {
    seed('session-1');
    seed('session-2');
    markSessionsRehydrated();
    const listener = vi.fn<() => void>();
    unsubscribe = subscribeSessions(listener);

    clearSessions();

    expect(sessionsRehydrated()).toBe(false);
    expect(sessionList()).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('allows a subsequent rehydration pass after resetting the latch on an empty store', () => {
    markSessionsRehydrated();
    clearSessions();
    const listener = vi.fn<() => void>();
    unsubscribe = subscribeSessions(listener);

    markSessionsRehydrated();

    expect(sessionsRehydrated()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    markSessionsRehydrated();

    expect(sessionsRehydrated()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('live projection', () => {
  it('projects host identity and the native id from the live entry and refreshes on change', () => {
    const entry = seed('session-1');
    expect(sessionById('session-1')).toMatchObject({
      hostId: 'host-1',
      label: 'bastion',
      target: 'user@172.19.0.4:2222',
      nativeSessionId: null,
    });

    const before = sessionById('session-1');
    entry.host = { ...HOST, label: 'renamed', hostname: 'renamed.test', port: 2200 };
    entry.nativeSessionId = 'native-1';
    refreshSession('session-1');

    expect(sessionById('session-1')).not.toBe(before);
    expect(sessionById('session-1')).toMatchObject({
      hostId: 'host-1',
      label: 'renamed',
      target: 'user@renamed.test:2200',
      nativeSessionId: 'native-1',
    });
  });

  it('keeps projected sessions and the snapshot stable across unrelated publishes', () => {
    seed('session-1');
    seed('session-2');
    const listed = sessionList();
    const first = sessionById('session-1');
    const second = sessionById('session-2');

    refreshSession('session-1');

    expect(sessionList()).toBe(listed);
    expect(sessionById('session-1')).toBe(first);
    expect(sessionById('session-2')).toBe(second);

    refreshSession('session-1');
    expect(sessionList()).toBe(listed);

    const entry = live.get('session-2');
    if (entry === undefined) {
      throw new Error('live fixture missing');
    }
    entry.host = { ...HOST, label: 'other' };
    refreshSession('session-2');

    expect(sessionList()).not.toBe(listed);
    expect(sessionById('session-1')).toBe(first);
    expect(sessionById('session-2')).not.toBe(second);
    expect(sessionById('session-2')?.label).toBe('other');
  });

  it('projects awaiting prompt and host-key payloads from the live entry', () => {
    const entry = seed('session-1');
    const prompts = [{ text: 'OTP:', echo: false }] as const;
    const round = {
      requestId: 'prompt-1',
      name: 'Auth',
      instructions: '',
      prompts,
    };
    entry.prompts = round;
    setPhase(entry, { kind: 'awaiting-prompts', prompts: round });
    expect(sessionById('session-1')?.phase).toEqual({
      kind: 'awaiting-prompts',
      prompts: round,
    });

    const nextRound = { ...round, requestId: 'prompt-2' };
    entry.prompts = nextRound;
    refreshSession('session-1');
    expect(sessionById('session-1')?.phase).toEqual({
      kind: 'awaiting-prompts',
      prompts: nextRound,
    });

    const hostKey = {
      requestId: 'host-key-1',
      connectAttemptId: 'attempt-1',
      hostPattern: 'host.test',
      algorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
      fingerprintSha256: 'SHA256:test',
      knownAlgorithm: null,
      knownFingerprintSha256: null,
    };
    entry.prompts = null;
    entry.hostKey = hostKey;
    setPhase(entry, { kind: 'awaiting-host-key', hostKey });
    expect(sessionById('session-1')?.phase).toEqual({
      kind: 'awaiting-host-key',
      hostKey,
    });

    entry.hostKey = null;
    refreshSession('session-1');
    expect(sessionById('session-1')?.phase).toEqual({ kind: 'connecting', attempt: 0 });
  });

  it('derives connecting and reconnecting attempt numbers from the live entry', () => {
    const entry = seed('session-1', { kind: 'connecting', attempt: 99 }, { attempt: 3 });
    expect(sessionById('session-1')?.phase).toEqual({ kind: 'connecting', attempt: 3 });

    entry.attempt = 4;
    refreshSession('session-1');
    expect(sessionById('session-1')?.phase).toEqual({ kind: 'connecting', attempt: 4 });

    writeSession({
      id: 'session-1',
      startedAt: 0,
      phase: { kind: 'reconnecting', attempt: 77, reason: 'Network' },
      shellId: null,
      pendingCommand: null,
    });
    expect(sessionById('session-1')?.phase).toEqual({
      kind: 'reconnecting',
      attempt: 5,
      reason: 'Network',
    });

    entry.attempt = 6;
    refreshSession('session-1');
    expect(sessionById('session-1')?.phase).toEqual({
      kind: 'reconnecting',
      attempt: 7,
      reason: 'Network',
    });
  });

  it('ignores legacy derived fields passed to writeSession', () => {
    live.set('session-1', makeLiveEntry('session-1', { nativeSessionId: 'native-1' }));
    writeSession({
      id: 'session-1',
      hostId: 'stale-host',
      label: 'stale-label',
      target: 'stale@example.test:22',
      startedAt: 0,
      phase: { kind: 'connected' },
      shellId: null,
      nativeSessionId: 'stale-native',
      pendingCommand: null,
    });

    expect(sessionById('session-1')).toMatchObject({
      hostId: 'host-1',
      label: 'bastion',
      target: 'user@172.19.0.4:2222',
      nativeSessionId: 'native-1',
    });
  });
});
