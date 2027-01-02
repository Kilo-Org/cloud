import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_MIGRATION_KEY,
  claimGrant,
  clearCleanupMarker,
  isMigrationComplete,
  markCleanup,
  markMigrationComplete,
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

describe('migration marker', () => {
  it('reports completion only for the migrated subject', async () => {
    const storage = memoryStorage();
    await expect(isMigrationComplete(storage, 'subject-1')).resolves.toBe(false);

    await markMigrationComplete(storage, 'subject-1');

    await expect(isMigrationComplete(storage, 'subject-1')).resolves.toBe(true);
    await expect(isMigrationComplete(storage, 'subject-2')).resolves.toBe(false);
  });

  it('treats malformed markers as incomplete', async () => {
    const storage = memoryStorage({ [ACCOUNT_MIGRATION_KEY]: 'not-json' });
    await expect(isMigrationComplete(storage, 'subject-1')).resolves.toBe(false);
  });

  it('rejects an empty subject without modifying storage', async () => {
    const storage = memoryStorage({ [ACCOUNT_MIGRATION_KEY]: '{"subject":"existing"}' });
    await expect(markMigrationComplete(storage, '')).rejects.toThrow(/migration marker/u);
    await expect(storage.getItem(ACCOUNT_MIGRATION_KEY)).resolves.toBe('{"subject":"existing"}');
  });
});

describe('marker writes', () => {
  it('rejects an invalid grant without modifying storage', async () => {
    const storage = memoryStorage({
      'local:kiloAccountOwner': '{"grantId":"existing","subject":"s"}',
    });
    await expect(
      claimGrant(storage, { grantId: 'not-a-uuid', subject: 'subject-1' })
    ).rejects.toThrow(/grant/u);
    await expect(storage.getItem('local:kiloAccountOwner')).resolves.toBe(
      '{"grantId":"existing","subject":"s"}'
    );
  });

  it('rejects an invalid cleanup intent without modifying storage', async () => {
    const storage = memoryStorage({
      'local:kiloAccountCleanup': '{"grant":null,"reason":"absent"}',
    });
    await expect(
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- exercises the runtime guard for a reason outside CleanupReason
      markCleanup(storage, { grant: 'grant-1', reason: 'unknown' as never })
    ).rejects.toThrow(/intent/u);
    await expect(storage.getItem('local:kiloAccountCleanup')).resolves.toBe(
      '{"grant":null,"reason":"absent"}'
    );
  });

  it('rejects a grant with an empty subject without modifying storage', async () => {
    const storage = memoryStorage({
      'local:kiloAccountOwner': '{"grantId":"existing","subject":"s"}',
    });
    await expect(
      claimGrant(storage, { grantId: crypto.randomUUID(), subject: '' })
    ).rejects.toThrow(/grant/u);
    await expect(storage.getItem('local:kiloAccountOwner')).resolves.toBe(
      '{"grantId":"existing","subject":"s"}'
    );
  });

  it('strips extra properties when writing markers', async () => {
    const grantId = crypto.randomUUID();
    const grant = { extra: true, grantId, subject: 'subject-1' } as const;
    const ownerStorage = memoryStorage();
    await claimGrant(ownerStorage, grant);
    await expect(ownerStorage.getItem('local:kiloAccountOwner')).resolves.toBe(
      JSON.stringify({ grantId, subject: 'subject-1' })
    );

    const intent = { extra: true, grant: 'grant-1', reason: 'absent' } as const;
    const cleanupStorage = memoryStorage();
    await markCleanup(cleanupStorage, intent);
    await expect(cleanupStorage.getItem('local:kiloAccountCleanup')).resolves.toBe(
      JSON.stringify({ grant: 'grant-1', reason: 'absent' })
    );
  });
});

const cleanupReasons = ['absent', 'expired', 'signout', 'switch'] as const;
const cleanupIntents = cleanupReasons.flatMap(reason => [
  { grant: null, reason },
  { grant: 'grant-1', reason, subject: null },
  { grant: 'grant-1', reason, subject: 'subject-1' },
]);

describe('cleanup intent round-trips', () => {
  it('round-trips every reason and optional subject shape', async () => {
    await Promise.all(
      cleanupIntents.map(async intent => {
        const storage = memoryStorage();
        await markCleanup(storage, intent);
        await expect(readPendingCleanup(storage)).resolves.toStrictEqual(intent);
      })
    );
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
