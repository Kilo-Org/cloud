/* eslint-disable max-classes-per-file, max-lines, vitest/no-hooks -- fake IndexedDB classes model the browser API and each test needs a fresh database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeIndexedDB } from './uts-fake-indexeddb';
import {
  isStoredSessionCorrupt,
  readSession,
  sessionChanges,
  utsSessionStore,
  writeSession,
} from './uts-session-store';

const refreshToken = `kilo_rt_${'A'.repeat(65)}`;
const record = {
  account: { grantId: '11111111-1111-4111-8111-111111111111', subject: 'subject' },
  keys: undefined,
  kind: 'active' as const,
  refreshToken,
};

describe('environment-separated account storage', () => {
  let fake = new FakeIndexedDB();
  beforeEach(() => {
    fake = new FakeIndexedDB();
    vi.stubGlobal('indexedDB', fake);
  });
  afterEach(() => {
    for (const db of fake.created) {
      if (!db.closed) {
        db.dispatchEvent(new Event('versionchange'));
      }
    }
    vi.unstubAllGlobals();
  });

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

  it('reuses one open connection across reads and writes', async () => {
    await expect(readSession('development')).resolves.toBeUndefined();
    await writeSession('development', record);
    await expect(isStoredSessionCorrupt('development')).resolves.toBe(false);
    await expect(readSession('development')).resolves.toMatchObject({ kind: 'active' });
    expect(fake.openCalls).toStrictEqual(['kilo-uts-account-development']);
    expect(fake.created).toMatchObject([{ closed: false }]);
  });

  it('deduplicates concurrent open requests', async () => {
    await Promise.all([
      readSession('development'),
      readSession('development'),
      isStoredSessionCorrupt('development'),
    ]);
    expect(fake.openCalls).toStrictEqual(['kilo-uts-account-development']);
    expect(fake.created).toHaveLength(1);
  });

  it('keeps a distinct database connection per environment', async () => {
    await writeSession('development', record);
    await writeSession('production', record);
    await expect(readSession('development')).resolves.toMatchObject({ kind: 'active' });
    await expect(readSession('production')).resolves.toMatchObject({ kind: 'active' });
    expect(fake.openCalls).toStrictEqual([
      'kilo-uts-account-development',
      'kilo-uts-account-production',
    ]);
    expect(fake.created).toHaveLength(2);
  });

  it('evicts a failed open so the next operation retries', async () => {
    fake.failNextOpen = 1;
    await expect(readSession('development')).rejects.toThrow('open failed');
    await expect(readSession('development')).resolves.toBeUndefined();
    expect(fake.openCalls).toHaveLength(2);
  });

  it('evicts a synchronous open throw so the next operation retries', async () => {
    fake.throwNextOpen = true;
    await expect(readSession('development')).rejects.toThrow('open threw');
    await expect(readSession('development')).resolves.toBeUndefined();
    expect(fake.openCalls).toHaveLength(2);
  });

  it('closes and evicts the connection on versionchange', async () => {
    await readSession('development');
    const db = fake.created[0]!;
    db.dispatchEvent(new Event('versionchange'));
    expect(db.closed).toBe(true);
    await readSession('development');
    expect(fake.openCalls).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
  });

  it('evicts the connection on close so the next operation reopens', async () => {
    await readSession('development');
    fake.created[0]!.dispatchEvent(new Event('close'));
    await readSession('development');
    expect(fake.openCalls).toHaveLength(2);
  });

  it('retries once on a stale transaction handle', async () => {
    await readSession('development');
    const stale = fake.created[0]!;
    stale.failNextTransaction = true;
    await expect(readSession('development')).resolves.toBeUndefined();
    expect(stale.closed).toBe(true);
    expect(fake.openCalls).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
  });

  it('evicts and closes idle connections after the TTL expires', async () => {
    let now = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await readSession('development');
      expect(fake.openCalls).toHaveLength(1);
      const first = fake.created[0]!;
      expect(first.closed).toBe(false);
      now = 24 * 60 * 60 * 1000;
      await readSession('development');
      expect(first.closed).toBe(true);
      expect(fake.openCalls).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
