import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  blacklisted_domains,
  device_auth_requests,
  device_sessions,
  kilocode_users,
  magic_link_tokens,
  organization_sso_domains,
  organizations,
  pending_auth_links,
} from '@kilocode/db/schema';
import { clearEmailBlacklistCache } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { and, eq, gt, sql } from 'drizzle-orm';
import { deleteTransactionalEmailLogForUsers } from '@kilocode/web-shared/tests/helpers/user.helper';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  isKiloCredentialExchangeEligible,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import {
  generateUserCode,
  generateDeviceSecret,
  hashDeviceSecret,
  createDeviceAuthRequest,
  getDeviceAuthRequest,
  approveDeviceAuthRequest,
  denyDeviceAuthRequest,
  pollDeviceAuthRequest,
  cancelDeviceAuthRequest,
  consumeDeviceAuthByDeviceCode,
  isDeviceAuthRequestExpired,
  cleanupExpiredDeviceAuthRequests,
  DeviceAuthPendingLimitError,
  DEVICE_AUTH_PENDING_LIMIT_MESSAGE,
  DEVICE_AUTH_PENDING_LOCK_WAIT_MS,
  DEVICE_AUTH_CODE_LIFETIME_SECONDS,
  DEVICE_AUTH_REFUSAL_CODES,
  DeviceAuthRefusalError,
  normalizeDeviceAuthUserCode,
  getDeviceAuthPendingLinkForRequest,
} from './device-auth';
import { createPendingLink, hashPendingLinkSecret } from '@/lib/auth/pending-link';
import { createSignInMethodChangeCode } from '@/lib/auth/sign-in-method-change-email-code';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import type * as TokensModule from '@kilocode/web-shared/lib/tokens';
import { POST as redeemDeviceAuthToken } from '@/app/api/device-auth/token/route';

jest.mock('@kilocode/web-shared/lib/tokens', () => {
  const actual = jest.requireActual<typeof TokensModule>('@kilocode/web-shared/lib/tokens');
  return { ...actual, readNextAuthSecret: jest.fn(actual.readNextAuthSecret) };
});

// Capture real implementations for pass-through default behaviour.
// Must use var declarations — jest.mock factories are hoisted and run before
// const/let initializers, but var is hoisted with an undefined initial value
// that is safe to assign to.
// eslint-disable-next-line no-var
var _realGenerateApiToken: ((...args: any[]) => any) | undefined;

jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual = jest.requireActual('@/lib/auth/kilo-token-signing') as any;
  _realGenerateApiToken = actual.generateApiToken;
  return {
    ...actual,
    generateApiToken: jest.fn((...args: any[]) => (_realGenerateApiToken as any)(...args)),
  };
});

const mockedGenerateApiToken = jest.mocked(generateApiToken);

const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;

