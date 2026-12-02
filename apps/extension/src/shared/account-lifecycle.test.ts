import { describe, expect, it } from 'vitest';
import {
  claimGrant,
  clearCleanupMarker,
  legacyAccountId,
  legacyOwnership,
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

const jwtWith = (claims: Record<string, unknown>): string => {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `header.${payload}.signature`;
};

describe('account lifecycle markers', () => {
  it('claims a grant and resumes a cleanup a restart left pending', async () => {
    const storage = memoryStorage();
    await claimGrant(storage, { grantId: crypto.randomUUID(), subject: 'subject-1' });
    await expect(readOwner(storage)).resolves.toMatchObject({ subject: 'subject-1' });
    await expect(readPendingCleanup(storage)).resolves.toBeNull();

    await markCleanup(storage, {
      grant: 'grant-1',
      mode: 'clear',
      reason: 'signout',
    });
    await expect(readPendingCleanup(storage)).resolves.toStrictEqual({
      grant: 'grant-1',
      mode: 'clear',
      reason: 'signout',
    });
    await clearCleanupMarker(storage);
    await expect(readPendingCleanup(storage)).resolves.toBeNull();
  });
});

describe('legacy ownership', () => {
  it('reads the device-code claim from the token without sending it', () => {
    /* `generateApiToken` signs exactly this shape for a device-code extension token. */
    expect(legacyAccountId(jwtWith({ apiTokenPepper: 'pepper', kiloUserId: 'user-1' }))).toBe(
      'user-1'
    );
    expect(legacyAccountId(jwtWith({ user_id: 'user-2' }))).toBe('user-2');
    expect(legacyAccountId(jwtWith({ sub: 'user-3' }))).toBe('user-3');
    expect(legacyAccountId('not-a-jwt')).toBeUndefined();
  });

  it('separates a same-account reconnect from another account and from an undecodable one', () => {
    expect(legacyOwnership(jwtWith({ kiloUserId: 'user-1' }), 'user-1')).toBe('same');
    expect(legacyOwnership(jwtWith({ kiloUserId: 'user-2' }), 'user-1')).toBe('different');
    expect(legacyOwnership('opaque', 'user-1')).toBe('unknown');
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
