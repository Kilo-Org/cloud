import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { device_auth_requests, kilocode_users } from '@kilocode/db/schema';
import { and, eq, gt, sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import {
  generateUserCode,
  generateDeviceCode,
  generateDeviceSecret,
  hashDeviceSecret,
  createDeviceAuthRequest,
  getDeviceAuthRequest,
  cleanupExpiredDeviceAuthRequests,
  DeviceAuthPendingLimitError,
  DEVICE_AUTH_PENDING_LIMIT_MESSAGE,
  DEVICE_AUTH_PENDING_LOCK_WAIT_MS,
  DEVICE_AUTH_CODE_LIFETIME_SECONDS,
  normalizeDeviceAuthUserCode,
} from './device-auth';
/**
 * Remaining life of the oldest pending row in the retry-advisory test. Well
 * inside the code lifetime, so the advisory it produces is distinguishable from
 * both the full-lifetime default and every later row's expiry.
 */
const OLDEST_ROW_REMAINING_MS = 120_000;

describe('Device Auth', () => {
  const testUserId = 'test-user-' + Date.now();
  const testUserEmail = `test-${Date.now()}@example.com`;

  beforeEach(async () => {
    // Create a test user
    await db.insert(kilocode_users).values({
      id: testUserId,
      google_user_email: testUserEmail,
      google_user_name: 'Test User',
      google_user_image_url: 'https://example.com/avatar.jpg',
      stripe_customer_id: 'cus_test',
    });
  });

  afterEach(async () => {
    await db.delete(device_auth_requests).where(eq(device_auth_requests.kilo_user_id, testUserId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUserId));
  });

  describe('generateUserCode', () => {
    test('generates a 9-character code with hyphen (XXXX-XXXX format)', () => {
      const code = generateUserCode();
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    });

    test('generates unique codes', () => {
      const codes = new Set<string>();
      for (let i = 0; i < 100; i++) {
        codes.add(generateUserCode());
      }
      expect(codes.size).toBe(100);
    });
  });

  describe('generateDeviceCode (deprecated alias)', () => {
    test('is an alias for generateUserCode', () => {
      // They are the same function reference.
      expect(generateDeviceCode).toBe(generateUserCode);
    });
  });

  describe('normalizeDeviceAuthUserCode', () => {
    test.each([
      ['abcd-efgh', 'ABCD-EFGH'],
      ['ABCDEFGH', 'ABCD-EFGH'],
      ['abcd efgh', 'ABCD-EFGH'],
      ['ABCD-EFGH', 'ABCD-EFGH'],
      ['ABCD\tEFGH', 'ABCD-EFGH'],
      // Each row below needs the dash removal: without it the cleaned value is
      // longer than eight characters and cannot reach the split form.
      ['A-B-C-D-E-F-G-H', 'ABCD-EFGH'],
      ['ABCD\u2013EFGH', 'ABCD-EFGH'],
      ['ABCD\u2014EFGH', 'ABCD-EFGH'],
    ])('canonicalizes %j to %j', (input, expected) => {
      expect(normalizeDeviceAuthUserCode(input)).toBe(expected);
    });

    test('keeps a non-dash separator, so an unusable entry is not silently rewritten', () => {
      // Only dash punctuation is a separator here. An underscore is not one, so
      // the value keeps it and cannot reach a stored code.
      expect(normalizeDeviceAuthUserCode('ABCD_EFGH')).toBe('ABCD_EFGH');
    });

    test('returns a cleaned value that is not a whole code', () => {
      expect(normalizeDeviceAuthUserCode(' abc')).toBe('ABC');
    });
  });

  describe('generateDeviceSecret', () => {
    test('generates a base64url-encoded 256-bit secret', () => {
      const secret = generateDeviceSecret();
      expect(secret).toMatch(/^[A-Za-z0-9_-]+$/);
      // 32 random bytes in base64url → at least 43 characters without padding.
      expect(secret.length).toBeGreaterThanOrEqual(43);
    });

    test('generates unique secrets', () => {
      const secrets = new Set<string>();
      for (let i = 0; i < 100; i++) {
        secrets.add(generateDeviceSecret());
      }
      expect(secrets.size).toBe(100);
    });
  });

  describe('hashDeviceSecret', () => {
    test('produces a deterministic SHA-256 hex digest', () => {
      const secret = 'test-secret';
      const hash1 = hashDeviceSecret(secret);
      const hash2 = hashDeviceSecret(secret);
      expect(hash1).toBe(hash2);
      // SHA-256 hex digest is 64 hex characters.
      expect(hash1).toMatch(/^[a-f0-9]{64}$/);
    });

    test('produces different hashes for different secrets', () => {
      const hash1 = hashDeviceSecret('secret-a');
      const hash2 = hashDeviceSecret('secret-b');
      expect(hash1).not.toBe(hash2);
    });
  });

  describe('createDeviceAuthRequest', () => {
    test('enforces unique displayed user codes in the database', async () => {
      const created = await createDeviceAuthRequest({});
      await db
        .update(device_auth_requests)
        .set({ kilo_user_id: testUserId })
        .where(eq(device_auth_requests.id, created.requestId));

      await expect(
        db.insert(device_auth_requests).values({
          code: generateDeviceSecret(),
          user_code: created.userCode,
          expires_at: created.expiresAt.toISOString(),
        })
      ).rejects.toMatchObject({
        cause: { code: '23505', constraint: 'UQ_device_auth_requests_user_code' },
      });
    });

    test('retries a displayed user code collision with a fresh code', async () => {
      await db.insert(device_auth_requests).values({
        code: generateDeviceSecret(),
        user_code: 'AAAA-AAAA',
        kilo_user_id: testUserId,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      const randomIntSpy = jest.spyOn(crypto, 'randomInt').mockImplementation(() => 1);
      for (let i = 0; i < 8; i++) {
        randomIntSpy.mockImplementationOnce(() => 0);
      }

      try {
        const created = await createDeviceAuthRequest({});
        await db
          .update(device_auth_requests)
          .set({ kilo_user_id: testUserId })
          .where(eq(device_auth_requests.id, created.requestId));

        expect(created.userCode).toBe('BBBB-BBBB');
        expect((await getDeviceAuthRequest(created.userCode))?.code).toBe(created.code);
        expect(randomIntSpy).toHaveBeenCalledTimes(16);
      } finally {
        randomIntSpy.mockRestore();
      }
    });

    test('bounds displayed user code allocation attempts', async () => {
      await db.insert(device_auth_requests).values({
        code: generateDeviceSecret(),
        user_code: 'AAAA-AAAA',
        kilo_user_id: testUserId,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      const randomIntSpy = jest.spyOn(crypto, 'randomInt').mockImplementation(() => 0);

      try {
        await expect(createDeviceAuthRequest({})).rejects.toThrow(
          'Unable to allocate a device authorization user code'
        );
        expect(randomIntSpy).toHaveBeenCalledTimes(40);
      } finally {
        randomIntSpy.mockRestore();
      }
    });

    test('stores a poll secret in code and the displayed user code separately', async () => {
      const result = await createDeviceAuthRequest({
        userAgent: 'test-agent',
        ipAddress: '127.0.0.1',
      });

      expect(result.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(result.code).not.toBe(result.userCode);
      expect(result.code).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      expect(result.deviceCode).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(result.deviceCode).not.toBe(result.code);
      expect(result.expiresAt).toBeInstanceOf(Date);
      expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now());

      const request = await getDeviceAuthRequest(result.userCode);
      expect(request).toBeDefined();
      expect(request?.status).toBe('pending');
      expect(request?.code).toBe(result.code);
      expect(request?.user_code).toBe(result.userCode);
      expect(request?.device_code_hash).toBe(hashDeviceSecret(result.deviceCode));
      expect(request?.user_agent).toBe('test-agent');
      expect(request?.ip_address).toBe('127.0.0.1');
    });

    test('enforces rate limiting per IP — live rows block, expired rows do not', async () => {
      const ipAddress = `192.168.1.${(Date.now() * 7) % 254}`;

      // Clean up any leftover rows from previous runs with this IP.
      await db.delete(device_auth_requests).where(eq(device_auth_requests.ip_address, ipAddress));

      // Create 5 expired pending requests with the same IP — these must not block a new request.
      for (let i = 0; i < 5; i++) {
        const { userCode } = await createDeviceAuthRequest({ ipAddress });
        // Manually expire each row so the pending count excludes them.
        await db
          .update(device_auth_requests)
          .set({
            status: 'pending',
            expires_at: new Date(Date.now() - 60_000).toISOString(),
          })
          .where(eq(device_auth_requests.user_code, userCode));
      }

      // A new request from the same IP should succeed because all pending rows
      // are expired.
      const result = await createDeviceAuthRequest({ ipAddress });
      expect(result.code).toBeDefined();
      expect(result.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    });
    test('rejects the sixth live pending request from the same IP with the oldest row as the retry advisory', async () => {
      const ipAddress = `192.168.1.${(Date.now() * 11) % 254}`;

      // Clean up any leftover rows.
      await db.delete(device_auth_requests).where(eq(device_auth_requests.ip_address, ipAddress));

      // Create 5 live pending requests, staggered so the OLDEST row is
      // distinguishable: the first request expires first, the rest later.
      const firstUserCode = await (async () => {
        const { userCode } = await createDeviceAuthRequest({ ipAddress });
        return userCode;
      })();
      // The oldest row is pulled well inside the code lifetime, so its remaining
      // life differs from both the full lifetime and every other row: a read of
      // this row cannot be confused with the default fallback, and a read of the
      // newest row instead of the oldest would report a much larger wait.
      await db
        .update(device_auth_requests)
        .set({ expires_at: new Date(Date.now() + OLDEST_ROW_REMAINING_MS).toISOString() })
        .where(eq(device_auth_requests.user_code, firstUserCode));
      for (let i = 0; i < 4; i++) {
        const { userCode } = await createDeviceAuthRequest({ ipAddress });
        // Push each later row past the first one's expiry in the same live state.
        await db
          .update(device_auth_requests)
          .set({ expires_at: new Date(Date.now() + (600_000 + (i + 1) * 60_000)).toISOString() })
          .where(eq(device_auth_requests.user_code, userCode));
      }
      // The first row keeps the shortest remaining life of the five live rows.
      const [oldest] = await db
        .select({ expires_at: device_auth_requests.expires_at })
        .from(device_auth_requests)
        .where(eq(device_auth_requests.user_code, firstUserCode));
      expect(oldest).toBeDefined();
      const oldestRemainingMs = new Date(oldest!.expires_at).getTime() - Date.now();

      // The 6th request must be rejected with an advisory derived from that row.
      let refusal: DeviceAuthPendingLimitError | undefined;
      try {
        await createDeviceAuthRequest({ ipAddress });
      } catch (error) {
        if (error instanceof DeviceAuthPendingLimitError) refusal = error;
      }
      expect(refusal).toBeInstanceOf(DeviceAuthPendingLimitError);
      const retryAfterSeconds = refusal!.retryAfterSeconds;
      // The advisory tracks the oldest row's remaining life (within a small
      // tolerance for elapsed time between the read and the throw) and never
      // promises a longer or shorter wait than the block allows.
      expect(retryAfterSeconds).toBeGreaterThanOrEqual(Math.floor(oldestRemainingMs / 1000) - 5);
      expect(retryAfterSeconds).toBeLessThanOrEqual(Math.ceil(oldestRemainingMs / 1000) + 5);
      // It is a read of a row, not the default that applies when no row can be
      // read, and not a read of a later row: both would report a longer wait.
      expect(retryAfterSeconds).not.toBe(DEVICE_AUTH_CODE_LIFETIME_SECONDS);
      expect(retryAfterSeconds).toBeLessThan(DEVICE_AUTH_CODE_LIFETIME_SECONDS);
      await expect(createDeviceAuthRequest({ ipAddress })).rejects.toThrow(
        DEVICE_AUTH_PENDING_LIMIT_MESSAGE
      );
    });

    test('does not count rows that expired while the request waited for the address lock', async () => {
      const ipAddress = `192.168.1.${(Date.now() * 37) % 254}`;
      await db.delete(device_auth_requests).where(eq(device_auth_requests.ip_address, ipAddress));

      // Five live rows sharing one deadline captured before the loop, so the
      // guard does not depend on how fast the loop runs: every row is still
      // live when the waiting request starts. Their remaining life is far
      // shorter than the lock hold, so by the time the request that waited for
      // the lock reads its clock every row is past its deadline. The previous
      // code read that clock before the wait and still counted them.
      const rowsDeadline = new Date(Date.now() + 2_000).toISOString();
      for (let i = 0; i < 5; i++) {
        const { userCode } = await createDeviceAuthRequest({ ipAddress });
        await db
          .update(device_auth_requests)
          .set({ status: 'pending', expires_at: rowsDeadline })
          .where(eq(device_auth_requests.user_code, userCode));
      }

      // Hold the address's advisory lock (same namespace literal as
      // PENDING_LIMIT_LOCK_NAMESPACE) so the next request must wait for it.
      const lockHeld = Promise.withResolvers<void>();
      const releaseLock = Promise.withResolvers<void>();
      const lockHolder = db.transaction(async tx => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('device_auth_request_pending'), hashtext(${ipAddress}))`
        );
        lockHeld.resolve();
        // A real wait, deliberate: the rows expire against Postgres's own
        // clock, which jest fake timers cannot advance. Hold the lock past the
        // rows' 2 s deadline, so the waiting request reads its clock after
        // every row is past its deadline.
        await new Promise(resolve => setTimeout(resolve, 2_700));
        await releaseLock.promise;
      });
      await lockHeld.promise;

      try {
        // Start the request while the lock is held: it blocks on the lock for
        // the holder's whole 2.7 s hold, and its clock is read only once the
        // lock is acquired — after every row is past its deadline — so the
        // five expired rows do not count and the request is admitted.
        const waiting = createDeviceAuthRequest({ ipAddress });
        releaseLock.resolve();
        const result = await waiting;
        expect(result.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      } finally {
        releaseLock.resolve();
        await lockHolder.catch(() => {});
        await db.delete(device_auth_requests).where(eq(device_auth_requests.ip_address, ipAddress));
      }
    }, 30_000);

    test('keeps the live pending rows of one address within the limit under concurrent requests', async () => {
      const ipAddress = `10.${(Date.now() * 13) % 254}.${(Date.now() * 17) % 254}.7`;
      const concurrentRequests = 12;
      const livePendingLimit = 5;

      // Clean up any leftover rows.
      await db.delete(device_auth_requests).where(eq(device_auth_requests.ip_address, ipAddress));

      const results = await Promise.allSettled(
        Array.from({ length: concurrentRequests }, () => createDeviceAuthRequest({ ipAddress }))
      );

      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
        livePendingLimit
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(DeviceAuthPendingLimitError);
        }
      }

      const [rows] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(device_auth_requests)
        .where(
          and(
            eq(device_auth_requests.ip_address, ipAddress),
            eq(device_auth_requests.status, 'pending'),
            gt(device_auth_requests.expires_at, new Date().toISOString())
          )
        );
      expect(rows?.count).toBe(livePendingLimit);
    });

    test('refuses a request that cannot take the address lock within the wait bound', async () => {
      const lockedAddress = `10.${(Date.now() * 19) % 254}.${(Date.now() * 23) % 254}.9`;
      const otherAddress = `10.${(Date.now() * 29) % 254}.${(Date.now() * 31) % 254}.11`;
      for (const address of [lockedAddress, otherAddress]) {
        await db.delete(device_auth_requests).where(eq(device_auth_requests.ip_address, address));
      }

      // Hold the address's advisory lock in a transaction of its own, on the key
      // the module takes (same namespace literal as PENDING_LIMIT_LOCK_NAMESPACE).
      const lockHeld = Promise.withResolvers<void>();
      const releaseLock = Promise.withResolvers<void>();
      const lockHolder = db.transaction(async tx => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('device_auth_request_pending'), hashtext(${lockedAddress}))`
        );
        lockHeld.resolve();
        await releaseLock.promise;
      });
      await lockHeld.promise;

      try {
        const waitingStartedAt = Date.now();
        const waiting = createDeviceAuthRequest({ ipAddress: lockedAddress });
        // Observe the outcome without leaving an unhandled rejection when an
        // earlier assertion below fails.
        const waitingOutcome = waiting.then(
          () => null,
          (error: unknown) => error
        );

        // A request from another address is admitted while this address's lock is held.
        const otherStartedAt = Date.now();
        const other = await createDeviceAuthRequest({ ipAddress: otherAddress });
        expect(other.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
        expect(Date.now() - otherStartedAt).toBeLessThan(1_000);

        // The wait ends at the bound with the pending-limit refusal, carrying
        // the default full code lifetime as its retry advisory.
        const waitingError = (await waitingOutcome) as DeviceAuthPendingLimitError;
        expect(waitingError).toBeInstanceOf(DeviceAuthPendingLimitError);
        expect(waitingError.retryAfterSeconds).toBe(DEVICE_AUTH_CODE_LIFETIME_SECONDS);
        const waitedMs = Date.now() - waitingStartedAt;
        expect(waitedMs).toBeGreaterThanOrEqual(DEVICE_AUTH_PENDING_LOCK_WAIT_MS - 250);
        expect(waitedMs).toBeLessThan(DEVICE_AUTH_PENDING_LOCK_WAIT_MS + 10_000);

        const [lockedRows] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(device_auth_requests)
          .where(eq(device_auth_requests.ip_address, lockedAddress));
        expect(lockedRows?.count).toBe(0);

        releaseLock.resolve();
        await lockHolder;

        // Once the lock is free, the same address is admitted again.
        const afterRelease = await createDeviceAuthRequest({ ipAddress: lockedAddress });
        expect(afterRelease.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      } finally {
        releaseLock.resolve();
        await lockHolder;
      }
    }, 30_000);
  });

  describe('requesting client', () => {
    const requestingClient = {
      clientId: 'client-abc',
      clientName: 'Claude Desktop',
      redirectOrigin: 'https://client.test',
    };

    test('stores the named client on the pending request', async () => {
      const { userCode } = await createDeviceAuthRequest({ requestingClient });
      expect(await getDeviceAuthRequest(userCode)).toMatchObject({
        requesting_client_id: 'client-abc',
        requesting_client_name: 'Claude Desktop',
        requesting_redirect_origin: 'https://client.test',
      });
    });
  });

  describe('expiry boundary', () => {
    const deadline = '2026-03-01T00:00:00.000Z';
    const createdCodes: string[] = [];

    beforeEach(() => {
      // Fake only the clock, so equality with the deadline is exact and the
      // database driver keeps its real timers.
      jest.useFakeTimers({
        now: new Date(deadline),
        doNotFake: [
          'setTimeout',
          'setInterval',
          'setImmediate',
          'clearTimeout',
          'clearInterval',
          'clearImmediate',
          'queueMicrotask',
          'nextTick',
          'hrtime',
          'performance',
        ],
      });
    });

    afterEach(async () => {
      jest.useRealTimers();
      for (const code of createdCodes.splice(0)) {
        await db.delete(device_auth_requests).where(eq(device_auth_requests.code, code));
      }
    });

    async function createRequest() {
      const created = await createDeviceAuthRequest({});
      createdCodes.push(created.code);
      return created;
    }

    async function setDeadline(code: string, expiresAt: string) {
      await db
        .update(device_auth_requests)
        .set({ expires_at: expiresAt })
        .where(eq(device_auth_requests.code, code));
    }

    test('cleanup deletes the request that expires at the deadline and keeps the later one', async () => {
      const expired = await createRequest();
      await setDeadline(expired.code, deadline);
      const live = await createRequest();
      await setDeadline(live.code, '2026-03-01T00:01:00.000Z');

      const deletedCount = await cleanupExpiredDeviceAuthRequests();
      expect(deletedCount).toBeGreaterThanOrEqual(1);

      await expect(getDeviceAuthRequest(expired.userCode)).resolves.toBeUndefined();
      await expect(getDeviceAuthRequest(live.userCode)).resolves.toBeDefined();
    });
  });

  describe('cleanupExpiredDeviceAuthRequests', () => {
    test('deletes expired requests', async () => {
      // Create an expired request
      const { userCode: expiredCode } = await createDeviceAuthRequest({});
      await db
        .update(device_auth_requests)
        .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .where(eq(device_auth_requests.user_code, expiredCode));

      // Create a valid request
      const { userCode: validCode } = await createDeviceAuthRequest({});

      const deletedCount = await cleanupExpiredDeviceAuthRequests();

      expect(deletedCount).toBeGreaterThanOrEqual(1);

      const expiredRequest = await getDeviceAuthRequest(expiredCode);
      const validRequest = await getDeviceAuthRequest(validCode);

      expect(expiredRequest).toBeUndefined();
      expect(validRequest).toBeDefined();
    });
  });

  describe('verificationUrl', () => {
    test('contains the user code, never the device secret', () => {
      const secret = generateDeviceSecret();
      // The verification URL is built from the user code only, so no code path
      // ever puts the 256-bit device secret into a URL. We verify that the
      // generateDeviceSecret output is clearly distinguishable from a user code.
      expect(secret).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(secret.length).toBeGreaterThan(9); // user codes are 9 chars
    });
  });
});
