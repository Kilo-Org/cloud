import '@/tests/setup/mock-device-session-realtime';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  device_sessions,
  device_refresh_tokens,
  kilocode_users,
  organization_sso_domains,
  organizations,
  user_auth_provider,
  user_activity_tokens,
  user_push_tokens,
  native_attested_keys,
} from '@kilocode/db/schema';
import type { Organization } from '@workos-inc/node';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  cleanupExpiredDeviceRefreshTokens,
  createDeviceSession,
  createDeviceSessionWithAttestedKey,
  createDeviceSessionWithCredentials,
  DeviceSessionOwnerUnavailableError,
  rotateRefreshToken,
  revokeDeviceSession,
  MAX_LIVE_APP_SESSIONS,
} from './device-sessions';
import { KeyCollisionError } from './native-admission';
import type { User } from '@kilocode/db/schema';
import {
  isDeviceSessionActive,
  resetDeviceSessionCacheForTest,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import type * as TokensModule from '@/lib/auth/kilo-token-signing';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import type * as WebSharedTokensModule from '@kilocode/web-shared/lib/tokens';
import { getWorkOSOrganization } from '@/lib/user';

jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/domain-gates'),
  isBlockedTLD: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/blacklist-domains-config') as object),
  isEmailBlacklisted: jest.fn(),
}));

jest.mock('@/lib/user', () => ({
  ...(jest.requireActual('@/lib/user') as object),
  getWorkOSOrganization: jest.fn(),
}));

// Token generation is the first step of minting a pair, so failing it proves a
// mint failure rolls back the rows the transaction wrote before it.
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  ...(jest.requireActual('@/lib/auth/kilo-token-signing') as object),
  generateApiToken: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/tokens') as object),
  readNextAuthSecret: jest.fn(),
}));

const actualTokens = jest.requireActual<typeof TokensModule>('@/lib/auth/kilo-token-signing');
const actualWebSharedTokens = jest.requireActual<typeof WebSharedTokensModule>(
  '@kilocode/web-shared/lib/tokens'
);

const mockIsEmailBlacklisted = jest.mocked(isEmailBlacklisted);
const mockIsBlockedTLD = jest.mocked(isBlockedTLD);
const mockGetWorkOSOrganization = jest.mocked(getWorkOSOrganization);
const mockGenerateApiToken = jest.mocked(generateApiToken);
const mockReadNextAuthSecret = jest.mocked(readNextAuthSecret);

