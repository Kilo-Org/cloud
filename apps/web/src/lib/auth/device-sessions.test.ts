import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  device_sessions,
  device_refresh_tokens,
  kilocode_users,
  native_attested_keys,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import {
  cleanupExpiredDeviceRefreshTokens,
  createDeviceSession,
  createDeviceSessionWithAttestedKey,
  createDeviceSessionWithCredentials,
  issueSessionCredentials,
  revokeDeviceSession,
  MAX_LIVE_APP_SESSIONS,
} from './device-sessions';
import { KeyCollisionError } from './native-admission';
import type { User } from '@kilocode/db/schema';
import {
  isDeviceSessionActive,
  resetDeviceSessionCacheForTest,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import type * as TokensModule from '@/lib/auth/kilo-token-signing';

// Token generation is the first step of minting a pair, so failing it proves a
// mint failure rolls back the rows the transaction wrote before it.
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  ...(jest.requireActual('@/lib/auth/kilo-token-signing') as object),
  generateApiToken: jest.fn(),
}));

const actualTokens = jest.requireActual<typeof TokensModule>('@/lib/auth/kilo-token-signing');

const mockGenerateApiToken = jest.mocked(generateApiToken);

describe('device-sessions', () => {
  const testUserId = 'test-user-ds-' + Date.now();
  const testUserEmail = `test-ds-${Date.now()}@example.com`;

  let fakeUser: User;

  beforeEach(async () => {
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
      expect(oldest?.revoked_reason).toBe('session_limit');
      expect(oldest?.revoked_at).not.toBeNull();
      expect(live.map(row => row.id)).toContain(sessionIds[sessionIds.length - 1]);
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
  });

  describe('issueSessionCredentials', () => {
    test('returns a one-hour access token and a refresh token', async () => {
      const sessionId = await createDeviceSession({ userId: testUserId });
      const result = await issueSessionCredentials(fakeUser, sessionId);

      expect(result.token).toBeDefined();
      expect(result.refreshToken).toBeDefined();
      expect(result.expiresIn).toBe(60 * 60); // one hour

      // Verify refresh token was stored
      const tokens = await db
        .select()
        .from(device_refresh_tokens)
        .where(eq(device_refresh_tokens.device_session_id, sessionId));

      expect(tokens.length).toBe(1);
      expect(new Date(tokens[0]!.expires_at).getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe('cleanupExpiredDeviceRefreshTokens', () => {
    test('deletes expired refresh tokens and keeps live ones', async () => {
      const sessionId = await createDeviceSession({ userId: testUserId });
      const { refreshToken } = await issueSessionCredentials(fakeUser, sessionId);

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

    test('persists the key, the session, and the refresh token together', async () => {
      const result = await createDeviceSessionWithAttestedKey({
        userAgent: 'attested-agent',
        user: fakeUser,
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
      expect(result.token.length).toBeGreaterThan(0);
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
  });

  describe('createDeviceSessionWithCredentials', () => {
    test('creates the session and its credential pair together', async () => {
      const result = await createDeviceSessionWithCredentials({
        userId: testUserId,
        userAgent: 'plain-agent',
        user: fakeUser,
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

      expect(result.token.length).toBeGreaterThan(0);
      expect(result.expiresIn).toBe(3600);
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
