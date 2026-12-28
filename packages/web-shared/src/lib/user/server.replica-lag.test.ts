import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import type { User } from '@kilocode/db/schema';

const mockHeaders = jest.fn<Promise<Headers>, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

// Keep the primary real. Only account reads on the distinct replica can return a stale row.
let mockReplicaUser: User | null = null;
let mockReplicaReads = 0;

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  const realUsersQuery = actual.db.query.kilocode_users;
  const replicaUsersQuery = new Proxy(realUsersQuery, {
    get(target, property) {
      if (property === 'findFirst') {
        return (args: Parameters<typeof realUsersQuery.findFirst>[0]) => {
          mockReplicaReads++;
          return Promise.resolve(mockReplicaUser ?? realUsersQuery.findFirst(args));
        };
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
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedWebSessionCookie } from '@kilocode/web-shared/tests/helpers/scoped-web-session.helper';
import { getUserFromAuth } from './server';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import { KILO_TOKEN_MAX_LIFETIME_SECONDS } from '@kilocode/worker-utils/kilo-token';
import { isCloudAgentAuthorityHttpPathAllowed } from '@kilocode/worker-utils/cloud-agent-authority';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import type * as BlacklistModule from '@kilocode/web-shared/lib/blacklist-domains-config';

jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => {
  const actual = jest.requireActual<typeof BlacklistModule>(
    '@kilocode/web-shared/lib/blacklist-domains-config'
  );
  return { ...actual, isEmailBlacklisted: jest.fn(actual.isEmailBlacklisted) };
});

const uploadPath = '/api/upload-cli-session-blob-v2';

describe('primary admission with a lagging replica', () => {
  const insertedUserIds: string[] = [];

  async function insertSessionUser(pepper: string): Promise<User> {
    const user = await insertTestUser({ web_session_pepper: pepper });
    insertedUserIds.push(user.id);
    return user;
  }

  function presentBearer(user: User) {
    const token = signTestApiToken(user, undefined, {
      expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS,
    });
    mockHeaders.mockResolvedValue(new Headers({ authorization: `Bearer ${token}` }));
  }

  beforeEach(() => {
    mockHeaders.mockReset();
    mockReplicaReads = 0;
    mockReplicaUser = null;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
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

  test.each([
    { requestPathname: '/api/user', name: 'Current', replicaReads: 0 },
    { requestPathname: uploadPath, name: 'Current', replicaReads: 0 },
    { requestPathname: '/api/other', name: 'Stale', replicaReads: 1 },
  ])(
    '$requestPathname returns the $name profile with primary roles',
    async ({ requestPathname, name, replicaReads }) => {
      const user = await insertTestUser({
        google_user_name: 'Current',
        api_token_pepper: 'current',
      });
      insertedUserIds.push(user.id);
      mockReplicaUser = { ...user, google_user_name: 'Stale', is_admin: true };
      presentBearer(user);
      const primary = jest.spyOn(db.query.kilocode_users, 'findFirst');

      const result = await getUserFromAuth({ adminOnly: false, requestPathname });

      expect(result.authFailedResponse).toBeNull();
      expect(primary).toHaveBeenCalledTimes(1);
      expect({ name: result.user?.google_user_name, replicaReads: mockReplicaReads }).toEqual({
        name,
        replicaReads,
      });
      expect(result.user?.is_admin).toBe(false);
    }
  );

  test.each([
    { primary: 'clean@example.com', replica: 'old@blocked.test', blocked: false },
    { primary: 'new@blocked.test', replica: 'clean@example.com', blocked: true },
  ])(
    'upload checks the primary email $primary instead of $replica',
    async ({ primary, replica, blocked }) => {
      const user = await insertTestUser({
        google_user_email: primary,
        api_token_pepper: 'current',
      });
      insertedUserIds.push(user.id);
      mockReplicaUser = { ...user, google_user_email: replica };
      presentBearer(user);
      const blacklist = jest.mocked(isEmailBlacklisted);
      blacklist.mockImplementationOnce(async email => email.endsWith('@blocked.test'));

      const result = await getUserFromAuth({ adminOnly: false, requestPathname: uploadPath });

      expect(blacklist.mock.lastCall?.[0]).toBe(primary);
      expect(blacklist.mock.lastCall?.[1] === db).toBe(true);
      if (blocked) {
        expect(result.authFailedResponse?.status).toBe(403);
        expect(result.refusalReason).toBe('email_domain_blocked');
      } else {
        expect(result.authFailedResponse).toBeNull();
        expect(result.user?.google_user_email).toBe(primary);
      }
    }
  );

  test('live Cloud Agent authority permits profile access but not blob uploads', () => {
    const authority = {
      version: 1 as const,
      ownerId: 'owner',
      parentSessionId: 'parent',
      organizationId: null,
      authorizationId: crypto.randomUUID(),
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    };
    expect(isCloudAgentAuthorityHttpPathAllowed(authority, '/api/user')).toBe(true);
    expect(isCloudAgentAuthorityHttpPathAllowed(authority, uploadPath)).toBe(false);
  });

  test.each(['/api/user', uploadPath, '/api/other'])(
    '%s refuses a bearer rotated on the primary',
    async requestPathname => {
      const user = await insertTestUser({ api_token_pepper: 'primary-token-pepper' });
      insertedUserIds.push(user.id);
      mockReplicaUser = { ...user, api_token_pepper: 'stale-replica-pepper' };
      presentBearer(mockReplicaUser);
      const primary = jest.spyOn(db.query.kilocode_users, 'findFirst');

      const result = await getUserFromAuth({ adminOnly: false, requestPathname });

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(401);
      expect(result.credentialsRejected).toBe(true);
      expect(primary).toHaveBeenCalledTimes(1);
      expect(mockReplicaReads).toBe(requestPathname === '/api/other' ? 1 : 0);
    }
  );

  test.each(['/api/user', uploadPath, '/api/other'])(
    '%s refuses a bearer blocked on the primary',
    async requestPathname => {
      const user = await insertTestUser({
        api_token_pepper: 'blocked-token-pepper',
        blocked_reason: 'blocked on the primary',
      });
      insertedUserIds.push(user.id);
      mockReplicaUser = { ...user, blocked_at: null, blocked_reason: null };
      presentBearer(user);

      const result = await getUserFromAuth({ adminOnly: false, requestPathname });

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(403);
      expect(result.refusalReason).toBe('account_blocked');
    }
  );

  test.each([
    { replicaOnly: true, error: 'Invalid API token' },
    { replicaOnly: false, error: 'User not found' },
  ])(
    '/api/user returns 401: $error for a missing primary account',
    async ({ replicaOnly, error }) => {
      const user = defineTestUser({ api_token_pepper: 'deleted' });
      mockReplicaUser = replicaOnly ? user : null;
      presentBearer(user);

      const result = await getUserFromAuth({ adminOnly: false, requestPathname: '/api/user' });

      expect(result.user).toBeNull();
      expect(result.authFailedResponse?.status).toBe(401);
      expect(result.credentialsRejected).toBe(replicaOnly);
      await expect(result.authFailedResponse?.json()).resolves.toMatchObject({ error });
    }
  );

  test('/api/user propagates a primary read failure without using the replica', async () => {
    mockReplicaUser = defineTestUser({ api_token_pepper: 'current' });
    presentBearer(mockReplicaUser);
    const failure = new Error('primary unavailable');
    jest.spyOn(db.query.kilocode_users, 'findFirst').mockImplementationOnce(() => {
      throw failure;
    });

    await expect(getUserFromAuth({ adminOnly: false, requestPathname: '/api/user' })).rejects.toBe(
      failure
    );
    expect(mockReplicaReads).toBe(0);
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