describe('device-sessions', () => {
  const testUserId = 'test-user-ds-' + Date.now();
  const testUserEmail = `test-ds-${Date.now()}@example.com`;

  let fakeUser: User;

  beforeEach(async () => {
    mockIsEmailBlacklisted.mockResolvedValue(false);
    mockIsBlockedTLD.mockResolvedValue(false);
    mockGetWorkOSOrganization.mockResolvedValue(null);
    mockReadNextAuthSecret.mockImplementation(actualWebSharedTokens.readNextAuthSecret);
    mockGenerateApiToken.mockImplementation(actualTokens.generateApiToken);

    await db.insert(kilocode_users).values({
      id: testUserId,
      google_user_email: testUserEmail,
      google_user_name: 'Test User',
      google_user_image_url: 'https://example.com/avatar.jpg',
      stripe_customer_id: 'cus_test',
    });
    fakeUser = {
      id: testUserId,
      google_user_email: testUserEmail,
      google_user_name: 'Test User',
      google_user_image_url: 'https://example.com/avatar.jpg',
      api_token_pepper: undefined,
    } as unknown as User;
  });

  afterEach(async () => {
    // Cascade from kilocode_users cleans device_sessions → device_refresh_tokens.
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUserId));
  });

  describe('createDeviceSession', () => {
    test('creates a session and returns its ID', async () => {
      const sessionId = await createDeviceSession({
        userId: testUserId,
        userAgent: 'test-agent',
      });

      expect(typeof sessionId).toBe('string');
      expect(sessionId.length).toBeGreaterThan(0);

      const [row] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId));

      expect(row).toBeDefined();
      expect(row!.kilo_user_id).toBe(testUserId);
      expect(row!.user_agent).toBe('test-agent');
      expect(row!.revoked_at).toBeNull();
    });

    test('retires the least recently active app session and clears its cached state', async () => {
      const sessionIds: string[] = [];
      for (let index = 0; index < MAX_LIVE_APP_SESSIONS; index += 1) {
        sessionIds.push(await createDeviceSession({ userId: testUserId }));
      }

      const oldestSessionId = sessionIds[0];
      const loadSessionActive = jest.fn(async () => {
        const [row] = await db
          .select({ revoked_at: device_sessions.revoked_at })
          .from(device_sessions)
          .where(eq(device_sessions.id, oldestSessionId));
        return row !== undefined && row.revoked_at === null;
      });
      resetDeviceSessionCacheForTest();
      expect(await isDeviceSessionActive(oldestSessionId, testUserId, loadSessionActive)).toBe(
        true
      );

      sessionIds.push(await createDeviceSession({ userId: testUserId }));

      expect(await isDeviceSessionActive(oldestSessionId, testUserId, loadSessionActive)).toBe(
        false
      );
      expect(loadSessionActive).toHaveBeenCalledTimes(2);

      const rows = await db
        .select({
          id: device_sessions.id,
          revoked_at: device_sessions.revoked_at,
          revoked_reason: device_sessions.revoked_reason,
        })
        .from(device_sessions)
        .where(eq(device_sessions.kilo_user_id, testUserId));

      const live = rows.filter(row => row.revoked_at === null);
      expect(live).toHaveLength(MAX_LIVE_APP_SESSIONS);

      const oldest = rows.find(row => row.id === oldestSessionId);
      expect(scheduleDeviceSessionRealtimeClose).toHaveBeenLastCalledWith([
        { kiloUserId: testUserId, deviceSessionId: oldestSessionId },
      ]);
      expect(oldest?.revoked_reason).toBe('session_limit');
      expect(oldest?.revoked_at).not.toBeNull();
      expect(live.map(row => row.id)).toContain(sessionIds[sessionIds.length - 1]);
    });

    test('clears legacy delivery rows when the cap retires a session', async () => {
      for (let index = 0; index < MAX_LIVE_APP_SESSIONS; index += 1) {
        await createDeviceSession({ userId: testUserId });
      }
      const legacyPush = `cap-legacy-push-${randomUUID()}`;
      const utsPush = `cap-uts-push-${randomUUID()}`;
      const legacyActivity = `cap-legacy-activity-${randomUUID()}`;
      const utsActivity = `cap-uts-activity-${randomUUID()}`;
      const grantWidget = `cap-grant-widget-${randomUUID()}`;
      const retiredWidget = `cap-retired-widget-${randomUUID()}`;
      await db.insert(user_push_tokens).values([
        { user_id: testUserId, token: legacyPush, platform: 'ios' },
        { user_id: testUserId, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
      ]);
      await db.insert(user_activity_tokens).values([
        { user_id: testUserId, token: legacyActivity, kind: 'ios_activity', platform: 'ios' },
        {
          user_id: testUserId,
          token: utsActivity,
          kind: 'ios_session_activity',
          platform: 'ios',
          uts_sid: 'uts-session',
        },
        {
          user_id: testUserId,
          token: grantWidget,
          kind: 'ios_widget',
          platform: 'ios',
          grant_id: 'grant',
        },
        {
          user_id: testUserId,
          token: retiredWidget,
          kind: 'ios_widget',
          platform: 'ios',
          retired_at: new Date().toISOString(),
          operation_sequence: 2,
        },
      ]);

      await createDeviceSession({ userId: testUserId });

      const pushes = await db
        .select({ token: user_push_tokens.token })
        .from(user_push_tokens)
        .where(eq(user_push_tokens.user_id, testUserId));
      expect(pushes.map(row => row.token)).toEqual([utsPush]);
      const activities = await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, testUserId));
      expect(activities.map(row => row.token).sort()).toEqual(
        [utsActivity, grantWidget, retiredWidget].sort()
      );
    });

    test('does not count or retire device-auth sessions', async () => {
      for (let index = 0; index < MAX_LIVE_APP_SESSIONS; index += 1) {
        await createDeviceSession({ userId: testUserId });
      }
      const deviceAuthSessionId = await createDeviceSession({
        userId: testUserId,
        deviceAuthRequestId: '11111111-1111-4111-8111-111111111111',
      });

      const [row] = await db
        .select({ revoked_at: device_sessions.revoked_at })
        .from(device_sessions)
        .where(eq(device_sessions.id, deviceAuthSessionId));

      expect(row!.revoked_at).toBeNull();

      // A device-auth session also never evicts an app session.
      const live = await db
        .select({ id: device_sessions.id })
        .from(device_sessions)
        .where(
          and(eq(device_sessions.kilo_user_id, testUserId), isNull(device_sessions.revoked_at))
        );
      expect(live).toHaveLength(MAX_LIVE_APP_SESSIONS + 1);
    });

    test('a device-auth sign-in leaves an over-cap app-session set untouched', async () => {
      // Rows outlive the cap rule, for example sessions created before it
      // existed, so a device-auth sign-in must not enforce it either.
      const seeded = await db
        .insert(device_sessions)
        .values(
          Array.from({ length: MAX_LIVE_APP_SESSIONS + 1 }, () => ({
            kilo_user_id: testUserId,
            user_agent: 'seeded-agent',
          }))
        )
        .returning({ id: device_sessions.id });

      const deviceAuthSessionId = await createDeviceSession({
        userId: testUserId,
        deviceAuthRequestId: '33333333-3333-4333-8333-333333333333',
      });

      const rows = await db
        .select({ id: device_sessions.id, revoked_at: device_sessions.revoked_at })
        .from(device_sessions)
        .where(eq(device_sessions.kilo_user_id, testUserId));

      const live = rows.filter(row => row.revoked_at === null);
      expect(live).toHaveLength(MAX_LIVE_APP_SESSIONS + 2);
      expect(live.map(row => row.id)).toEqual(
        expect.arrayContaining([...seeded.map(row => row.id), deviceAuthSessionId])
      );
    });

    test('a lost claim rolls back the session and the cap eviction it caused', async () => {
      // Fill the account to the cap so the next insert displaces the oldest
      // session. A claim that loses must undo both writes, or a duplicate
      // sign-in at the cap signs another device out for nothing.
      const seeded: string[] = [];
      for (let index = 0; index < MAX_LIVE_APP_SESSIONS; index += 1) {
        seeded.push(await createDeviceSession({ userId: testUserId }));
      }
      const oldestSessionId = seeded[0]!;

      const lost = await createDeviceSession({
        userId: testUserId,
        claim: async () => false,
      });

      expect(lost).toBeNull();

      const rows = await db
        .select({
          id: device_sessions.id,
          revoked_at: device_sessions.revoked_at,
          revoked_reason: device_sessions.revoked_reason,
        })
        .from(device_sessions)
        .where(eq(device_sessions.kilo_user_id, testUserId));

      // No surplus row survived the rollback.
      expect(rows).toHaveLength(MAX_LIVE_APP_SESSIONS);
      // The session the insert had displaced is still live.
      const oldest = rows.find(row => row.id === oldestSessionId);
      expect(oldest?.revoked_at).toBeNull();
      expect(oldest?.revoked_reason).toBeNull();
      expect(rows.filter(row => row.revoked_at === null)).toHaveLength(MAX_LIVE_APP_SESSIONS);
    });

    test('a lost claim on the credential path rolls back the session and its tokens', async () => {
      const seeded: string[] = [];
      for (let index = 0; index < MAX_LIVE_APP_SESSIONS; index += 1) {
        seeded.push(await createDeviceSession({ userId: testUserId }));
      }
      const oldestSessionId = seeded[0]!;

      const lost = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
        claim: async () => false,
      });

      expect(lost).toBeNull();

      const rows = await db
        .select({ id: device_sessions.id, revoked_at: device_sessions.revoked_at })
        .from(device_sessions)
        .where(eq(device_sessions.kilo_user_id, testUserId));

      expect(rows).toHaveLength(MAX_LIVE_APP_SESSIONS);
      expect(rows.find(row => row.id === oldestSessionId)?.revoked_at).toBeNull();

      // The attempt minted no refresh token for any session of this account.
      const tokens = await db
        .select({ token_hash: device_refresh_tokens.token_hash })
        .from(device_refresh_tokens)
        .where(
          inArray(
            device_refresh_tokens.device_session_id,
            rows.map(row => row.id)
          )
        );
      expect(tokens).toHaveLength(0);
    });

    test('a claim that settles runs inside the transaction and the session commits', async () => {
      // The claim must receive the session's transaction: if it were handed the
      // pool, its write would commit even when the session rolled back. Prove it
      // by reading the just-inserted session through the executor the claim got.
      let sawOwnRow = false;
      const sessionId = await createDeviceSession({
        userId: testUserId,
        claim: async (tx: DrizzleTransaction) => {
          const [row] = await tx
            .select({ id: device_sessions.id })
            .from(device_sessions)
            .where(eq(device_sessions.kilo_user_id, testUserId));
          sawOwnRow = row !== undefined;
          return true;
        },
      });

      expect(sawOwnRow).toBe(true);
      expect(sessionId).not.toBeNull();
      const [row] = await db
        .select({ revoked_at: device_sessions.revoked_at })
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId!));
      expect(row?.revoked_at).toBeNull();
    });

    test('a claim write through the transaction is rolled back with a lost claim', async () => {
      // A claim that writes through its executor must leave nothing behind when
      // it loses. The write must be an INSERT: an update matches no row through
      // the pool either, because the session this transaction inserted is not
      // committed yet, so an update could not tell the two executors apart. An
      // insert through the pool commits and survives the rollback; an insert
      // through the transaction rolls back with the session.
      const marker = `claim-marker-${Date.now()}`;
      const lost = await createDeviceSession({
        userId: testUserId,
        claim: async (tx: DrizzleTransaction) => {
          await tx.insert(device_sessions).values({ kilo_user_id: testUserId, user_agent: marker });
          return false;
        },
      });

      expect(lost).toBeNull();
      const rows = await db
        .select({ user_agent: device_sessions.user_agent })
        .from(device_sessions)
        .where(eq(device_sessions.user_agent, marker));
      expect(rows).toHaveLength(0);
    });

    test('a claim that throws rejects instead of reporting a lost claim', async () => {
      await expect(
        createDeviceSession({
          userId: testUserId,
          claim: async () => {
            throw new Error('claim store down');
          },
        })
      ).rejects.toThrow('claim store down');

      const rows = await db
        .select({ id: device_sessions.id })
        .from(device_sessions)
        .where(eq(device_sessions.kilo_user_id, testUserId));
      expect(rows).toHaveLength(0);
    });

    test('a non-claim caller gets an owner-unavailable throw, never null, for a missing owner', async () => {
      const missingUserId = `test-user-ds-missing-${Date.now()}`;
      await expect(
        createDeviceSessionWithCredentials({
          userId: missingUserId,
          user: { ...fakeUser, id: missingUserId },
        })
      ).rejects.toThrow(DeviceSessionOwnerUnavailableError);
      await expect(createDeviceSession({ userId: missingUserId })).rejects.toThrow(
        DeviceSessionOwnerUnavailableError
      );
    });

    test('a claim caller resolves null for an unavailable owner', async () => {
      const missingUserId = `test-user-ds-missing-claim-${Date.now()}`;
      await expect(
        createDeviceSessionWithCredentials({
          userId: missingUserId,
          user: { ...fakeUser, id: missingUserId },
          claim: async () => true,
        })
      ).resolves.toBeNull();
    });

    test('a non-claim caller gets an owner-unavailable throw for a blocked owner', async () => {
      await db
        .update(kilocode_users)
        .set({ blocked_at: new Date().toISOString(), blocked_reason: 'manual block' })
        .where(eq(kilocode_users.id, testUserId));
      await expect(
        createDeviceSessionWithCredentials({ userId: testUserId, user: fakeUser })
      ).rejects.toThrow(DeviceSessionOwnerUnavailableError);
    });
  });

  describe('createDeviceSessionWithCredentials', () => {
    test.each(['web_session_pepper', 'api_token_pepper'] as const)(
      'refuses issuance after a legacy null %s rotates',
      async pepper => {
        const [legacyUser] = await db
          .update(kilocode_users)
          .set({ web_session_pepper: null, api_token_pepper: null })
          .where(eq(kilocode_users.id, testUserId))
          .returning();
        await db
          .update(kilocode_users)
          .set(
            pepper === 'web_session_pepper'
              ? { web_session_pepper: randomUUID() }
              : { api_token_pepper: randomUUID() }
          )
          .where(eq(kilocode_users.id, testUserId));

        await expect(
          createDeviceSessionWithCredentials({ userId: testUserId, user: legacyUser })
        ).rejects.toThrow(DeviceSessionOwnerUnavailableError);

        const sessions = await db
          .select({ id: device_sessions.id })
          .from(device_sessions)
          .where(eq(device_sessions.kilo_user_id, testUserId));
        expect(sessions).toEqual([]);
      }
    );

    test('creates a session with a one-hour access token and a refresh token', async () => {
      const result = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      expect(result.token).toBeDefined();
      expect(result.refreshToken).toBeDefined();
      expect(result.expiresIn).toBe(60 * 60); // one hour

      // Verify refresh token was stored
      const tokens = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, result.sessionId));

      expect(tokens.length).toBe(1);
      expect(new Date(tokens[0]!.expires_at).getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe('rotateRefreshToken', () => {
    test('happy path: rotates and returns a new pair', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const result = await rotateRefreshToken(refreshToken);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.token).toBeDefined();
        expect(result.refreshToken).toBeDefined();
        expect(result.refreshToken).not.toBe(refreshToken);
        expect(result.expiresIn).toBe(60 * 60);

        // Old refresh token is consumed
        const tokens = await db
          .select()
          .from(device_refresh_tokens)
          .where(eq(device_refresh_tokens.device_session_id, sessionId));

        const oldToken = tokens.find(t => t.consumed_at !== null);
        expect(oldToken).toBeDefined();

        // New refresh token exists
        expect(tokens.length).toBe(2);
      }
    });

    test('unknown refresh token returns INVALID_REFRESH_TOKEN without revocation', async () => {
      const { sessionId } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const result = await rotateRefreshToken('bogus-token-12345');

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('INVALID_REFRESH_TOKEN');
      }

      // Session must NOT be revoked
      const [session] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId));
      expect(session!.revoked_at).toBeNull();
    });

    async function readSession(sessionId: string) {
      const [session] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId));
      return session!;
    }

    // Wait until `count` rotations are blocked on the session row lock. The
    // wait is a Postgres lock, not a timer, so fake timers cannot drive it:
    // poll pg_stat_activity until the waiters are visible.
    async function waitForSessionLockWaiters(count: number) {
      for (let attempt = 0; attempt < 200; attempt++) {
        const {
          rows: [{ blocked }],
        } = await db.execute<{ blocked: number }>(sql`
          SELECT count(*)::int AS blocked
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> pg_backend_pid()
            AND state = 'active'
            AND wait_event_type = 'Lock'
            AND query ILIKE '%device_sessions%'
        `);
        if (blocked >= count) {
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(`expected ${count} rotations to wait on the session row lock`);
    }

    // Hold the session row lock in a separate transaction. `inLock` runs
    // under the lock after `release` is called, then the transaction commits.
    async function holdSessionLock(
      sessionId: string,
      inLock: (tx: DrizzleTransaction) => Promise<void> = async () => {}
    ) {
      const gate = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const done = db.transaction(async tx => {
        await tx
          .select()
          .from(device_sessions)
          .where(eq(device_sessions.id, sessionId))
          .for('update');
        held.resolve();
        await gate.promise;
        await inLock(tx);
      });
      await held.promise;
      return { release: () => gate.resolve(), done };
    }

    test('replay after the session chain advanced revokes the session', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      // The client rotates twice, so the chain has moved past the first token.
      const first = await rotateRefreshToken(refreshToken);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const second = await rotateRefreshToken(first.refreshToken);
      expect(second.ok).toBe(true);

      // A use of the first token now is a replay: refuse and revoke.
      const replay = await rotateRefreshToken(refreshToken);
      expect(replay).toEqual({ ok: false, error: 'INVALID_REFRESH_TOKEN' });

      const session = await readSession(sessionId);
      expect(session.revoked_at).not.toBeNull();
      expect(session.revoked_reason).toBe('refresh_reuse_detected');
    });

    test('a lost rotation response is retried with the consumed token without revocation', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      // The server commits the rotation, but the client never stores the
      // response (suspended mid-request, dropped connection, keychain write
      // failure) and retries with the token it still holds.
      const lost = await rotateRefreshToken(refreshToken);
      expect(lost.ok).toBe(true);
      if (!lost.ok) return;

      const retry = await rotateRefreshToken(refreshToken);
      expect(retry.ok).toBe(true);
      if (!retry.ok) return;
      expect(retry.refreshToken).not.toBe(lost.refreshToken);
      expect((await readSession(sessionId)).revoked_at).toBeNull();

      // The session keeps one live refresh token: the one the client stored.
      const live = await db
        .select()
        .from(device_refresh_tokens)
        .where(
          and(
            eq(device_refresh_tokens.device_session_id, sessionId),
            isNull(device_refresh_tokens.consumed_at)
          )
        );
      expect(live).toHaveLength(1);

      // The retried pair keeps rotating.
      const next = await rotateRefreshToken(retry.refreshToken);
      expect(next.ok).toBe(true);
      expect((await readSession(sessionId)).revoked_at).toBeNull();
    });

    test('a slow secret prefetch crossing the grace cutoff still recovers a lost rotation', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const lost = await rotateRefreshToken(refreshToken);
      expect(lost.ok).toBe(true);

      // Position consumed_at 500 ms before the ten-minute grace cutoff.
      const baseNow = Date.now();
      const consumedAt = new Date(baseNow - 10 * 60 * 1000 + 500).toISOString();
      await db
        .update(device_refresh_tokens)
        .set({ consumed_at: consumedAt })
        .where(
          eq(
            device_refresh_tokens.token_hash,
            createHash('sha256').update(refreshToken).digest('hex')
          )
        );

      let simulatedNow = baseNow;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => simulatedNow);
      mockReadNextAuthSecret.mockImplementationOnce(async () => {
        const secret = await actualWebSharedTokens.readNextAuthSecret();
        // Advance the clock 2 s past the grace cutoff while the secret prefetch runs.
        simulatedNow = baseNow + 2_000;
        return secret;
      });

      try {
        const retry = await rotateRefreshToken(refreshToken);
        expect(retry.ok).toBe(true);
        expect((await readSession(sessionId)).revoked_at).toBeNull();
      } finally {
        nowSpy.mockRestore();
      }
    });

    test('a use of the retired pair from a lost rotation revokes the session', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const lost = await rotateRefreshToken(refreshToken);
      expect(lost.ok).toBe(true);
      if (!lost.ok) return;
      const retry = await rotateRefreshToken(refreshToken);
      expect(retry.ok).toBe(true);

      // Two holders of the session diverged: refuse and revoke.
      const replay = await rotateRefreshToken(lost.refreshToken);
      expect(replay).toEqual({ ok: false, error: 'INVALID_REFRESH_TOKEN' });
      expect((await readSession(sessionId)).revoked_reason).toBe('refresh_reuse_detected');
    });

    test('a second presentation of a recovered token revokes the session without a new row', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const lost = await rotateRefreshToken(refreshToken);
      expect(lost.ok).toBe(true);
      if (!lost.ok) return;

      // First presentation after the response was lost: recovers.
      const retry = await rotateRefreshToken(refreshToken);
      expect(retry.ok).toBe(true);
      if (!retry.ok) return;

      const rowsAfterRecovery = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, sessionId));

      // A later presentation of the same token is a replay: refuse, revoke,
      // and issue no replacement row.
      const again = await rotateRefreshToken(refreshToken);
      expect(again).toEqual({ ok: false, error: 'INVALID_REFRESH_TOKEN' });
      expect((await readSession(sessionId)).revoked_reason).toBe('refresh_reuse_detected');

      const rowsAfterReplay = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, sessionId));
      expect(rowsAfterReplay).toHaveLength(rowsAfterRecovery.length);
    });

    test('the consume time of a recovered token does not move', async () => {
      const { refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const lost = await rotateRefreshToken(refreshToken);
      expect(lost.ok).toBe(true);
      if (!lost.ok) return;

      // Pin the consume stamp to an exact value inside the grace window. A
      // recovery that restamps the row would replace this value with the
      // request's read time and the two reads would differ.
      const pinnedConsumeAt = new Date(Date.now() - 60_000).toISOString();
      await db
        .update(device_refresh_tokens)
        .set({ consumed_at: pinnedConsumeAt })
        .where(
          eq(
            device_refresh_tokens.token_hash,
            createHash('sha256').update(refreshToken).digest('hex')
          )
        );

      const retry = await rotateRefreshToken(refreshToken);
      expect(retry.ok).toBe(true);

      const afterRecovery = await db
        .select({ consumed_at: device_refresh_tokens.consumed_at })
        .from(device_refresh_tokens)
        .where(
          eq(
            device_refresh_tokens.token_hash,
            createHash('sha256').update(refreshToken).digest('hex')
          )
        );
      expect(new Date(afterRecovery[0]!.consumed_at!).getTime()).toBe(
        new Date(pinnedConsumeAt).getTime()
      );
    });

    test('a stale request that read the token before the winning consume retires nothing', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });
      const deliveredToken = `delivered-${Date.now()}`;

      // The client times out and retries. The retry wins the session lock,
      // consumes the token, and delivers a new pair. The aborted request read
      // the token first but reaches the lock after the retry commits.
      const lock = await holdSessionLock(sessionId, async tx => {
        await tx
          .update(device_refresh_tokens)
          .set({ consumed_at: sql`clock_timestamp()` })
          .where(
            eq(
              device_refresh_tokens.token_hash,
              createHash('sha256').update(refreshToken).digest('hex')
            )
          );
        await tx.insert(device_refresh_tokens).values({
          token_hash: createHash('sha256').update(deliveredToken).digest('hex'),
          device_session_id: sessionId,
          expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        });
      });
      const staleRequest = rotateRefreshToken(refreshToken);
      try {
        await waitForSessionLockWaiters(1);
      } finally {
        lock.release();
        await lock.done;
      }

      expect(await staleRequest).toEqual({ ok: false, error: 'INVALID_REFRESH_TOKEN' });
      expect((await readSession(sessionId)).revoked_at).toBeNull();

      // The delivered pair stays live and keeps rotating.
      const next = await rotateRefreshToken(deliveredToken);
      expect(next.ok).toBe(true);
      expect((await readSession(sessionId)).revoked_at).toBeNull();
    });

    test('a retry that gets the session lock after the lost rotation still recovers', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      // The first request waits on the lock, the client times out and
      // retries, and the retry waits behind it. The first request consumes
      // the token, but its response is lost.
      const lock = await holdSessionLock(sessionId);
      const first = rotateRefreshToken(refreshToken);
      let retryRequest = first;
      try {
        await waitForSessionLockWaiters(1);
        retryRequest = rotateRefreshToken(refreshToken);
        await waitForSessionLockWaiters(2);
      } finally {
        lock.release();
        await lock.done;
      }

      expect((await first).ok).toBe(true);
      const retry = await retryRequest;
      expect(retry.ok).toBe(true);
      expect((await readSession(sessionId)).revoked_at).toBeNull();
      if (!retry.ok) return;

      // The pair the client stored keeps rotating.
      const next = await rotateRefreshToken(retry.refreshToken);
      expect(next.ok).toBe(true);
      expect((await readSession(sessionId)).revoked_at).toBeNull();
    });

    test('a consumed token outside the lost-rotation grace revokes the session', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const lost = await rotateRefreshToken(refreshToken);
      expect(lost.ok).toBe(true);

      // Move the consume outside the ten-minute grace: under the former
      // 24-hour window this replay minted a fresh pair instead of revoking.
      await db
        .update(device_refresh_tokens)
        .set({ consumed_at: new Date(Date.now() - 11 * 60 * 1000).toISOString() })
        .where(
          and(
            eq(device_refresh_tokens.device_session_id, sessionId),
            isNotNull(device_refresh_tokens.consumed_at)
          )
        );

      const replay = await rotateRefreshToken(refreshToken);
      expect(replay).toEqual({ ok: false, error: 'INVALID_REFRESH_TOKEN' });
      expect((await readSession(sessionId)).revoked_reason).toBe('refresh_reuse_detected');
    });

    test('refresh for a revoked session returns SESSION_REVOKED', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      await revokeDeviceSession(sessionId, 'test-revocation');

      const result = await rotateRefreshToken(refreshToken);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('SESSION_REVOKED');
      }
    });

    test('concurrent revocation during rotation is refused and issues no replacement pair', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      // Real concurrency: run the revoke as a separate transaction that takes
      // the session row lock and stays open. Then start the rotation: its
      // pre-transaction checks read the pre-revoke state, and its
      // in-transaction `FOR UPDATE` recheck blocks on the held row lock. We
      // commit the revoke only after the rotation is observed blocked, so the
      // recheck under the lock is what must refuse and no replacement pair can
      // be issued after the revoke wins.
      let signalLockHeld: () => void = () => {};
      const lockHeld = new Promise<void>(resolve => {
        signalLockHeld = resolve;
      });
      let releaseRevoke: () => void = () => {};
      const revokeGate = new Promise<void>(resolve => {
        releaseRevoke = resolve;
      });

      const revokeTx = db.transaction(async tx => {
        await tx
          .update(device_sessions)
          .set({
            revoked_at: new Date().toISOString(),
            revoked_reason: 'concurrent-revoke-test',
          })
          .where(eq(device_sessions.id, sessionId));
        signalLockHeld();
        await revokeGate;
      });

      try {
        // Wait until the revoke transaction holds the session row lock.
        await lockHeld;

        // Start the rotation while the revoke is still uncommitted.
        const rotatePromise = rotateRefreshToken(refreshToken);

        // Deterministic barrier: the rotation cannot pass its `FOR UPDATE`
        // recheck until the revoke commits, so wait until the rotation is
        // observed waiting on the session row lock inside its transaction.
        await waitForSessionLockWaiters(1);

        // Commit the revoke; the rotation's locked recheck then refuses.
        releaseRevoke();

        const [result] = await Promise.all([rotatePromise, revokeTx]);

        // The rotation must refuse instead of issuing a replacement pair.
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error).toBe('SESSION_REVOKED');
        }

        // No replacement pair was issued: the old token is not consumed.
        const tokens = await db
          .select()
          .from(device_refresh_tokens)
          .where(eq(device_refresh_tokens.device_session_id, sessionId));
        expect(tokens).toHaveLength(1);
        expect(tokens[0]!.consumed_at).toBeNull();

        // The session is revoked.
        const [session] = await db
          .select()
          .from(device_sessions)
          .where(eq(device_sessions.id, sessionId));
        expect(session!.revoked_at).not.toBeNull();
      } finally {
        // Always commit the revoke so the held row lock is released, even when
        // an assertion fails. This keeps the afterEach cleanup unblocked.
        releaseRevoke();
        await revokeTx.catch(() => {});
      }
    });

    test('refresh for a blocked user returns USER_BLOCKED', async () => {
      const { refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      // Block the user
      await db
        .update(kilocode_users)
        .set({ blocked_reason: 'manual block' })
        .where(eq(kilocode_users.id, testUserId));

      const result = await rotateRefreshToken(refreshToken);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('USER_BLOCKED');
      }
    });

    test('refresh returns USER_BLOCKED when the block timestamp is set', async () => {
      const { refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      await db
        .update(kilocode_users)
        .set({ blocked_reason: null, blocked_at: new Date().toISOString() })
        .where(eq(kilocode_users.id, testUserId));

      const result = await rotateRefreshToken(refreshToken);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('USER_BLOCKED');
      }
    });

    test('unblock and retry: blocked refresh does not consume token, retry succeeds after unblock', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      // Block the user
      await db
        .update(kilocode_users)
        .set({ blocked_reason: 'manual block' })
        .where(eq(kilocode_users.id, testUserId));

      // Attempt refresh while blocked — must refuse but NOT consume
      const blocked = await rotateRefreshToken(refreshToken);
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.error).toBe('USER_BLOCKED');
      }

      // Verify the token is NOT consumed
      const [tokenAfterBlock] = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, sessionId));
      expect(tokenAfterBlock!.consumed_at).toBeNull();

      // Unblock the user
      await db
        .update(kilocode_users)
        .set({ blocked_reason: null })
        .where(eq(kilocode_users.id, testUserId));

      // Retry with the same token — must succeed
      const unblocked = await rotateRefreshToken(refreshToken);
      expect(unblocked.ok).toBe(true);
      if (unblocked.ok) {
        expect(unblocked.token).toBeDefined();
        expect(unblocked.refreshToken).not.toBe(refreshToken);
      }

      // Verify session is NOT revoked (no false reuse detection)
      const [session] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId));
      expect(session!.revoked_at).toBeNull();
    });

    test('refresh for a domain that is not allowed to sign in is refused and revokes the session', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      mockIsEmailBlacklisted.mockResolvedValueOnce(true);

      const result = await rotateRefreshToken(refreshToken);
      expect(result).toEqual({ ok: false, error: 'USER_BLOCKED' });

      const [session] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId));
      expect(session!.revoked_at).not.toBeNull();
      expect(session!.revoked_reason).toBe('domain_ineligible');

      const tokens = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, sessionId));
      expect(tokens).toHaveLength(1);
      expect(tokens[0]!.consumed_at).toBeNull();
    });
    test('domain refusal revokes only the presented device session', async () => {
      const presentedCredentials = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });
      const siblingCredentials = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });
      const presentedSessionId = presentedCredentials.sessionId;
      const siblingSessionId = siblingCredentials.sessionId;

      mockIsEmailBlacklisted.mockResolvedValueOnce(true);

      const result = await rotateRefreshToken(presentedCredentials.refreshToken);

      expect(result).toEqual({ ok: false, error: 'USER_BLOCKED' });
      const [presentedSession] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, presentedSessionId));
      const [siblingSession] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, siblingSessionId));
      expect(presentedSession!.revoked_reason).toBe('domain_ineligible');
      expect(siblingSession!.revoked_at).toBeNull();

      const siblingRetry = await rotateRefreshToken(siblingCredentials.refreshToken);
      expect(siblingRetry.ok).toBe(true);
    });

    test('refresh for a domain that requires SSO without an SSO link is refused and revokes the session', async () => {
      const ssoDomain = `sso-${Date.now()}.example`;
      const ssoEmail = `member@${ssoDomain}`;
      await db
        .update(kilocode_users)
        .set({ google_user_email: ssoEmail })
        .where(eq(kilocode_users.id, testUserId));

      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: { ...fakeUser, google_user_email: ssoEmail },
      });

      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Rotation SSO Organization' })
        .returning({ id: organizations.id });
      await db.insert(organization_sso_domains).values({
        organization_id: organization!.id,
        domain: ssoDomain,
      });

      try {
        mockGetWorkOSOrganization.mockResolvedValueOnce({
          id: 'org_rotation_sso_test',
        } as unknown as Organization);

        const result = await rotateRefreshToken(refreshToken);
        expect(result).toEqual({ ok: false, error: 'USER_BLOCKED' });
        expect(mockGetWorkOSOrganization).toHaveBeenCalledWith(ssoDomain);

        const [session] = await db
          .select()
          .from(device_sessions)
          .where(eq(device_sessions.id, sessionId));
        expect(session!.revoked_at).not.toBeNull();
        expect(session!.revoked_reason).toBe('domain_ineligible');

        const tokens = await db
          .select()
          .from(device_refresh_tokens)
          .where(eq(device_refresh_tokens.device_session_id, sessionId));
        expect(tokens).toHaveLength(1);
        expect(tokens[0]!.consumed_at).toBeNull();
      } finally {
        await db.delete(organizations).where(eq(organizations.id, organization!.id));
      }
    });

    test('refresh for a domain that requires SSO refuses and revokes even when the account is linked to that SSO authority', async () => {
      const ssoDomain = `sso-${Date.now()}.example`;
      const ssoEmail = `member@${ssoDomain}`;
      await db
        .update(kilocode_users)
        .set({ google_user_email: ssoEmail })
        .where(eq(kilocode_users.id, testUserId));
      await db.insert(user_auth_provider).values({
        kilo_user_id: testUserId,
        provider: 'workos',
        provider_account_id: `workos-${testUserId}`,
        email: ssoEmail,
        avatar_url: 'https://example.com/avatar.jpg',
        hosted_domain: ssoDomain,
      });

      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: { ...fakeUser, google_user_email: ssoEmail },
      });

      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Rotation Linked SSO Organization' })
        .returning({ id: organizations.id });
      await db.insert(organization_sso_domains).values({
        organization_id: organization!.id,
        domain: ssoDomain,
      });

      try {
        mockGetWorkOSOrganization.mockResolvedValueOnce({
          id: 'org_rotation_sso_linked',
        } as unknown as Organization);

        // A WorkOS link row is not session SSO proof: renewal is refused and
        // the session revoked so the user reauthenticates through SSO.
        const result = await rotateRefreshToken(refreshToken);
        expect(result).toEqual({ ok: false, error: 'USER_BLOCKED' });

        const [session] = await db
          .select()
          .from(device_sessions)
          .where(eq(device_sessions.id, sessionId));
        expect(session!.revoked_at).not.toBeNull();
        expect(session!.revoked_reason).toBe('domain_ineligible');

        const tokens = await db
          .select()
          .from(device_refresh_tokens)
          .where(eq(device_refresh_tokens.device_session_id, sessionId));
        expect(tokens).toHaveLength(1);
        expect(tokens[0]!.consumed_at).toBeNull();
      } finally {
        await db.delete(organizations).where(eq(organizations.id, organization!.id));
        await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, testUserId));
      }
    });

    test('refresh fails without revoking when the SSO authority is misconfigured', async () => {
      const ssoDomain = `sso-${Date.now()}.example`;
      const ssoEmail = `member@${ssoDomain}`;
      await db
        .update(kilocode_users)
        .set({ google_user_email: ssoEmail })
        .where(eq(kilocode_users.id, testUserId));

      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: { ...fakeUser, google_user_email: ssoEmail },
      });

      const [parent] = await db
        .insert(organizations)
        .values({ name: 'Rotation Parent Organization' })
        .returning({ id: organizations.id });
      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Rotation Child Claim', parent_organization_id: parent!.id })
        .returning({ id: organizations.id });
      await db.insert(organization_sso_domains).values({
        organization_id: organization!.id,
        domain: ssoDomain,
      });

      try {
        await expect(rotateRefreshToken(refreshToken)).rejects.toThrow();

        const [session] = await db
          .select()
          .from(device_sessions)
          .where(eq(device_sessions.id, sessionId));
        expect(session!.revoked_at).toBeNull();

        const tokens = await db
          .select()
          .from(device_refresh_tokens)
          .where(eq(device_refresh_tokens.device_session_id, sessionId));
        expect(tokens).toHaveLength(1);
        expect(tokens[0]!.consumed_at).toBeNull();
      } finally {
        await db.delete(organizations).where(eq(organizations.id, organization!.id));
        await db.delete(organizations).where(eq(organizations.id, parent!.id));
      }
    });

    test('preserves session credentials for a retryable policy lookup error', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });
      const lookupError = new Error('Policy lookup unavailable');
      mockIsEmailBlacklisted.mockRejectedValueOnce(lookupError);

      await expect(rotateRefreshToken(refreshToken)).rejects.toBe(lookupError);

      const [session] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId));
      expect(session!.revoked_at).toBeNull();
      expect(session!.revoked_reason).toBeNull();

      const tokens = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, sessionId));
      expect(tokens).toHaveLength(1);
      expect(tokens[0]!.consumed_at).toBeNull();

      const retry = await rotateRefreshToken(refreshToken);
      expect(retry.ok).toBe(true);
      if (retry.ok) {
        expect(retry.refreshToken).not.toBe(refreshToken);
      }
    });

    test('refresh with an eligible domain rotates and keeps the session', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const result = await rotateRefreshToken(refreshToken);

      expect(result.ok).toBe(true);
      const [session] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId));
      expect(session!.revoked_at).toBeNull();
    });

    test('each rotation issues a fresh 30-day refresh token', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      const result = await rotateRefreshToken(refreshToken);
      expect(result.ok).toBe(true);
      if (result.ok) {
        // The new refresh token must have a 30-day expiry
        const tokens = await db
          .select()
          .from(device_refresh_tokens)
          .where(eq(device_refresh_tokens.device_session_id, sessionId));

        const newToken = tokens.find(t => t.consumed_at === null);
        expect(newToken).toBeDefined();
        if (newToken) {
          const expiresIn = new Date(newToken.expires_at).getTime() - Date.now();
          const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
          expect(expiresIn).toBeGreaterThan(thirtyDaysMs - 5000); // within 5s
          expect(expiresIn).toBeLessThan(thirtyDaysMs + 5000);
        }
      }
    });

    test('replacement signing failure rolls back the consume and keeps the old token usable', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      // Force replacement signing to fail. The ordinary-rotation writes land
      // in one CTE after the pair is signed in memory, so the failure throws
      // before any write and the token stays usable.
      mockGenerateApiToken.mockRejectedValueOnce(new Error('synthetic signing failure'));

      await expect(rotateRefreshToken(refreshToken)).rejects.toThrow('synthetic signing failure');

      // The old token must NOT be consumed by the failed rotation.
      const tokensAfterFailure = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, sessionId));
      expect(tokensAfterFailure).toHaveLength(1);
      expect(tokensAfterFailure[0]!.consumed_at).toBeNull();

      // The session must not be revoked by the failed rotation.
      const [sessionAfterFailure] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, sessionId));
      expect(sessionAfterFailure!.revoked_at).toBeNull();

      // The same refresh token must now rotate successfully — proves recovery.
      const retry = await rotateRefreshToken(refreshToken);
      expect(retry.ok).toBe(true);
      if (retry.ok) {
        expect(retry.refreshToken).not.toBe(refreshToken);
      }
    });
  });

  describe('revokeDeviceSession legacy delivery cleanup', () => {
    test('deletes legacy tokens on a live-to-revoked transition and not on a repeated revoke', async () => {
      const sessionId = await createDeviceSession({
        userId: testUserId,
        userAgent: 'test-agent',
      });
      const legacyPush = `ds-legacy-push-${randomUUID()}`;
      const utsPush = `ds-uts-push-${randomUUID()}`;
      const legacyActivity = `ds-legacy-activity-${randomUUID()}`;
      const utsActivity = `ds-uts-activity-${randomUUID()}`;
      const grantWidget = `ds-grant-widget-${randomUUID()}`;
      const retiredWidget = `ds-retired-widget-${randomUUID()}`;

      await db.insert(user_push_tokens).values([
        { user_id: testUserId, token: legacyPush, platform: 'ios' },
        { user_id: testUserId, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
      ]);
      await db.insert(user_activity_tokens).values([
        { user_id: testUserId, token: legacyActivity, kind: 'ios_activity', platform: 'ios' },
        {
          user_id: testUserId,
          token: utsActivity,
          kind: 'ios_session_activity',
          platform: 'ios',
          uts_sid: 'uts-session',
        },
        {
          user_id: testUserId,
          token: grantWidget,
          kind: 'ios_widget',
          platform: 'ios',
          grant_id: 'grant',
        },
        {
          user_id: testUserId,
          token: retiredWidget,
          kind: 'ios_widget',
          platform: 'ios',
          retired_at: new Date().toISOString(),
          operation_sequence: 3,
        },
      ]);

      await expect(revokeDeviceSession(sessionId, 'test-revocation')).resolves.toBe(true);

      const pushes = await db
        .select({ token: user_push_tokens.token })
        .from(user_push_tokens)
        .where(eq(user_push_tokens.user_id, testUserId));
      expect(pushes.map(row => row.token)).toEqual([utsPush]);
      const activities = await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, testUserId));
      expect(activities.map(row => row.token)).toEqual(
        expect.arrayContaining([utsActivity, grantWidget, retiredWidget])
      );
      expect(activities).toHaveLength(3);

      const lateLegacyPush = `ds-late-legacy-push-${randomUUID()}`;
      await db
        .insert(user_push_tokens)
        .values({ user_id: testUserId, token: lateLegacyPush, platform: 'ios' });
      await expect(revokeDeviceSession(sessionId, 'test-revocation')).resolves.toBe(false);
      const remaining = await db
        .select({ token: user_push_tokens.token })
        .from(user_push_tokens)
        .where(eq(user_push_tokens.token, lateLegacyPush));
      expect(remaining).toEqual([{ token: lateLegacyPush }]);
    });

    test('keeps legacy tokens when an undelivered sign-in session is revoked', async () => {
      const existingSessionId = await createDeviceSession({
        userId: testUserId,
        userAgent: 'existing-agent',
      });
      const abandonedSessionId = await createDeviceSession({
        userId: testUserId,
        userAgent: 'abandoned-agent',
      });
      const legacyPush = `ds-abandoned-push-${randomUUID()}`;
      const legacyActivity = `ds-abandoned-activity-${randomUUID()}`;
      await db
        .insert(user_push_tokens)
        .values({ user_id: testUserId, token: legacyPush, platform: 'ios' });
      await db.insert(user_activity_tokens).values({
        user_id: testUserId,
        token: legacyActivity,
        kind: 'ios_activity',
        platform: 'ios',
      });

      await expect(revokeDeviceSession(abandonedSessionId, 'sign_in_not_completed')).resolves.toBe(
        true
      );

      const pushes = await db
        .select({ token: user_push_tokens.token })
        .from(user_push_tokens)
        .where(eq(user_push_tokens.user_id, testUserId));
      expect(pushes.map(row => row.token)).toEqual([legacyPush]);
      const activities = await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, testUserId));
      expect(activities.map(row => row.token)).toEqual([legacyActivity]);

      const [existing] = await db
        .select({ revoked_at: device_sessions.revoked_at })
        .from(device_sessions)
        .where(eq(device_sessions.id, existingSessionId));
      expect(existing?.revoked_at).toBeNull();
      const [abandoned] = await db
        .select({
          revoked_at: device_sessions.revoked_at,
          revoked_reason: device_sessions.revoked_reason,
        })
        .from(device_sessions)
        .where(eq(device_sessions.id, abandonedSessionId));
      expect(abandoned).toEqual({
        revoked_at: expect.any(String),
        revoked_reason: 'sign_in_not_completed',
      });
    });
  });

  describe('cleanupExpiredDeviceRefreshTokens', () => {
    test('deletes expired refresh tokens and keeps live ones', async () => {
      const { sessionId, refreshToken } = await createDeviceSessionWithCredentials({
        userId: testUserId,
        user: fakeUser,
      });

      // An expired row alongside the live one.
      const expiredHash = createHash('sha256').update('expired-token').digest('hex');
      await db.insert(device_refresh_tokens).values({
        token_hash: expiredHash,
        device_session_id: sessionId,
        expires_at: new Date(Date.now() - 1000).toISOString(),
      });

      const deleted = await cleanupExpiredDeviceRefreshTokens();

      expect(deleted).toBeGreaterThanOrEqual(1);

      const remaining = await db
        .select({ token_hash: device_refresh_tokens.token_hash })
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, sessionId));
      expect(remaining.map(row => row.token_hash)).toEqual([
        createHash('sha256').update(refreshToken).digest('hex'),
      ]);
    });
  });

  describe('createDeviceSessionWithAttestedKey', () => {
    const keyId = `ios-key-${Date.now()}`;

    test('persists the key and refresh pair signed with the prefetched secret', async () => {
      const secret = 'attested-prefetched-secret';
      mockReadNextAuthSecret.mockClear();
      const result = await createDeviceSessionWithAttestedKey({
        userAgent: 'attested-agent',
        user: fakeUser,
        signingSecret: Promise.resolve(secret),
        verification: {
          ok: true,
          platform: 'ios',
          keyId,
          publicKey: 'c3BraS1wdWJsaWMta2V5',
        },
      });

      const [key] = await db
        .select()
        .from(native_attested_keys)
        .where(
          and(eq(native_attested_keys.key_id, keyId), eq(native_attested_keys.platform, 'ios'))
        );
      expect(key?.kilo_user_id).toBe(testUserId);
      expect(key?.public_key).toBe('c3BraS1wdWJsaWMta2V5');

      const [session] = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, result.sessionId));
      expect(session?.kilo_user_id).toBe(testUserId);
      expect(session?.user_agent).toBe('attested-agent');

      const refreshRows = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, result.sessionId));
      expect(refreshRows).toHaveLength(1);
      expect(refreshRows[0]!.token_hash).toBe(
        createHash('sha256').update(result.refreshToken).digest('hex')
      );
      expect(result.expiresIn).toBe(3600);
      expect(jwt.verify(result.token, secret)).toMatchObject({ kiloUserId: testUserId });
      expect(mockReadNextAuthSecret).not.toHaveBeenCalled();
    });

    test('refreshes local session state after an attested sign-in', async () => {
      const sessionIds: string[] = [];
      for (let index = 0; index < MAX_LIVE_APP_SESSIONS; index += 1) {
        sessionIds.push(await createDeviceSession({ userId: testUserId }));
      }

      const oldestSessionId = sessionIds[0];
      const loadSessionActive = jest.fn(async () => {
        const [row] = await db
          .select({ revoked_at: device_sessions.revoked_at })
          .from(device_sessions)
          .where(eq(device_sessions.id, oldestSessionId));
        return row !== undefined && row.revoked_at === null;
      });
      resetDeviceSessionCacheForTest();
      expect(await isDeviceSessionActive(oldestSessionId, testUserId, loadSessionActive)).toBe(
        true
      );

      await createDeviceSessionWithAttestedKey({
        user: fakeUser,
        verification: {
          ok: true,
          platform: 'ios',
          keyId: `ios-cap-key-${Date.now()}`,
          publicKey: 'c3BraS1wdWJsaWMta2V5',
        },
      });

      expect(await isDeviceSessionActive(oldestSessionId, testUserId, loadSessionActive)).toBe(
        false
      );
      expect(loadSessionActive).toHaveBeenCalledTimes(2);
    });

    test('refuses a key already bound to another account and leaves no session', async () => {
      const otherUserId = `test-user-ds-other-${Date.now()}`;
      await db.insert(kilocode_users).values({
        id: otherUserId,
        google_user_email: `test-ds-other-${Date.now()}@example.com`,
        google_user_name: 'Other User',
        google_user_image_url: 'https://example.com/avatar.jpg',
        stripe_customer_id: 'cus_test_other',
      });

      try {
        await createDeviceSessionWithAttestedKey({
          user: { ...fakeUser, id: otherUserId },
          verification: { ok: true, platform: 'ios', keyId, publicKey: 'Zmlyc3Q=' },
        });

        await expect(
          createDeviceSessionWithAttestedKey({
            user: fakeUser,
            verification: { ok: true, platform: 'ios', keyId, publicKey: 'c2Vjb25k' },
          })
        ).rejects.toThrow(KeyCollisionError);

        const [key] = await db
          .select()
          .from(native_attested_keys)
          .where(
            and(eq(native_attested_keys.key_id, keyId), eq(native_attested_keys.platform, 'ios'))
          );
        expect(key?.kilo_user_id).toBe(otherUserId);

        const sessions = await db
          .select()
          .from(device_sessions)
          .where(eq(device_sessions.kilo_user_id, testUserId));
        expect(sessions).toHaveLength(0);
      } finally {
        await db.delete(kilocode_users).where(eq(kilocode_users.id, otherUserId));
      }
    });

    test('throws owner-unavailable for a missing owner and leaves no key or session', async () => {
      const missingUserId = `test-user-ds-missing-attested-${Date.now()}`;
      const missingKeyId = `ios-missing-key-${Date.now()}`;
      await expect(
        createDeviceSessionWithAttestedKey({
          user: { ...fakeUser, id: missingUserId },
          verification: {
            ok: true,
            platform: 'ios',
            keyId: missingKeyId,
            publicKey: 'bWlzc2luZw==',
          },
        })
      ).rejects.toThrow(DeviceSessionOwnerUnavailableError);

      const [key] = await db
        .select()
        .from(native_attested_keys)
        .where(eq(native_attested_keys.key_id, missingKeyId));
      expect(key).toBeUndefined();
      const sessions = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.kilo_user_id, missingUserId));
      expect(sessions).toHaveLength(0);
    });
  });

  describe('createDeviceSessionWithCredentials', () => {
    test('creates the session and its credential pair together using the prefetched secret', async () => {
      const secret = 'plain-prefetched-secret';
      mockReadNextAuthSecret.mockClear();
      const result = await createDeviceSessionWithCredentials({
        userId: testUserId,
        userAgent: 'plain-agent',
        user: fakeUser,
        signingSecret: Promise.resolve(secret),
      });

      const sessions = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.id, result.sessionId));
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.kilo_user_id).toBe(testUserId);
      expect(sessions[0]!.user_agent).toBe('plain-agent');
      expect(sessions[0]!.revoked_at).toBeNull();

      const refreshRows = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, result.sessionId));
      expect(refreshRows).toHaveLength(1);
      expect(refreshRows[0]!.token_hash).toBe(
        createHash('sha256').update(result.refreshToken).digest('hex')
      );

      expect(jwt.verify(result.token, secret)).toMatchObject({ kiloUserId: testUserId });
      expect(result.expiresIn).toBe(3600);
      expect(mockReadNextAuthSecret).not.toHaveBeenCalled();
    });

    test('a lost claim precedes a prefetched signing fault and does not commit a session', async () => {
      const error = new Error('prefetched signer unavailable');
      const claim = jest.fn(async () => false);
      mockReadNextAuthSecret.mockClear();
      await expect(
        createDeviceSessionWithCredentials({
          userId: testUserId,
          user: fakeUser,
          claim,
          signingSecret: Promise.reject(error),
        })
      ).resolves.toBeNull();
      expect(claim).toHaveBeenCalledTimes(1);
      expect(mockReadNextAuthSecret).not.toHaveBeenCalled();
      const sessions = await db
        .select({ id: device_sessions.id })
        .from(device_sessions)
        .where(eq(device_sessions.kilo_user_id, testUserId));
      expect(sessions).toEqual([]);
    });

    test('rolls back the session insert when minting the pair fails', async () => {
      // The mint generates the access token before it writes the refresh token,
      // so a failure here happens inside the transaction, after the session
      // insert.
      mockGenerateApiToken.mockImplementationOnce(async () => {
        throw new Error('synthetic mint failure');
      });

      await expect(
        createDeviceSessionWithCredentials({
          userId: testUserId,
          userAgent: 'plain-agent',
          user: fakeUser,
        })
      ).rejects.toThrow('synthetic mint failure');

      const sessions = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.kilo_user_id, testUserId));
      expect(sessions).toHaveLength(0);

      const refreshRows = await db
        .select()
        .from(device_refresh_tokens)
        .innerJoin(device_sessions, eq(device_refresh_tokens.device_session_id, device_sessions.id))
        .where(eq(device_sessions.kilo_user_id, testUserId));
      expect(refreshRows).toHaveLength(0);

      mockGenerateApiToken.mockImplementation(actualTokens.generateApiToken);
    });
  });
});
