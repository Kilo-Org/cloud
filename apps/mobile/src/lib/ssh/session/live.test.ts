import { beforeEach, describe, expect, it } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { type SshHost } from '../hosts';
import { canProceedWithSessionWork, live, type LiveSession, stillOpen } from './live';

const HOST: SshHost = {
  id: 'host-1',
  label: 'fixture',
  hostname: 'fixture.test',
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

function makeEntry(authEpoch: number): LiveSession {
  return {
    id: 'session-1',
    authEpoch,
    ownerUserId: 'user-1',
    host: HOST,
    nativeSessionId: 'native-1',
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
  };
}

beforeEach(() => {
  live.clear();
  setSignOutActive(false);
});

describe('stillOpen', () => {
  it('stays true during a transient sign-out flag so rollback keeps disconnect handling active', () => {
    const entry = makeEntry(currentAuthEpoch());
    live.set(entry.id, entry);

    setSignOutActive(true);
    expect(stillOpen(entry)).toBe(true);
  });

  it('returns false once the auth epoch advances or the entry is removed from live', () => {
    const entry = makeEntry(currentAuthEpoch());
    live.set(entry.id, entry);
    expect(stillOpen(entry)).toBe(true);

    bumpAuthEpoch();
    expect(stillOpen(entry)).toBe(false);

    const fresh = makeEntry(currentAuthEpoch());
    live.set(fresh.id, fresh);
    expect(stillOpen(fresh)).toBe(true);
    live.delete(fresh.id);
    expect(stillOpen(fresh)).toBe(false);
  });
});

describe('canProceedWithSessionWork', () => {
  it('blocks active connection work while sign-out is active without changing stillOpen', () => {
    const entry = makeEntry(currentAuthEpoch());
    live.set(entry.id, entry);

    setSignOutActive(true);
    expect(stillOpen(entry)).toBe(true);
    expect(canProceedWithSessionWork(entry)).toBe(false);

    setSignOutActive(false);
    expect(canProceedWithSessionWork(entry)).toBe(true);
  });
});
