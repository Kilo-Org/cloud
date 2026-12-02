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

    await markCleanup(storage, 'grant-1');
    await expect(readPendingCleanup(storage)).resolves.toBe('grant-1');
    await clearCleanupMarker(storage);
    await expect(readPendingCleanup(storage)).resolves.toBeNull();
  });
});

describe('legacy ownership', () => {
  it('reads the Kilo account id from the token without sending it', () => {
    expect(legacyAccountId(jwtWith({ user_id: 'user-1' }))).toBe('user-1');
    expect(legacyAccountId(jwtWith({ sub: 'user-2' }))).toBe('user-2');
    expect(legacyAccountId('not-a-jwt')).toBeUndefined();
  });

  it('separates a same-account reconnect from another account and from an undecodable one', () => {
    expect(legacyOwnership(jwtWith({ user_id: 'user-1' }), 'user-1')).toBe('same');
    expect(legacyOwnership(jwtWith({ user_id: 'user-2' }), 'user-1')).toBe('different');
    expect(legacyOwnership('opaque', 'user-1')).toBe('unknown');
  });
});
