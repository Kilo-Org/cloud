/**
 * @jest-environment node
 */
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { kilocode_users, type User } from '@kilocode/db/schema';
import {
  capturedUpdates,
  returningQueue,
  selectQueue,
  setMockExistingUser,
  txSelectQueue,
} from './link-account-db-mock';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { linkAccountToExistingUser } from './index';

const dialect = new PgDialect();

/** Every profile write is refused once the account is erased or blocked. */
const STILL_ADMITTED_SQL =
  '("kilocode_users"."id" = $1 and "kilocode_users"."blocked_at" is null and "kilocode_users"."blocked_reason" is null)';

function compileSql(expr: SQL | undefined) {
  if (!expr) return { sql: '', params: [] as unknown[] };
  const { sql, params } = dialect.sqlToQuery(expr);
  return { sql, params };
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user-1',
    google_user_email: 'ada@acme.test',
    google_user_name: 'ada',
    google_user_image_url: 'https://example.com/old.png',
    hosted_domain: null,
    display_name_edited_at: null,
    avatar_edited_at: null,
    ...overrides,
  } as User;
}

describe('linkAccountToExistingUser display_name_edited_at write-time guard', () => {
  beforeEach(() => {
    capturedUpdates.length = 0;
    selectQueue.length = 0;
    txSelectQueue.length = 0;
    returningQueue.length = 0;
    jest.clearAllMocks();
  });

  afterEach(() => {
    expect(selectQueue).toEqual([]);
    expect(txSelectQueue).toEqual([]);
    expect(returningQueue).toEqual([]);
  });

  test('guards google_user_name backfill with display_name_edited_at IS NULL while still updating hosted_domain and image URL when concurrent edit wins', async () => {
    const mockExistingUser = setMockExistingUser(makeUser());
    // 1. getUserAuthProviders before link
    // 2. getUserAuthProviders inside linkAuthProviderToUser
    selectQueue.push([], []);
    // Locked row inside linkAuthProviderToUser transaction
    txSelectQueue.push([mockExistingUser]);
    // Guarded hosted_domain UPDATE succeeds (the account is still admitted)
    // Guarded google_user_name UPDATE returns 0 rows (concurrent user.updateProfile won)
    // Guarded google_user_image_url UPDATE succeeds (avatar_edited_at is still null)
    returningQueue.push([{ id: 'user-1' }], [], [{ id: 'user-1' }]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/new.png',
      hosted_domain: 'acme.test',
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(3);
    const [domainUpdate, nameUpdate, imageUpdate] = capturedUpdates;

    expect(domainUpdate.table).toBe(kilocode_users);
    expect(domainUpdate.values).toEqual({
      hosted_domain: 'acme.test',
    });
    expect(compileSql(domainUpdate.where)).toEqual({
      sql: STILL_ADMITTED_SQL,
      params: ['user-1'],
    });

    expect(nameUpdate.table).toBe(kilocode_users);
    expect(nameUpdate.values).toEqual({ google_user_name: 'Ada Lovelace' });
    expect(compileSql(nameUpdate.where)).toEqual({
      sql: `(${STILL_ADMITTED_SQL} and "kilocode_users"."display_name_edited_at" is null)`,
      params: ['user-1'],
    });

    expect(imageUpdate.table).toBe(kilocode_users);
    expect(imageUpdate.values).toEqual({ google_user_image_url: 'https://example.com/new.png' });
    expect(compileSql(imageUpdate.where)).toEqual({
      sql: `(${STILL_ADMITTED_SQL} and "kilocode_users"."avatar_edited_at" is null)`,
      params: ['user-1'],
    });

    // Hosted domain and avatar still applied; display name was not overwritten in memory either.
    expect(result.user.hosted_domain).toBe('acme.test');
    expect(result.user.google_user_image_url).toBe('https://example.com/new.png');
    expect(result.user.google_user_name).toBe('ada');
  });

  test('applies google_user_name backfill when display_name_edited_at is still null at write time', async () => {
    const mockExistingUser = setMockExistingUser(makeUser());
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);
    returningQueue.push([{ google_user_name: 'Ada Lovelace' }]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/old.png',
      hosted_domain: null,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(1);
    const [nameUpdate] = capturedUpdates;
    expect(nameUpdate.table).toBe(kilocode_users);
    expect(nameUpdate.values).toEqual({ google_user_name: 'Ada Lovelace' });
    expect(compileSql(nameUpdate.where)).toEqual({
      sql: `(${STILL_ADMITTED_SQL} and "kilocode_users"."display_name_edited_at" is null)`,
      params: ['user-1'],
    });
    expect(result.user.google_user_name).toBe('Ada Lovelace');
  });

  test('skips google_user_name update when user already edited a searchable display name', async () => {
    const mockExistingUser = setMockExistingUser(
      makeUser({
        google_user_name: 'ada',
        display_name_edited_at: '2026-12-17T19:00:00.000Z',
      })
    );
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);
    returningQueue.push([{ id: 'user-1' }], [{ id: 'user-1' }]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/new.png',
      hosted_domain: 'acme.test',
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(2);
    expect(capturedUpdates[0].values).toEqual({ hosted_domain: 'acme.test' });
    expect(capturedUpdates[1].values).toEqual({
      google_user_image_url: 'https://example.com/new.png',
    });
    expect(compileSql(capturedUpdates[1].where)).toEqual({
      sql: `(${STILL_ADMITTED_SQL} and "kilocode_users"."avatar_edited_at" is null)`,
      params: ['user-1'],
    });
    expect(result.user.google_user_name).toBe('ada');
  });

  test('guards non-searchable display name repair with optimistic concurrency when display_name_edited_at is set', async () => {
    const mockExistingUser = setMockExistingUser(
      makeUser({
        google_user_name: 'ada@acme.test',
        display_name_edited_at: '2026-12-17T19:00:00.000Z',
      })
    );
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);
    returningQueue.push([{ google_user_name: 'Ada Lovelace' }]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/old.png',
      hosted_domain: null,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(1);
    const [nameUpdate] = capturedUpdates;
    expect(nameUpdate.table).toBe(kilocode_users);
    expect(nameUpdate.values).toEqual({ google_user_name: 'Ada Lovelace' });
    expect(compileSql(nameUpdate.where)).toEqual({
      sql: `(${STILL_ADMITTED_SQL} and "kilocode_users"."display_name_edited_at" = $2 and "kilocode_users"."google_user_name" = $3)`,
      params: ['user-1', '2026-12-17T19:00:00.000Z', 'ada@acme.test'],
    });
    expect(result.user.google_user_name).toBe('Ada Lovelace');
  });

  test('reuses a matching prefetched user without refetching and clones before backfill', async () => {
    setMockExistingUser(undefined);
    const prefetched = makeUser();
    selectQueue.push([], []);
    txSelectQueue.push([prefetched]);
    returningQueue.push([{ google_user_name: 'Ada Lovelace' }]);

    const result = await linkAccountToExistingUser(
      'user-1',
      {
        provider: 'google',
        provider_account_id: 'google-sub-1',
        google_user_email: 'ada@acme.test',
        google_user_name: 'Ada Lovelace',
        google_user_image_url: 'https://example.com/old.png',
        hosted_domain: null,
      },
      undefined,
      { existingUser: prefetched }
    );

    expect(findUserById).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.user).not.toBe(prefetched);
    expect(result.user.google_user_name).toBe('Ada Lovelace');
    expect(prefetched.google_user_name).toBe('ada');
  });

  test('falls back to findUserById when prefetched user id does not match and keeps USER-NOT-FOUND', async () => {
    setMockExistingUser(undefined);
    const result = await linkAccountToExistingUser(
      'user-1',
      {
        provider: 'google',
        provider_account_id: 'google-sub-1',
        google_user_email: 'ada@acme.test',
        google_user_name: 'Ada Lovelace',
        google_user_image_url: 'https://example.com/old.png',
        hosted_domain: null,
      },
      undefined,
      { existingUser: makeUser({ id: 'other-user' }) }
    );

    expect(findUserById).toHaveBeenCalledWith('user-1');
    expect(result).toEqual({ success: false, error: 'USER-NOT-FOUND' });
  });

  test('does not overwrite in-memory google_user_name when non-searchable repair loses optimistic concurrency guard', async () => {
    const mockExistingUser = setMockExistingUser(
      makeUser({
        google_user_name: '\u3164\u2800',
        display_name_edited_at: '2026-12-17T19:00:00.000Z',
      })
    );
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);
    returningQueue.push([]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/old.png',
      hosted_domain: null,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(1);
    const [nameUpdate] = capturedUpdates;
    expect(nameUpdate.table).toBe(kilocode_users);
    expect(nameUpdate.values).toEqual({ google_user_name: 'Ada Lovelace' });
    expect(compileSql(nameUpdate.where)).toEqual({
      sql: `(${STILL_ADMITTED_SQL} and "kilocode_users"."display_name_edited_at" = $2 and "kilocode_users"."google_user_name" = $3)`,
      params: ['user-1', '2026-12-17T19:00:00.000Z', '\u3164\u2800'],
    });
    expect(result.user.google_user_name).toBe('\u3164\u2800');
  });
});
