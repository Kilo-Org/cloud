import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshHost } from '../hosts';
import { resetSessionForwards } from '../forwards-runtime';
import { forgetIdleNotify } from './idle-notify';
import { createLiveSession, live } from './live';
import { closeStale } from './rehydrate-cleanup';
import { patchSession, refreshSession } from './session-store';

vi.mock('../native', () => ({ sshPackage: vi.fn() }));
vi.mock('../forwards-runtime', () => ({ resetSessionForwards: vi.fn(() => Promise.resolve()) }));
vi.mock('./idle-notify', () => ({ forgetIdleNotify: vi.fn() }));
vi.mock('./session-store', () => ({ patchSession: vi.fn(), refreshSession: vi.fn() }));

const HOST = {
  id: 'host',
  hostname: 'fixture.test',
  port: 22,
  username: 'user',
} as unknown as SshHost;

beforeEach(() => {
  live.clear();
  vi.clearAllMocks();
});

describe('closeStale', () => {
  it('clears all runtime teardown state while keeping the closed entry', () => {
    const abortController = new AbortController();
    const timer = setTimeout(() => undefined, 60_000);
    const entry = createLiveSession({
      id: 'stale',
      authEpoch: 0,
      host: HOST,
      nativeSessionId: 'native-1',
      jumpSessionIds: ['hop-1'],
      connecting: true,
      reconnecting: true,
      timer,
      attemptAbort: abortController,
      connectAttemptId: 'attempt-1',
      connectAttemptTarget: 'user@fixture.test:22',
    });
    live.set(entry.id, entry);

    closeStale(entry.id);
    clearTimeout(timer);

    expect(live.get(entry.id)).toBe(entry);
    expect(entry.timer).toBeNull();
    expect(abortController.signal.aborted).toBe(true);
    expect(entry.attemptAbort).toBeNull();
    expect(entry.connectAttemptId).toBeNull();
    expect(entry.connectAttemptTarget).toBeNull();
    expect(entry.nativeSessionId).toBeNull();
    expect(entry.jumpSessionIds).toEqual([]);
    expect(entry.connecting).toBe(false);
    expect(entry.reconnecting).toBe(false);
    expect(patchSession).toHaveBeenCalledWith(entry.id, {
      phase: { kind: 'closed', reason: 'disconnected', retryable: false },
      shellId: null,
      pendingCommand: null,
    });
    expect(refreshSession).toHaveBeenCalledWith(entry.id);
    expect(forgetIdleNotify).toHaveBeenCalledWith(entry.id);
    expect(resetSessionForwards).toHaveBeenCalledWith(entry.id);
  });
});