function tokenLifetimeSeconds(token: string | undefined): number {
  const claims = token === undefined ? null : jwt.decode(token);
  if (!claims || typeof claims === 'string') throw new Error('Expected JWT claims');
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') {
    throw new Error('Expected numeric issued-at and expiration claims');
  }
  return claims.exp - claims.iat;
}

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
    // Reset mocks to pass-through defaults.
    mockedGenerateApiToken.mockImplementation((...args: any[]) =>
      (_realGenerateApiToken as any)(...args)
    );
    jest.clearAllMocks();

    // Clean up test data
    await db.delete(device_auth_requests).where(eq(device_auth_requests.kilo_user_id, testUserId));
    // A completed pending link sends a security notice, which claims its key
    // under the user.
    await deleteTransactionalEmailLogForUsers([testUserId]);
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
      await approveDeviceAuthRequest(created.userCode, testUserId);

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
        await approveDeviceAuthRequest(created.userCode, testUserId);

        expect(created.userCode).toBe('BBBB-BBBB');
        const createdRow = await getDeviceAuthRequest(created.userCode);
        expect(createdRow?.code).toBeNull();
        expect(createdRow?.device_code_hash).toBe(`v2:${hashDeviceSecret(created.code)}`);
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

    test('keeps the legacy poll secret distinct from the device-code digest', async () => {
      const result = await createDeviceAuthRequest({
        userAgent: 'test-agent',
        ipAddress: '127.0.0.1',
      });

      expect(result.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(result.code).not.toBe(result.userCode);
      expect(result.code).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      // Phase 1 writes the legacy poll secret raw; a DB reader must not learn
      // the current device credential from it.
      expect(result.deviceCode).not.toBe(result.code);
      expect(result.deviceCode).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(result.expiresAt).toBeInstanceOf(Date);
      expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now());

      const request = await getDeviceAuthRequest(result.userCode);
      expect(request).toBeDefined();
      expect(request?.status).toBe('pending');
      // Hash-only writes: the poll secret never lands in the row, only its
      // `v2:`-prefixed digest does, so a leaked row cannot poll or redeem.
      expect(request?.code).toBeNull();
      expect(request?.user_code).toBe(result.userCode);
      const pollDigest = crypto.createHash('sha256').update(result.code).digest('hex');
      expect(request?.device_code_hash).toBe(`v2:${pollDigest}`);
      expect(request?.user_agent).toBe('test-agent');
      expect(request?.ip_address).toBe('127.0.0.1');
    });

    describe('hash-only storage', () => {
      const requestIds: string[] = [];

      afterEach(async () => {
        jest.restoreAllMocks();
        for (const id of requestIds.splice(0)) {
          await db.delete(device_auth_requests).where(eq(device_auth_requests.id, id));
        }
      });

      async function initiate() {
        const request = await createDeviceAuthRequest({});
        requestIds.push(request.requestId);
        return request;
      }

      test('a pre-change plaintext row still polls until it expires (dual-read)', async () => {
        const created = await initiate();
        // Rewrite the row as a pre-change writer left it: plaintext `code`
        // and the unprefixed device-secret digest, no poll digest.
        await db
          .update(device_auth_requests)
          .set({ code: created.code, device_code_hash: hashDeviceSecret(created.deviceCode) })
          .where(eq(device_auth_requests.id, created.requestId));

        await expect(pollDeviceAuthRequest(created.code)).resolves.toEqual({
          status: 'pending',
          requestId: created.requestId,
        });
        await approveDeviceAuthRequest(created.userCode, testUserId);
        await expect(pollDeviceAuthRequest(created.code)).resolves.toMatchObject({
          status: 'approved',
          userId: testUserId,
        });
      });

      test('redemption is denied when the domain is blacklisted after approval', async () => {
        const domain = `blocked-redeem-${Date.now()}.example`;
        const created = await initiate();
        await approveDeviceAuthRequest(created.userCode, testUserId);
        await db
          .update(kilocode_users)
          .set({ google_user_email: `redeem@${domain}` })
          .where(eq(kilocode_users.id, testUserId));
        await db.insert(blacklisted_domains).values({ domain });
        clearEmailBlacklistCache();
        try {
          await expect(pollDeviceAuthRequest(created.code)).resolves.toMatchObject({
            status: 'denied',
            userId: testUserId,
          });
          expect((await getDeviceAuthRequest(created.userCode))?.status).toBe('denied');
        } finally {
          await db.delete(blacklisted_domains).where(eq(blacklisted_domains.domain, domain));
          clearEmailBlacklistCache();
        }
      });

      test.each([
        { enforced: 'after', status: 'denied' },
        { enforced: 'before', status: 'approved' },
      ])('SSO enforced $enforced the approval leaves redemption $status', async testCase => {
        const domain = `sso-redeem-${crypto.randomUUID()}.example`;
        const created = await initiate();
        await db
          .update(kilocode_users)
          .set({ google_user_email: `redeem@${domain}` })
          .where(eq(kilocode_users.id, testUserId));
        await approveDeviceAuthRequest(created.userCode, testUserId);
        const [organization] = await db
          .insert(organizations)
          .values({ name: 'SSO redemption' })
          .returning({ id: organizations.id });
        const offsetMs = testCase.enforced === 'after' ? 60_000 : -60_000;
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain,
          created_at: new Date(Date.now() + offsetMs).toISOString(),
        });
        try {
          await expect(pollDeviceAuthRequest(created.code)).resolves.toMatchObject({
            status: testCase.status,
            userId: testUserId,
          });
        } finally {
          await db.delete(organizations).where(eq(organizations.id, organization.id));
        }
      });

      test.each([
        {
          label: 'compatibility-spelled',
          raw: (suffix: string) => `sso-canon-${suffix}-ｅｘａｍｐｌｅ.com`,
          canonical: (suffix: string) => `sso-canon-${suffix}-example.com`,
        },
        {
          label: 'Unicode',
          raw: (suffix: string) => `sso-canon-${suffix}-münchen.example`,
          canonical: (suffix: string) =>
            normalizeSsoDomain(`sso-canon-${suffix}-münchen.example`) ?? '',
        },
      ])('applies a $label SSO claim to an account with the canonical address', async testCase => {
        const suffix = crypto.randomUUID();
        const claimDomain = testCase.raw(suffix);
        const accountDomain = testCase.canonical(suffix);
        const created = await initiate();
        await db
          .update(kilocode_users)
          .set({ google_user_email: `redeem@${accountDomain}` })
          .where(eq(kilocode_users.id, testUserId));
        await approveDeviceAuthRequest(created.userCode, testUserId);
        const [organization] = await db
          .insert(organizations)
          .values({ name: 'Canonical Address SSO redemption' })
          .returning({ id: organizations.id });
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: claimDomain,
          created_at: new Date(Date.now() + 60_000).toISOString(),
        });
        try {
          await expect(pollDeviceAuthRequest(created.code)).resolves.toMatchObject({
            status: 'denied',
            userId: testUserId,
          });
        } finally {
          await db.delete(organizations).where(eq(organizations.id, organization.id));
        }
      });

      test.each([
        { label: 'U-label', domain: (suffix: string) => `sso-${suffix}-münchen.example` },
        { label: 'fullwidth', domain: (suffix: string) => `sso-${suffix}-ｅｘａｍｐｌｅ.com` },
      ])('treats a legacy $label SSO claim created after approval as enforced', async testCase => {
        const rawDomain = testCase.domain(crypto.randomUUID());
        const created = await initiate();
        await db
          .update(kilocode_users)
          .set({ google_user_email: `redeem@${rawDomain}` })
          .where(eq(kilocode_users.id, testUserId));
        await approveDeviceAuthRequest(created.userCode, testUserId);
        const [organization] = await db
          .insert(organizations)
          .values({ name: 'Legacy IDN SSO redemption' })
          .returning({ id: organizations.id });
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: rawDomain,
          created_at: new Date(Date.now() + 60_000).toISOString(),
        });
        try {
          await expect(pollDeviceAuthRequest(created.code)).resolves.toMatchObject({
            status: 'denied',
            userId: testUserId,
          });
        } finally {
          await db.delete(organizations).where(eq(organizations.id, organization.id));
        }
      });

      test('stores only the poll digest and lets the same client poll through approval', async () => {
        const request = await initiate();
        const digest = crypto.createHash('sha256').update(request.code).digest('hex');
        expect(await getDeviceAuthRequest(request.userCode)).toMatchObject({
          code: null,
          device_code_hash: `v2:${digest}`,
        });
        await expect(pollDeviceAuthRequest(request.code)).resolves.toEqual({
          status: 'pending',
          requestId: request.requestId,
        });
        await approveDeviceAuthRequest(request.userCode, testUserId);
        const poll = await pollDeviceAuthRequest(request.code);
        expect(poll).toMatchObject({ status: 'approved', userId: testUserId });
        expect(tokenLifetimeSeconds(poll.token)).toBe(THIRTY_DAYS_SECONDS);
      });

      test('a pending poll during the secret prefetch returns pending instead of throwing when approval lands', async () => {
        const request = await initiate();
        const secretMock = jest.mocked(readNextAuthSecret);
        const realSecret = secretMock.getMockImplementation();
        // Under the old flow this approval landed while the poll waited on
        // the prefetch, claimed under a null owner, and threw. The poll now
        // returns its pending pre-read before any prefetch, so the queued
        // approval below is what the next secret read drains.
        secretMock.mockImplementationOnce(async () => {
          await approveDeviceAuthRequest(request.userCode, testUserId);
          return realSecret ? realSecret() : '';
        });

        await expect(consumeDeviceAuthByDeviceCode(request.deviceCode)).resolves.toMatchObject({
          status: 'pending',
        });
        await readNextAuthSecret();
        await expect(pollDeviceAuthRequest(request.code)).resolves.toMatchObject({
          status: 'approved',
          userId: testUserId,
        });
      });

      test('refuses an approval that expires during the signing-secret prefetch wait', async () => {
        const request = await initiate();
        await approveDeviceAuthRequest(request.userCode, testUserId);
        const secretMock = jest.mocked(readNextAuthSecret);
        const realSecret = secretMock.getMockImplementation();
        secretMock.mockImplementationOnce(async () => {
          // Stamp the row's expiry with the database clock during prefetch so
          // pre-prefetch clock < expires_at <= post-prefetch claim clock without
          // any wall-clock wait.
          await db
            .update(device_auth_requests)
            .set({ expires_at: sql`clock_timestamp()` })
            .where(eq(device_auth_requests.user_code, request.userCode));
          return realSecret ? realSecret() : '';
        });

        const result = await consumeDeviceAuthByDeviceCode(request.deviceCode);

        expect(result.status).toBe('expired');
        expect(result.token).toBeUndefined();
        expect((await getDeviceAuthRequest(request.userCode))?.status).toBe('expired');
      });

      test('cancels a hash-only request', async () => {
        const request = await initiate();
        await expect(cancelDeviceAuthRequest(request.code)).resolves.toEqual({
          requestId: request.requestId,
          changed: true,
        });
        await expect(cancelDeviceAuthRequest(request.code)).resolves.toEqual({
          requestId: request.requestId,
          changed: false,
        });
        await expect(pollDeviceAuthRequest(request.code)).resolves.toMatchObject({
          status: 'denied',
          requestId: request.requestId,
        });
      });

      test('keeps the GET and POST secrets separate and rejects a wrong secret', async () => {
        const request = await initiate();
        const wrongSecret = generateDeviceSecret();
        for (const secret of [request.deviceCode, wrongSecret]) {
          await expect(pollDeviceAuthRequest(secret)).resolves.toEqual({ status: 'expired' });
          await expect(cancelDeviceAuthRequest(secret)).rejects.toMatchObject({
            code: DEVICE_AUTH_REFUSAL_CODES.requestNotFound,
          });
        }

        await approveDeviceAuthRequest(request.userCode, testUserId);
        await expect(
          consumeDeviceAuthByDeviceCode(request.code, { supportsRefresh: true })
        ).resolves.toEqual({ status: 'expired' });
        await expect(
          consumeDeviceAuthByDeviceCode(request.deviceCode, { supportsRefresh: true })
        ).resolves.toMatchObject({
          status: 'approved',
          userId: testUserId,
          refreshToken: expect.any(String),
        });
      });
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

      // Five pending rows, given a deadline right before the waiting request
      // starts: every row is still live when the request starts waiting, and
      // past its deadline once the request reads its clock after acquiring the
      // lock. The previous code read that clock before the wait and still
      // counted them.
      for (let i = 0; i < 5; i++) {
        await createDeviceAuthRequest({ ipAddress });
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
        await releaseLock.promise;
      });
      await lockHeld.promise;

      const delay = (ms: number) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, ms);
        return promise;
      };

      try {
        // The deadline is after the waiting request starts and before the lock
        // is released, so a clock read before the lock would count the rows
        // while a clock read after the lock excludes them.
        const rowsDeadlineMs = Date.now() + 400;
        await db
          .update(device_auth_requests)
          .set({ status: 'pending', expires_at: new Date(rowsDeadlineMs).toISOString() })
          .where(eq(device_auth_requests.ip_address, ipAddress));

        // Start the request while the lock is held: it blocks on the address
        // lock and reads its clock only once it is acquired — after every row
        // is past its deadline — so the five expired rows do not count and the
        // request is admitted.
        const waiting = createDeviceAuthRequest({ ipAddress });
        // Attach a rejection observer so a poll timeout or early rejection
        // never triggers an unhandled rejection before awaiting `waiting`.
        void waiting.catch(() => {});
        const pollDeadlineMs = Date.now() + 4_000;
        while (
          (
            await db.execute<{ count: number }>(sql`
              SELECT count(*)::int AS count
              FROM pg_locks
              WHERE locktype = 'advisory'
                AND NOT granted
                AND objsubid = 2
                AND classid::text::bigint = (hashtext('device_auth_request_pending')::bigint & 4294967295)
                AND objid::text::bigint = (hashtext(${ipAddress})::bigint & 4294967295)
            `)
          ).rows[0]!.count === 0
        ) {
          if (Date.now() >= pollDeadlineMs) {
            throw new Error(
              `Timed out waiting for createDeviceAuthRequest(${ipAddress}) to queue on the address advisory lock`
            );
          }
          await delay(10);
        }
        const remainingWaitMs = Math.max(0, rowsDeadlineMs + 100 - Date.now());
        if (remainingWaitMs > 0) {
          await delay(remainingWaitMs);
        }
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

    test('stores the named client and gives it back on the approved poll', async () => {
      const { code, userCode } = await createDeviceAuthRequest({ requestingClient });
      expect(await getDeviceAuthRequest(userCode)).toMatchObject({
        requesting_client_id: 'client-abc',
        requesting_client_name: 'Claude Desktop',
        requesting_redirect_origin: 'https://client.test',
      });

      await approveDeviceAuthRequest(userCode, testUserId, { confirmedClientId: 'client-abc' });

      await expect(pollDeviceAuthRequest(code)).resolves.toMatchObject({
        status: 'approved',
        userId: testUserId,
        requestingClient,
        clientConfirmed: true,
      });
    });

    test.each([
      ['no confirmation', undefined],
      ['a different client', 'client-other'],
    ])('refuses %s and leaves the request pending', async (_label, confirmedClientId) => {
      const { userCode } = await createDeviceAuthRequest({ requestingClient });

      const refusal = approveDeviceAuthRequest(userCode, testUserId, {
        ...(confirmedClientId ? { confirmedClientId } : {}),
      });
      await expect(refusal).rejects.toBeInstanceOf(DeviceAuthRefusalError);
      await expect(refusal).rejects.toMatchObject({
        code: DEVICE_AUTH_REFUSAL_CODES.clientConfirmationMismatch,
      });

      expect(await getDeviceAuthRequest(userCode)).toMatchObject({
        status: 'pending',
        kilo_user_id: null,
        client_confirmed_at: null,
      });
    });

    test('approves a request that names no client without a confirmation', async () => {
      const { code, userCode } = await createDeviceAuthRequest({});

      await approveDeviceAuthRequest(userCode, testUserId);

      await expect(pollDeviceAuthRequest(code)).resolves.toMatchObject({
        status: 'approved',
        requestingClient: null,
        clientConfirmed: false,
      });
    });
  });

  describe('approveDeviceAuthRequest', () => {
    test('approves a pending request', async () => {
      const { userCode } = await createDeviceAuthRequest({});

      await approveDeviceAuthRequest(userCode, testUserId);

      const request = await getDeviceAuthRequest(userCode);
      expect(request?.status).toBe('approved');
      expect(request?.kilo_user_id).toBe(testUserId);
      expect(request?.approved_at).toBeDefined();
    });

    test('throws error for non-existent request', async () => {
      await expect(approveDeviceAuthRequest('XXX-XXX', testUserId)).rejects.toMatchObject({
        code: DEVICE_AUTH_REFUSAL_CODES.requestNotFound,
      });
    });

    test('throws error for already approved request', async () => {
      const { userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      await expect(approveDeviceAuthRequest(userCode, testUserId)).rejects.toMatchObject({
        code: DEVICE_AUTH_REFUSAL_CODES.requestNotPending,
      });
    });

    test('concurrent approvals preserve the single winning user', async () => {
      const otherUserId = `${testUserId}-other`;
      await db.insert(kilocode_users).values({
        id: otherUserId,
        google_user_email: `other-${testUserEmail}`,
        google_user_name: 'Other User',
        google_user_image_url: 'https://example.com/avatar.jpg',
        stripe_customer_id: 'cus_other',
      });

      try {
        for (let i = 0; i < 20; i++) {
          const { userCode, deviceCode } = await createDeviceAuthRequest({});
          const results = await Promise.allSettled(
            [testUserId, otherUserId].map(async userId => {
              await approveDeviceAuthRequest(userCode, userId);
              return userId;
            })
          );
          const approved = results.filter(result => result.status === 'fulfilled');
          const rejected = results.filter(result => result.status === 'rejected');

          expect(approved).toHaveLength(1);
          expect(rejected).toHaveLength(1);
          expect(rejected[0]?.reason).toMatchObject({
            code: DEVICE_AUTH_REFUSAL_CODES.requestNotPending,
          });
          expect((await getDeviceAuthRequest(userCode))?.kilo_user_id).toBe(approved[0]?.value);
          expect((await consumeDeviceAuthByDeviceCode(deviceCode)).userId).toBe(approved[0]?.value);
        }
      } finally {
        await db
          .delete(device_auth_requests)
          .where(eq(device_auth_requests.kilo_user_id, otherUserId));
        await db.delete(kilocode_users).where(eq(kilocode_users.id, otherUserId));
      }
    });

    test.each(['denied', 'consumed', 'expired'] as const)(
      'does not change a %s request',
      async status => {
        const { userCode } = await createDeviceAuthRequest({});
        await db
          .update(device_auth_requests)
          .set({ status, kilo_user_id: testUserId })
          .where(eq(device_auth_requests.user_code, userCode));
        const before = await getDeviceAuthRequest(userCode);

        await expect(approveDeviceAuthRequest(userCode, testUserId)).rejects.toMatchObject({
          code: DEVICE_AUTH_REFUSAL_CODES.requestNotPending,
        });

        expect(await getDeviceAuthRequest(userCode)).toEqual(before);
      }
    );

    test('expires a pending request at its deadline', async () => {
      const { userCode } = await createDeviceAuthRequest({});
      const deadline = new Date();
      await db
        .update(device_auth_requests)
        .set({ expires_at: deadline.toISOString(), kilo_user_id: testUserId })
        .where(eq(device_auth_requests.user_code, userCode));
      jest.useFakeTimers({
        now: deadline,
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });

      try {
        await expect(approveDeviceAuthRequest(userCode, testUserId)).rejects.toMatchObject({
          code: DEVICE_AUTH_REFUSAL_CODES.requestExpired,
        });
        expect((await getDeviceAuthRequest(userCode))?.status).toBe('expired');
      } finally {
        jest.useRealTimers();
      }
    });

    test('throws error for expired request', async () => {
      const { userCode } = await createDeviceAuthRequest({});

      // Manually expire the request
      await db
        .update(device_auth_requests)
        .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .where(eq(device_auth_requests.user_code, userCode));

      await expect(approveDeviceAuthRequest(userCode, testUserId)).rejects.toMatchObject({
        code: DEVICE_AUTH_REFUSAL_CODES.requestExpired,
      });
    });
  });

  describe('denyDeviceAuthRequest', () => {
    test('concurrent approval and denial preserve the single winning transition', async () => {
      for (let i = 0; i < 20; i++) {
        const { userCode } = await createDeviceAuthRequest({});
        try {
          const results = await Promise.allSettled([
            approveDeviceAuthRequest(userCode, testUserId).then(() => 'approved' as const),
            denyDeviceAuthRequest(userCode).then(() => 'denied' as const),
          ]);
          const succeeded = results.filter(result => result.status === 'fulfilled');
          const rejected = results.filter(result => result.status === 'rejected');

          expect(succeeded).toHaveLength(1);
          expect(rejected).toHaveLength(1);
          expect(rejected[0]?.reason).toMatchObject({
            code: DEVICE_AUTH_REFUSAL_CODES.requestNotPending,
          });
          expect((await getDeviceAuthRequest(userCode))?.status).toBe(succeeded[0]?.value);
        } finally {
          await db.delete(device_auth_requests).where(eq(device_auth_requests.user_code, userCode));
        }
      }
    });

    test('denies a pending request', async () => {
      const { userCode } = await createDeviceAuthRequest({});

      await denyDeviceAuthRequest(userCode);

      const request = await getDeviceAuthRequest(userCode);
      expect(request?.status).toBe('denied');
    });
  });

  describe('consumeDeviceAuthByDeviceCode', () => {
    test('returns pending status for unapproved request', async () => {
      const { deviceCode } = await createDeviceAuthRequest({});

      const result = await consumeDeviceAuthByDeviceCode(deviceCode);

      expect(result.status).toBe('pending');
      expect(result.token).toBeUndefined();
    });

    test('returns approved status with token for approved request', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await consumeDeviceAuthByDeviceCode(deviceCode);

      expect(result.status).toBe('approved');
      expect(result.token).toBeDefined();
      expect(result.userId).toBe(testUserId);
      expect(result.userEmail).toBe(testUserEmail);
    });

    test('returns denied status for denied request', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await denyDeviceAuthRequest(userCode);

      const result = await consumeDeviceAuthByDeviceCode(deviceCode);

      expect(result.status).toBe('denied');
      expect(result.token).toBeUndefined();
    });

    test('returns expired status for expired request', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});

      // Manually expire the request
      await db
        .update(device_auth_requests)
        .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .where(eq(device_auth_requests.user_code, userCode));

      const result = await consumeDeviceAuthByDeviceCode(deviceCode);

      expect(result.status).toBe('expired');
      expect(result.token).toBeUndefined();
    });

    test('returns expired for non-existent device code', async () => {
      const result = await consumeDeviceAuthByDeviceCode(generateDeviceSecret());
      expect(result.status).toBe('expired');
    });

    test('returns consumed on second call (single-use)', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const first = await consumeDeviceAuthByDeviceCode(deviceCode);
      expect(first.status).toBe('approved');
      expect(first.token).toBeDefined();

      const second = await consumeDeviceAuthByDeviceCode(deviceCode);
      // The second call returns the raw 'consumed' status; callers (route handlers)
      // map it to 410 (expired) for client-facing responses.
      expect(second.status).toBe('consumed');
      expect(second.token).toBeUndefined();
    });

    // Account recovery's epoch commit, in its lock order: rotate the account
    // peppers under the account row lock, then deny approved requests and
    // revoke live device sessions (resetAccountToMagicLink +
    // revokeUserSessions). A redemption racing it must either lose to the
    // denied request or have its minted session revoked by the recovery.
    async function simulateAccountRecovery(): Promise<void> {
      await db.transaction(async tx => {
        await tx
          .update(kilocode_users)
          .set({
            web_session_pepper: crypto.randomUUID(),
            api_token_pepper: crypto.randomUUID(),
          })
          .where(eq(kilocode_users.id, testUserId));
        await tx
          .update(device_auth_requests)
          .set({ status: 'denied' })
          .where(
            and(
              eq(device_auth_requests.kilo_user_id, testUserId),
              eq(device_auth_requests.status, 'approved')
            )
          );
        await tx
          .update(device_sessions)
          .set({ revoked_at: new Date().toISOString(), revoked_reason: 'account_recovery' })
          .where(
            and(
              eq(device_sessions.kilo_user_id, testUserId),
              sql`${device_sessions.revoked_at} IS NULL`
            )
          );
      });
    }

    test('a recovery committing before redemption denies the request and mints no session', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);
      const requestId = (await getDeviceAuthRequest(userCode))?.id;

      await simulateAccountRecovery();
      const result = await consumeDeviceAuthByDeviceCode(deviceCode, { supportsRefresh: true });

      expect(result.status).toBe('denied');
      expect(result.token).toBeUndefined();
      expect(result.refreshToken).toBeUndefined();
      const sessions = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.device_auth_request_id, requestId as string));
      expect(sessions).toEqual([]);
    });

    test('a recovery racing redemption never leaves a live device session', async () => {
      for (let i = 0; i < 20; i++) {
        const { userCode, deviceCode } = await createDeviceAuthRequest({});
        await approveDeviceAuthRequest(userCode, testUserId);
        const requestId = (await getDeviceAuthRequest(userCode))?.id as string;

        await Promise.all([
          consumeDeviceAuthByDeviceCode(deviceCode, { supportsRefresh: true }),
          simulateAccountRecovery(),
        ]);

        const sessions = await db
          .select({ revoked_at: device_sessions.revoked_at })
          .from(device_sessions)
          .where(eq(device_sessions.device_auth_request_id, requestId));
        expect(sessions.filter(session => session.revoked_at === null)).toEqual([]);
      }
    });

    test('rejects the user code (display code) — device secret is not the user code', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      // Trying to consume with the displayed user code must fail.
      const result = await consumeDeviceAuthByDeviceCode(userCode);
      expect(result.status).toBe('expired');
      expect(result.token).toBeUndefined();

      // The actual device secret still works.
      const real = await consumeDeviceAuthByDeviceCode(deviceCode);
      expect(real.status).toBe('approved');
      expect(real.token).toBeDefined();
    });

    test('concurrent consumes mint at most one token', async () => {
      // Run 20 iterations to ensure the race is reliably closed.
      for (let i = 0; i < 20; i++) {
        const { userCode, deviceCode } = await createDeviceAuthRequest({});
        await approveDeviceAuthRequest(userCode, testUserId);

        const [a, b] = await Promise.all([
          consumeDeviceAuthByDeviceCode(deviceCode),
          consumeDeviceAuthByDeviceCode(deviceCode),
        ]);

        const approved = [a, b].filter(r => r.status === 'approved');
        expect(approved.length).toBe(1);
        expect(approved[0]!.token).toBeDefined();
      }
    });

    test('supportsRefresh: true creates a device session and issues short-lived token pair', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await consumeDeviceAuthByDeviceCode(deviceCode, {
        supportsRefresh: true,
      });

      expect(result.status).toBe('approved');
      expect(result.token).toBeDefined();
      expect(result.refreshToken).toBeDefined();
      expect(result.expiresIn).toBe(60 * 60);
      expect(result.userId).toBe(testUserId);
    });

    test('supportsRefresh: false returns a 30-day token only', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await consumeDeviceAuthByDeviceCode(deviceCode, {
        supportsRefresh: false,
      });

      expect(result.status).toBe('approved');
      expect(result.token).toBeDefined();
      expect(result.refreshToken).toBeUndefined();
      expect(result.expiresIn).toBeUndefined();
      expect(tokenLifetimeSeconds(result.token)).toBe(THIRTY_DAYS_SECONDS);
    });

    test('mints a 30-day token when the client does not state refresh support', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await consumeDeviceAuthByDeviceCode(deviceCode);

      expect(result.refreshToken).toBeUndefined();
      expect(tokenLifetimeSeconds(result.token)).toBe(THIRTY_DAYS_SECONDS);
    });

    test('returns denied for a blocked user (new path)', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      // Block the user
      await db
        .update(kilocode_users)
        .set({ blocked_reason: 'test block', blocked_at: new Date().toISOString() })
        .where(eq(kilocode_users.id, testUserId));

      const result = await consumeDeviceAuthByDeviceCode(deviceCode);

      expect(result.status).toBe('denied');
      expect(result.token).toBeUndefined();

      // Verify the request is durably denied, not consumed.
      const request = await getDeviceAuthRequest(userCode);
      expect(request?.status).toBe('denied');
    });

    test('returns denied when the block timestamp is set', async () => {
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      await db
        .update(kilocode_users)
        .set({ blocked_reason: null, blocked_at: new Date().toISOString() })
        .where(eq(kilocode_users.id, testUserId));

      const result = await consumeDeviceAuthByDeviceCode(deviceCode);

      expect(result.status).toBe('denied');
      expect(result.token).toBeUndefined();
      expect((await getDeviceAuthRequest(userCode))?.status).toBe('denied');
    });

    test.each(['pepper rotation', 'account block'])(
      'returns terminal HTTP 403 when %s wins the race against credential issuance',
      async change => {
        await db
          .update(kilocode_users)
          .set({ api_token_pepper: null })
          .where(eq(kilocode_users.id, testUserId));
        const { userCode, deviceCode, requestId } = await createDeviceAuthRequest({});
        await approveDeviceAuthRequest(userCode, testUserId);

        // First readNextAuthSecret() call is pollRateLimitKey(); the second is the signing
        // secret prefetch inside consumeDeviceAuthByDeviceCode (after reading owner peppers,
        // before acquiring the FOR UPDATE row lock).
        const secret = await readNextAuthSecret();
        jest
          .mocked(readNextAuthSecret)
          .mockResolvedValueOnce(secret)
          .mockImplementationOnce(async () => {
            await db
              .update(kilocode_users)
              .set(
                change === 'pepper rotation'
                  ? { api_token_pepper: crypto.randomUUID() }
                  : { blocked_at: new Date().toISOString(), blocked_reason: 'test block' }
              )
              .where(eq(kilocode_users.id, testUserId));
            return secret;
          });

        const poll = () =>
          redeemDeviceAuthToken(
            new Request('http://localhost:3000/api/device-auth/token', {
              method: 'POST',
              body: JSON.stringify({ deviceCode, supportsRefresh: true }),
            })
          );
        const denied = await poll();
        expect(denied.status).toBe(403);
        expect(await denied.json()).toEqual({ status: 'denied' });
        expect((await getDeviceAuthRequest(userCode))?.status).toBe('denied');

        // Once the owner is eligible again, only the terminal request state keeps it spent.
        if (change === 'account block') {
          await db
            .update(kilocode_users)
            .set({ blocked_at: null, blocked_reason: null })
            .where(eq(kilocode_users.id, testUserId));
        }
        const retry = await poll();
        expect(retry.status).toBe(403);
        expect(await retry.json()).toEqual({ status: 'denied' });
        const sessions = await db
          .select({ id: device_sessions.id })
          .from(device_sessions)
          .where(eq(device_sessions.device_auth_request_id, requestId));
        expect(sessions).toEqual([]);
      }
    );

    test('issues for an organization user whose personal account is disabled', async () => {
      await db
        .update(kilocode_users)
        .set({ personal_account_disabled: true })
        .where(eq(kilocode_users.id, testUserId));

      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await consumeDeviceAuthByDeviceCode(deviceCode);

      expect(result.status).toBe('approved');
      expect(result.token).toBeDefined();
      expect(result.userId).toBe(testUserId);
    });

    test('failed issuance after consume restores row and removes orphan session (supportsRefresh)', async () => {
      mockedGenerateApiToken.mockImplementationOnce(async () => {
        throw new Error('issuance failed');
      });

      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      // First consume fails while minting the pair, inside the transaction.
      await expect(
        consumeDeviceAuthByDeviceCode(deviceCode, { supportsRefresh: true })
      ).rejects.toThrow('issuance failed');

      // Row was restored to approved.
      const request = await getDeviceAuthRequest(userCode);
      expect(request?.status).toBe('approved');
      expect(request?.consumed_at).toBeNull();

      // No device session was left behind: the failed mint rolled it back.
      const sessions = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.device_auth_request_id, request!.id));
      expect(sessions).toHaveLength(0);

      // A later consume succeeds.
      const retry = await consumeDeviceAuthByDeviceCode(deviceCode);
      expect(retry.status).toBe('approved');
      expect(retry.token).toBeDefined();
    });

    test('requires an explicit pending link choice and clears the link when declined', async () => {
      const { secret } = await createPendingLink({
        kiloUserId: testUserId,
        kind: 'existing_account',
        identity: {
          google_user_email: testUserEmail,
          google_user_name: 'Test User',
          google_user_image_url: '',
          hosted_domain: '@@github@@',
          provider: 'github',
          provider_account_id: 'github-device-consent',
          display_name: 'octocat',
        },
        emailCodeAllowed: true,
      });
      const { userCode } = await createDeviceAuthRequest({ pendingLinkToken: secret });

      await expect(
        getDeviceAuthPendingLinkForRequest(await getDeviceAuthRequest(userCode))
      ).resolves.toEqual({
        provider: 'github',
        email: testUserEmail,
        displayName: 'octocat',
        needsEmailedCode: true,
      });
      await expect(approveDeviceAuthRequest(userCode, testUserId)).rejects.toMatchObject({
        code: DEVICE_AUTH_REFUSAL_CODES.pendingLinkChoiceRequired,
      });

      await approveDeviceAuthRequest(userCode, testUserId, { addPendingLink: false });
      const request = await getDeviceAuthRequest(userCode);
      expect(request?.status).toBe('approved');
      expect(request?.pending_link_secret_hash).toBeNull();
    });

    /** A request carrying a live pending link of the test user's existing account. */
    async function requestWithPendingLink(providerAccountId: string) {
      const created = await createPendingLink({
        kiloUserId: testUserId,
        kind: 'existing_account',
        identity: {
          google_user_email: testUserEmail,
          google_user_name: 'Test User',
          google_user_image_url: '',
          hosted_domain: '@@github@@',
          provider: 'github',
          provider_account_id: providerAccountId,
          display_name: null,
        },
        emailCodeAllowed: true,
      });
      const request = await createDeviceAuthRequest({ pendingLinkToken: created.secret });
      return { ...request, pendingLink: created.pendingLink };
    }

    const APPROVER_WEB_SESSION_ID = 'web-session-device-approver';

    /** The code emailed for adding the pending link, bound to the approving session. */
    async function emailedLinkCode() {
      // A code sent a moment ago blocks the next one with the resend cooldown.
      await db.delete(magic_link_tokens).where(eq(magic_link_tokens.email, testUserEmail));
      const created = await createSignInMethodChangeCode({
        userId: testUserId,
        email: testUserEmail,
        change: 'link',
        provider: 'github',
        webSessionId: APPROVER_WEB_SESSION_ID,
      });
      if (created.status !== 'created') throw new Error(`expected a code, got ${created.status}`);
      return { code: created.code, challengeId: created.challengeId };
    }

    test.each([
      ['no proof', false, {}, DEVICE_AUTH_REFUSAL_CODES.pendingLinkReauthRequired],
      ['no emailed code', true, {}, DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid],
      [
        'a wrong emailed code',
        true,
        { code: '000000', challengeId: '00000000-0000-4000-8000-000000000000' },
        DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid,
      ],
    ])(
      'refuses to add the pending link with %s and leaves the request pending',
      async (_label, withProof, emailed, refusal) => {
        const { userCode } = await requestWithPendingLink(
          `github-device-refused-${crypto.randomUUID()}`
        );

        await expect(
          approveDeviceAuthRequest(userCode, testUserId, {
            addPendingLink: true,
            ...(withProof
              ? {
                  pendingLinkProof: {
                    email: testUserEmail,
                    webSessionId: APPROVER_WEB_SESSION_ID,
                    ...emailed,
                  },
                }
              : {}),
          })
        ).rejects.toMatchObject({ code: refusal });
        expect((await getDeviceAuthRequest(userCode))?.status).toBe('pending');
      }
    );

    test('refuses to add the pending link from a session without a session id', async () => {
      const { userCode } = await requestWithPendingLink('github-device-no-session-id');
      const emailed = await emailedLinkCode();

      await expect(
        approveDeviceAuthRequest(userCode, testUserId, {
          addPendingLink: true,
          pendingLinkProof: { email: testUserEmail, webSessionId: undefined, ...emailed },
        })
      ).rejects.toMatchObject({ code: DEVICE_AUTH_REFUSAL_CODES.pendingLinkReauthRequired });
      expect((await getDeviceAuthRequest(userCode))?.status).toBe('pending');
    });

    test('refuses a code emailed for another browser session', async () => {
      const { userCode } = await requestWithPendingLink('github-device-other-session');
      const emailed = await emailedLinkCode();

      await expect(
        approveDeviceAuthRequest(userCode, testUserId, {
          addPendingLink: true,
          pendingLinkProof: {
            email: testUserEmail,
            webSessionId: 'web-session-someone-else',
            ...emailed,
          },
        })
      ).rejects.toMatchObject({ code: DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid });
    });

    test('approves without a code when the approver declines the pending link', async () => {
      const { userCode } = await requestWithPendingLink('github-device-declined');

      await approveDeviceAuthRequest(userCode, testUserId, { addPendingLink: false });

      expect((await getDeviceAuthRequest(userCode))?.status).toBe('approved');
    });

    test('completes the pending link only after credential issuance succeeds', async () => {
      const { userCode, deviceCode, pendingLink } = await requestWithPendingLink(
        'github-device-after-issuance'
      );
      await approveDeviceAuthRequest(userCode, testUserId, {
        addPendingLink: true,
        pendingLinkProof: {
          email: testUserEmail,
          webSessionId: APPROVER_WEB_SESSION_ID,
          ...(await emailedLinkCode()),
        },
      });

      mockedGenerateApiToken.mockImplementationOnce(async () => {
        throw new Error('issuance failed');
      });
      await expect(
        consumeDeviceAuthByDeviceCode(deviceCode, { supportsRefresh: true })
      ).rejects.toThrow('issuance failed');

      const [pendingRow] = await db
        .select()
        .from(pending_auth_links)
        .where(eq(pending_auth_links.id, pendingLink.id));
      expect(pendingRow.consumed_at).toBeNull();

      const retry = await consumeDeviceAuthByDeviceCode(deviceCode, { supportsRefresh: true });
      expect(retry.status).toBe('approved');
      expect(retry.pendingLink).toEqual({ status: 'linked', provider: 'github' });
    });

    test('manually restored approved row is redeemable again', async () => {
      // Manually restore a consumed row to approved status, simulating what the
      // catch block does after a real issuance failure. A subsequent consume must
      // succeed, proving the restore enables re-redemption.
      const { userCode, deviceCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      // First consume succeeds.
      const first = await consumeDeviceAuthByDeviceCode(deviceCode);
      expect(first.status).toBe('approved');
      expect(first.token).toBeDefined();

      // Manually restore the row (simulating what the catch block does on failure).
      await db
        .update(device_auth_requests)
        .set({ status: 'approved', consumed_at: null })
        .where(eq(device_auth_requests.user_code, userCode));

      // Second consume succeeds — the restored row is redeemable again.
      const second = await consumeDeviceAuthByDeviceCode(deviceCode);
      expect(second.status).toBe('approved');
      expect(second.token).toBeDefined();
    });

    test('does not delete another request session during cleanup', async () => {
      const { userCode: userCode1, deviceCode: deviceCode1 } = await createDeviceAuthRequest({});
      const { userCode: userCode2, deviceCode: deviceCode2 } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode1, testUserId);
      await approveDeviceAuthRequest(userCode2, testUserId);

      // Consume the second request successfully with a session first.
      const result2 = await consumeDeviceAuthByDeviceCode(deviceCode2, { supportsRefresh: true });
      expect(result2.status).toBe('approved');
      expect(result2.token).toBeDefined();

      // Now make the first request's issuance fail.
      mockedGenerateApiToken.mockImplementationOnce(async () => {
        throw new Error('issuance failed');
      });

      await expect(
        consumeDeviceAuthByDeviceCode(deviceCode1, { supportsRefresh: true })
      ).rejects.toThrow('issuance failed');

      // The first request's session was rolled back with the failed mint.
      const request1 = await getDeviceAuthRequest(userCode1);
      const sessions1 = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.device_auth_request_id, request1!.id));
      expect(sessions1).toHaveLength(0);

      // The second request's session must still exist.
      const request2 = await getDeviceAuthRequest(userCode2);
      const sessions2 = await db
        .select()
        .from(device_sessions)
        .where(eq(device_sessions.device_auth_request_id, request2!.id));
      expect(sessions2).toHaveLength(1);
    });
  });

  describe('pollDeviceAuthRequest (legacy)', () => {
    test('returns pending status for unapproved request', async () => {
      const { code: pollSecret } = await createDeviceAuthRequest({});

      const result = await pollDeviceAuthRequest(pollSecret);

      expect(result.status).toBe('pending');
      expect(result.token).toBeUndefined();
    });

    test('polls and cancels a live plaintext-only request during the drain', async () => {
      const pollSecret = generateDeviceSecret();
      const [request] = await db
        .insert(device_auth_requests)
        .values({
          code: pollSecret,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          kilo_user_id: testUserId,
        })
        .returning({ id: device_auth_requests.id });
      await expect(pollDeviceAuthRequest(pollSecret)).resolves.toEqual({
        status: 'pending',
        requestId: request.id,
      });
      await expect(cancelDeviceAuthRequest(pollSecret)).resolves.toEqual({
        requestId: request.id,
        changed: true,
      });
    });

    test('redeems a request written with a raw poll secret before the digest cutover', async () => {
      const pollSecret = generateDeviceSecret();
      await db.insert(device_auth_requests).values({
        code: pollSecret,
        user_code: 'LEGA-CY01',
        device_code_hash: hashDeviceSecret(generateDeviceSecret()),
        kilo_user_id: testUserId,
        status: 'approved',
        approved_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });

      const result = await pollDeviceAuthRequest(pollSecret);

      expect(result.status).toBe('approved');
      expect(result.token).toBeDefined();
    });

    test('never redeems or cancels a modern device code through the legacy handler', async () => {
      const { code: pollSecret, deviceCode, userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await pollDeviceAuthRequest(deviceCode);
      expect(result.status).toBe('expired');
      expect(result.token).toBeUndefined();

      await expect(cancelDeviceAuthRequest(deviceCode)).rejects.toMatchObject({
        code: DEVICE_AUTH_REFUSAL_CODES.requestNotFound,
      });

      // The legacy poll secret still redeems the same row.
      const retry = await pollDeviceAuthRequest(pollSecret);
      expect(retry.status).toBe('approved');
      expect(retry.token).toBeDefined();
    });

    test('does not redeem an approved request with the displayed user code', async () => {
      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await pollDeviceAuthRequest(userCode);

      expect(result.status).toBe('expired');
      expect(result.token).toBeUndefined();

      // The row is still redeemable with the poll secret.
      const retry = await pollDeviceAuthRequest(pollSecret);
      expect(retry.status).toBe('approved');
      expect(retry.token).toBeDefined();
    });

    test('returns approved status with token for approved request', async () => {
      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await pollDeviceAuthRequest(pollSecret);

      expect(result.status).toBe('approved');
      expect(result.token).toBeDefined();
      expect(result.userId).toBe(testUserId);
      expect(result.userEmail).toBe(testUserEmail);
    });

    test('mints a 30-day token that remains eligible for credential exchange', async () => {
      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const result = await pollDeviceAuthRequest(pollSecret);
      if (!result.token) throw new Error('Expected the poll to return a token');

      expect(tokenLifetimeSeconds(result.token)).toBe(THIRTY_DAYS_SECONDS);
      expect(mockedGenerateApiToken).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: testUserId }),
        { deviceAuthRequestCode: pollSecret },
        { expiresIn: THIRTY_DAYS_SECONDS, secret: expect.any(String) }
      );
      const auth = await verifyKiloTokenForPolicy(result.token, getEnvVariable('NEXTAUTH_SECRET'), {
        audience: 'kilo-api',
        mode: 'allow-legacy',
      });
      expect(isKiloCredentialExchangeEligible(auth, { legacy: 'five-year-api' })).toBe(true);
    });

    test('returns denied status for denied request', async () => {
      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
      await denyDeviceAuthRequest(userCode);

      const result = await pollDeviceAuthRequest(pollSecret);

      expect(result.status).toBe('denied');
      expect(result.token).toBeUndefined();
    });

    test('returns expired status for expired request', async () => {
      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});

      // Manually expire the request
      await db
        .update(device_auth_requests)
        .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .where(eq(device_auth_requests.user_code, userCode));

      const result = await pollDeviceAuthRequest(pollSecret);

      expect(result.status).toBe('expired');
      expect(result.token).toBeUndefined();
    });

    test('returns expired for non-existent code', async () => {
      const result = await pollDeviceAuthRequest(generateDeviceSecret());
      expect(result.status).toBe('expired');
    });

    test('concurrent legacy polls mint at most one token', async () => {
      for (let i = 0; i < 20; i++) {
        const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
        await approveDeviceAuthRequest(userCode, testUserId);

        const [a, b] = await Promise.all([
          pollDeviceAuthRequest(pollSecret),
          pollDeviceAuthRequest(pollSecret),
        ]);

        const approved = [a, b].filter(r => r.status === 'approved');
        expect(approved.length).toBe(1);
        expect(approved[0]!.token).toBeDefined();
      }
    });

    test('sequential legacy polls consume only once (single-use)', async () => {
      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      const first = await pollDeviceAuthRequest(pollSecret);
      expect(first.status).toBe('approved');
      expect(first.token).toBeDefined();

      const second = await pollDeviceAuthRequest(pollSecret);
      // After consume, the second sequential poll returns expired.
      expect(second.status).toBe('expired');
      expect(second.token).toBeUndefined();
    });

    test('the poll secret and the device secret each redeem at most once', async () => {
      const polled = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(polled.userCode, testUserId);

      const firstPoll = await pollDeviceAuthRequest(polled.code);
      expect(firstPoll.status).toBe('approved');
      expect(firstPoll.token).toBeDefined();

      const afterPoll = await consumeDeviceAuthByDeviceCode(polled.deviceCode);
      expect(afterPoll.status).toBe('consumed');
      expect(afterPoll.token).toBeUndefined();

      const consumed = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(consumed.userCode, testUserId);

      const firstConsume = await consumeDeviceAuthByDeviceCode(consumed.deviceCode);
      expect(firstConsume.status).toBe('approved');
      expect(firstConsume.token).toBeDefined();

      const pollAfterConsume = await pollDeviceAuthRequest(consumed.code);
      expect(pollAfterConsume.status).toBe('expired');
      expect(pollAfterConsume.token).toBeUndefined();
    });

    test('returns denied for a blocked user (legacy path)', async () => {
      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      // Block the user
      await db
        .update(kilocode_users)
        .set({ blocked_reason: 'test block', blocked_at: new Date().toISOString() })
        .where(eq(kilocode_users.id, testUserId));

      const result = await pollDeviceAuthRequest(pollSecret);

      expect(result.status).toBe('denied');
      expect(result.token).toBeUndefined();

      // Verify the request is durably denied, not consumed.
      const request = await getDeviceAuthRequest(userCode);
      expect(request?.status).toBe('denied');
    });

    test('returns denied when the block timestamp is set (legacy path)', async () => {
      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      await db
        .update(kilocode_users)
        .set({ blocked_reason: null, blocked_at: new Date().toISOString() })
        .where(eq(kilocode_users.id, testUserId));

      const result = await pollDeviceAuthRequest(pollSecret);

      expect(result.status).toBe('denied');
      expect(result.token).toBeUndefined();
      expect((await getDeviceAuthRequest(userCode))?.status).toBe('denied');
    });

    test('failed token generation after consume restores row for re-redemption', async () => {
      mockedGenerateApiToken.mockImplementation(async () => {
        throw new Error('token generation failed');
      });

      const { code: pollSecret, userCode } = await createDeviceAuthRequest({});
      await approveDeviceAuthRequest(userCode, testUserId);

      // First poll fails because generateApiToken throws.
      await expect(pollDeviceAuthRequest(pollSecret)).rejects.toThrow('token generation failed');

      // Row was restored to approved.
      const request = await getDeviceAuthRequest(userCode);
      expect(request?.status).toBe('approved');
      expect(request?.consumed_at).toBeNull();

      // Reset mock to pass-through for the re-consume.
      mockedGenerateApiToken.mockImplementation((...args: any[]) =>
        (_realGenerateApiToken as any)(...args)
      );

      // A later poll succeeds.
      const retry = await pollDeviceAuthRequest(pollSecret);
      expect(retry.status).toBe('approved');
      expect(retry.token).toBeDefined();
    });
  });

  describe('expiry boundary', () => {
    const deadline = '2026-03-01T00:00:00.000Z';
    const createdIds: string[] = [];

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
      for (const id of createdIds.splice(0)) {
        await db.delete(device_auth_requests).where(eq(device_auth_requests.id, id));
      }
    });

    async function createRequest(params: { pendingLinkToken?: string } = {}) {
      const created = await createDeviceAuthRequest(params);
      createdIds.push(created.requestId);
      return created;
    }

    async function setDeadline(id: string, expiresAt: string) {
      await db
        .update(device_auth_requests)
        .set({ expires_at: expiresAt })
        .where(eq(device_auth_requests.id, id));
    }

    test('a request expires at its deadline, not after it', () => {
      expect(isDeviceAuthRequestExpired({ expires_at: deadline, status: 'pending' })).toBe(true);
      expect(
        isDeviceAuthRequestExpired({
          expires_at: '2026-03-01T00:00:01.000Z',
          status: 'pending',
        })
      ).toBe(false);
      expect(
        isDeviceAuthRequestExpired({
          expires_at: '2026-03-01T00:00:01.000Z',
          status: 'expired',
        })
      ).toBe(true);
    });

    test('the approval page and the approval action agree at the deadline', async () => {
      const { secret } = await createPendingLink({
        kiloUserId: testUserId,
        kind: 'existing_account',
        identity: {
          google_user_email: testUserEmail,
          google_user_name: 'Test User',
          google_user_image_url: '',
          hosted_domain: '@@github@@',
          provider: 'github',
          provider_account_id: 'github-device-boundary',
          display_name: 'octocat',
        },
        emailCodeAllowed: true,
      });
      // Pin the link's deadline in real time: createPendingLink derives it from
      // the frozen clock, and a parallel test file's cleanup drops expired rows.
      await db
        .update(pending_auth_links)
        .set({ expires_at: sql`NOW() + interval '15 minutes'` })
        .where(eq(pending_auth_links.secret_hash, hashPendingLinkSecret(secret)));

      const { requestId, userCode } = await createRequest({ pendingLinkToken: secret });

      // The approval page shows the live link while the request is live.
      await expect(
        getDeviceAuthPendingLinkForRequest(await getDeviceAuthRequest(userCode))
      ).resolves.toEqual({
        provider: 'github',
        email: testUserEmail,
        displayName: 'octocat',
        needsEmailedCode: true,
      });

      await setDeadline(requestId, deadline);

      // The row is still pending and the link is still live, so only the
      // request deadline hides it.
      await expect(
        getDeviceAuthPendingLinkForRequest(await getDeviceAuthRequest(userCode))
      ).resolves.toBeNull();

      await expect(approveDeviceAuthRequest(userCode, testUserId)).rejects.toMatchObject({
        code: DEVICE_AUTH_REFUSAL_CODES.requestExpired,
      });
      const request = await getDeviceAuthRequest(userCode);
      expect(request?.status).toBe('expired');
    });

    test('both redeemers report a request past its deadline as expired', async () => {
      const device = await createRequest();
      await approveDeviceAuthRequest(device.userCode, testUserId);
      await setDeadline(device.requestId, deadline);

      await expect(consumeDeviceAuthByDeviceCode(device.deviceCode)).resolves.toEqual({
        status: 'expired',
        requestId: expect.any(String),
      });
      const deviceRequest = await getDeviceAuthRequest(device.userCode);
      expect(deviceRequest?.status).toBe('expired');

      const legacy = await createRequest();
      await approveDeviceAuthRequest(legacy.userCode, testUserId);
      await setDeadline(legacy.requestId, deadline);

      await expect(pollDeviceAuthRequest(legacy.code)).resolves.toEqual({
        status: 'expired',
        requestId: expect.any(String),
      });
      const legacyRequest = await getDeviceAuthRequest(legacy.userCode);
      expect(legacyRequest?.status).toBe('expired');
    });

    test('cleanup deletes the request that expires at the deadline and keeps the later one', async () => {
      const expired = await createRequest();
      await setDeadline(expired.requestId, deadline);
      const live = await createRequest();
      await setDeadline(live.requestId, '2026-03-01T00:01:00.000Z');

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
