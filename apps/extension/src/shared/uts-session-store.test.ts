import { UTS_REFRESH_TOKEN_PREFIX } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFakeIndexedDB } from './uts-fake-indexeddb.test-support';
import type { FakeIndexedDBInstallation } from './uts-fake-indexeddb.test-support';
import {
  isStoredSessionCorrupt,
  readSession,
  sessionChanges,
  utsSessionStore,
  writeSession,
} from './uts-session-store';
import type { StoredUtsSession } from './uts-session-store';

const refreshToken = `${UTS_REFRESH_TOKEN_PREFIX}${'A'.repeat(65)}`;

async function makeKeys(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
}

describe('environment-separated account storage', () => {
  it('names a distinct database, lock and channel per environment', () => {
    expect(utsSessionStore('development')).toBe('kilo-uts-account-development');
    expect(utsSessionStore('production')).toBe('kilo-uts-account-production');
    expect(utsSessionStore('development')).not.toBe(utsSessionStore('production'));
    expect(sessionChanges('development').name).not.toBe(sessionChanges('production').name);
    expect(sessionChanges('production').name).toBe(utsSessionStore('production'));
  });

  it('reuses one channel per environment', () => {
    expect(sessionChanges('development')).toBe(sessionChanges('development'));
  });
});

describe('account session record storage', () => {
  let indexedDB: FakeIndexedDBInstallation;

  beforeEach(() => {
    indexedDB = installFakeIndexedDB();
  });

  afterEach(() => {
    indexedDB.restore();
  });

  it('writes, reads and deletes the stored session', async () => {
    const keys = await makeKeys();
    const record: StoredUtsSession = {
      account: { grantId: crypto.randomUUID(), subject: 'synthetic-account' },
      keys,
      kind: 'active',
      refreshToken,
    };
    await writeSession('development', record);
    expect(await readSession('development')).toEqual(record);
    expect(await isStoredSessionCorrupt('development')).toBe(false);
    await writeSession('development');
    expect(await readSession('development')).toBeUndefined();
  });

  it('keeps a corrupt record apart from a missing record', async () => {
    expect(await describeRead('development')).toEqual({ corrupt: false, session: undefined });
    indexedDB.seed('kilo-uts-account-production', 'session', 'account', { kind: 'broken' });
    expect(await isStoredSessionCorrupt('production')).toBe(true);
    await expect(readSession('production')).rejects.toThrow(TypeError);
  });

  it('does not write when the signal is already aborted', async () => {
    const keys = await makeKeys();
    const record: StoredUtsSession = {
      account: { grantId: crypto.randomUUID(), subject: 'synthetic-account' },
      keys,
      kind: 'active',
      refreshToken,
    };
    await writeSession('development', record);
    const controller = new AbortController();
    controller.abort();
    await expect(writeSession('development', undefined, controller.signal)).rejects.toThrow();
    expect(await readSession('development')).toEqual(record);
  });
});

async function describeRead(environment: Parameters<typeof readSession>[0]) {
  return {
    corrupt: await isStoredSessionCorrupt(environment),
    session: await readSession(environment),
  };
}
