import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearSessions,
  markSessionsRehydrated,
  sessionList,
  sessionsRehydrated,
  subscribeSessions,
  writeSession,
} from './session-store';
import { type SshSession } from './types';

const session = (id: string): SshSession => ({
  id,
  hostId: 'host-1',
  label: 'bastion',
  target: 'user@172.19.0.4:2222',
  startedAt: 0,
  phase: { kind: 'connected' },
  shellId: null,
  nativeSessionId: null,
  pendingCommand: null,
});

let unsubscribe: (() => void) | null = null;

beforeEach(() => {
  // Leave the module-level store empty and non-rehydrated between tests.
  writeSession(session('reset-seed'));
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
    writeSession(session('session-1'));
    writeSession(session('session-2'));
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
