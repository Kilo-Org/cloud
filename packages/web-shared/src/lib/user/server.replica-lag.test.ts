import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import type { User } from '@kilocode/db/schema';

const mockHeaders = jest.fn<Promise<Headers>, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

// The browser-session branch reads the user row through `readDb` and the session
// verdict from the primary. `db` stays real, so the primary read and the fixtures
// are the test database. `readDb` delegates to the real client except for the
// user row, which returns `mockReplicaUser` while a test sets it, and that row is
// the only thing the replica contributes.
let mockReplicaUser: User | null = null;

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  const realUsersQuery = actual.db.query.kilocode_users;
  const replicaUsersQuery = new Proxy(realUsersQuery, {
    get(target, property) {
      if (property === 'findFirst') {
        return (args: Parameters<typeof realUsersQuery.findFirst>[0]) =>
          Promise.resolve(mockReplicaUser ?? realUsersQuery.findFirst(args));
      }
      return Reflect.get(target, property, target);
    },
  });
  const replicaQuery = new Proxy(actual.db.query, {
    get(target, property) {
      if (property === 'kilocode_users') return replicaUsersQuery;
      return Reflect.get(target, property, target);
    },
  });
  const readDb = new Proxy(actual.db, {
    get(target, property) {
      if (property === 'query') return replicaQuery;
      return Reflect.get(target, property, target);
    },
  });
  return { ...actual, readDb };
});

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { inArray } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedWebSessionCookie } from '@kilocode/web-shared/tests/helpers/scoped-web-session.helper';
import { getUserFromAuth } from './server';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import { KILO_TOKEN_MAX_LIFETIME_SECONDS } from '@kilocode/worker-utils/kilo-token';

describe('web session revocation read from the primary', () => {
  const insertedUserIds: string[] = [];

  async function insertSessionUser(pepper: string): Promise<User> {
    const user = await insertTestUser({ web_session_pepper: pepper });
    insertedUserIds.push(user.id);
    return user;
  }

  beforeEach(() => {
    mockHeaders.mockReset();
    mockReplicaUser = null;
  });

  afterEach(async () => {
    mockReplicaUser = null;
    if (insertedUserIds.length > 0) {
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, insertedUserIds));
      insertedUserIds.length = 0;
    }
  });

  test('admits a session the primary still carries', async () => {
    const user = await insertSessionUser('primary-pepper');
    mockReplicaUser = { ...user, web_session_pepper: 'primary-pepper' };
    mockHeaders.mockResolvedValue(new Headers({ cookie: await scopedWebSessionCookie(user) }));

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.authFailedResponse).toBeNull();
    expect(result.user?.id).toBe(user.id);
  });

  test('refuses a session the primary revoked but a lagging replica still carries', async () => {
    const user = await insertSessionUser('primary-pepper');
    mockReplicaUser = { ...user, web_session_pepper: 'replica-pepper' };
    const cookie = await scopedWebSessionCookie({ ...user, web_session_pepper: 'replica-pepper' });
    mockHeaders.mockResolvedValue(new Headers({ cookie }));

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('refuses a legacy bearer whose pepper the primary rotated but the replica still carries', async () => {
    const user = await insertTestUser({ api_token_pepper: 'primary-token-pepper' });
    insertedUserIds.push(user.id);
    const replicaUser = { ...user, api_token_pepper: 'stale-replica-pepper' };
    mockReplicaUser = replicaUser;
    const token = signTestApiToken(replicaUser, undefined, {
      expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS,
    });
    mockHeaders.mockResolvedValue(new Headers({ authorization: `Bearer ${token}` }));

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(401);
  });

  test('refuses a legacy bearer the primary blocked but the replica still admits', async () => {
    const user = await insertTestUser({
      api_token_pepper: 'blocked-token-pepper',
      blocked_reason: 'blocked on the primary',
    });
    insertedUserIds.push(user.id);
    mockReplicaUser = { ...user, blocked_at: null, blocked_reason: null };
    const token = signTestApiToken(user, undefined, {
      expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS,
    });
    mockHeaders.mockResolvedValue(new Headers({ authorization: `Bearer ${token}` }));

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.user).toBeNull();
    expect(result.authFailedResponse?.status).toBe(403);
  });

  test('admits a session minted after a revocation while the replica still holds the earlier pepper', async () => {
    const user = await insertSessionUser('primary-pepper');
    mockReplicaUser = { ...user, web_session_pepper: 'replica-pepper' };
    mockHeaders.mockResolvedValue(new Headers({ cookie: await scopedWebSessionCookie(user) }));

    const result = await getUserFromAuth({ adminOnly: false });

    expect(result.authFailedResponse).toBeNull();
    expect(result.user?.id).toBe(user.id);
  });
});
