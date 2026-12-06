import { describe, expect, it } from 'vitest';
import {
  claimGrant,
  clearCleanupMarker,
  markCleanup,
  readOwner,
  readPendingCleanup,
} from './account-lifecycle';

const memoryStorage = (initial: Record<string, string | boolean> = {}) => {
  const values = new Map<string, string | boolean>(Object.entries(initial));
  return {
    getItem: (key: string) => Promise.resolve(values.get(key)),
    removeItem: (key: string) => {
      values.delete(key);
      return Promise.resolve();
    },
    setItem: (key: string, value: string | boolean) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
};

describe('account lifecycle markers', () => {
  it('claims a grant and resumes a cleanup a restart left pending', async () => {
    const storage = memoryStorage();
    await claimGrant(storage, { grantId: crypto.randomUUID(), subject: 'subject-1' });
    await expect(readOwner(storage)).resolves.toMatchObject({ subject: 'subject-1' });
    await expect(readPendingCleanup(storage)).resolves.toBeNull();

    await markCleanup(storage, { grant: 'grant-1', reason: 'signout', subject: 'subject-1' });
    await expect(readPendingCleanup(storage)).resolves.toStrictEqual({
      grant: 'grant-1',
      reason: 'signout',
      subject: 'subject-1',
    });
    await clearCleanupMarker(storage);
    await expect(readPendingCleanup(storage)).resolves.toBeNull();
  });
});

describe('unreadable markers', () => {
  it('reports an owner marker it cannot parse instead of treating the account as absent', async () => {
    const storage = memoryStorage({ 'local:kiloAccountOwner': 'not-json' });
    await expect(readOwner(storage)).rejects.toThrow(/owner marker/u);
  });

  it('treats a null read from the storage API as an absent marker', async () => {
    const storage = {
      getItem: () => Promise.resolve(null),
      removeItem: () => Promise.resolve(),
      setItem: () => Promise.resolve(),
    };
    await expect(readOwner(storage)).resolves.toBeNull();
    await expect(readPendingCleanup(storage)).resolves.toBeNull();
  });

  it('reports a cleanup marker it cannot parse instead of dropping the barrier', async () => {
    const storage = memoryStorage({ 'local:kiloAccountCleanup': 'not-json' });
    await expect(readPendingCleanup(storage)).rejects.toThrow(/cleanup marker/u);
  });
});
