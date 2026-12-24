import { randomUUID } from 'node:crypto';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_campaigns,
  credit_transactions,
  kilocode_users,
  stytch_fingerprints,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import type * as Stytch from 'stytch';
import type { FraudFingerprintLookupResponse } from 'stytch';
import { Client } from 'stytch';
import { OPENCLAW_SECURITY_ADVISOR_BONUS_EXPIRY_HRS } from '@kilocode/web-shared/lib/constants';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { captureException } from '@sentry/nextjs';

import {
  saveFingerprints,
  isKnownFingerprintOfOtherUser,
  getStoredFingerprint,
  getStytchStatus,
  handleSignupPromotion,
  emailLocalPartHasTooManyDigits,
} from '@/lib/stytch';

const mockPostHogCapture = jest.fn();

jest.mock('stytch', () => ({
  ...jest.requireActual<Record<string, unknown>>('stytch'),
  Client: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: () => ({
    debug: jest.fn(),
    capture: (...args: unknown[]) => mockPostHogCapture(...args),
  }),
}));

beforeEach(async () => {
  jest.clearAllMocks();
  // Clean up any existing fingerprint data before each test
  // eslint-disable-next-line drizzle/enforce-delete-with-where
  await db.delete(stytch_fingerprints);
});

describe('getStytchStatus credentials', () => {
  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    jest.restoreAllMocks();
  });

  test.each(['blank', 'denied'])('does not fall back for a %s selected secret', async failure => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      STYTCH_PROJECT_SECRET: 'legacy-fixture',
    });
    const read = jest.fn(async (_name: string, _fallback: string) => {
      if (failure === 'denied') throw new Error('private reader detail');
      return '  ';
    });
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));
    const user = await insertTestUser();

    await expect(
      getStytchStatus({ ...user, has_validation_stytch: null }, 'test-telemetry-id', new Headers())
    ).rejects.toThrow(/^Stytch credential unavailable$/);
    expect(read).toHaveBeenCalledWith('STYTCH_PROJECT_SECRET', '');
    expect(Client).not.toHaveBeenCalled();
  });
});

function createMockFingerprintData(): FraudFingerprintLookupResponse {
  return {
    status_code: 200,
    request_id: 'test-request-id',
    telemetry_id: 'test-telemetry-id',
    created_at: '2024-01-01T00:00:00Z',
    expires_at: '2024-01-02T00:00:00Z',
    external_metadata: {},
    verdict: {
      action: 'ALLOW',
      detected_device_type: 'desktop',
      is_authentic_device: true,
      reasons: [],
      verdict_reason_overrides: [],
    },
    fingerprints: {
      visitor_fingerprint: 'visitor-fp-123',
      browser_fingerprint: 'browser-fp-123',
      browser_id: 'browser-id-123',
      hardware_fingerprint: 'hardware-fp-123',
      network_fingerprint: 'network-fp-123',
      visitor_id: 'visitor-id-123',
    },
  };
}

async function waitForUngrantedLockWaiters(expected: number, stop = () => false): Promise<void> {
  for (let attempt = 0; attempt < 500 && !stop(); attempt++) {
    const { rows } = await db.execute<{ waiting: number }>(
      sql`SELECT count(DISTINCT locks.pid)::int AS waiting
        FROM pg_locks locks
        JOIN pg_stat_activity activity ON activity.pid = locks.pid
        WHERE NOT locks.granted AND activity.datname = current_database()`
    );
    if ((rows[0]?.waiting ?? 0) >= expected) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!stop()) throw new Error(`Expected ${expected} lock waiters`);
}

// Helper function to create mock headers
function createMockHeaders(): Headers {
  const headers = new Headers();
  headers.set('x-forwarded-for', '192.168.1.1');
  headers.set('x-vercel-ip-city', 'San Francisco');
  headers.set('x-vercel-ip-country', 'US');
  headers.set('x-vercel-ip-latitude', '37.7749');
  headers.set('x-vercel-ip-longitude', '-122.4194');
  headers.set('x-vercel-ja4-digest', 'ja4-digest-123');
  headers.set('user-agent', 'Mozilla/5.0 Test Browser');
  return headers;
}

describe('Stytch Fingerprint Functions', () => {
  describe('getStoredFingerprint', () => {
    test('should return null when no fingerprint exists for user', async () => {
      const user = await insertTestUser();
      const result = await getStoredFingerprint(user.id);
      expect(result).toBeUndefined();
    });

    test('should return fingerprint when it exists for user', async () => {
      const user = await insertTestUser();
      await saveFingerprints(user, createMockFingerprintData(), createMockHeaders());
      const result = await getStoredFingerprint(user.id);

      expect(result).toBeDefined();
      expect(result?.kilo_user_id).toBe(user.id);
      expect(result?.visitor_fingerprint).toBe('visitor-fp-123');
    });
  });

  describe('isKnownFingerprintOfOtherUser', () => {
    test('should return false when fingerprint does not exist', async () => {
      const user = await insertTestUser();
      const result = await isKnownFingerprintOfOtherUser(user.id, 'non-existent-fp');
      expect(result).toBe(false);
    });

    test('should return false when fingerprint belongs only to the same user', async () => {
      const user = await insertTestUser();
      await saveFingerprints(user, createMockFingerprintData(), createMockHeaders());
      const result = await isKnownFingerprintOfOtherUser(user.id, 'visitor-fp-123');

      expect(result).toBe(false);
    });

    test('should return true when fingerprint belongs to other users', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();
      await saveFingerprints(user1, createMockFingerprintData(), createMockHeaders());
      const result = await isKnownFingerprintOfOtherUser(user2.id, 'visitor-fp-123');

      expect(result).toBe(true);
    });

    test('should return true when fingerprint belongs to both current user and other users', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();
      const fingerprintData = createMockFingerprintData();
      const headers = createMockHeaders();

      await saveFingerprints(user1, fingerprintData, headers);
      await saveFingerprints(user2, fingerprintData, headers);

      const result = await isKnownFingerprintOfOtherUser(user1.id, 'visitor-fp-123');

      expect(result).toBe(true);
    });
  });

  describe('saveFingerprints', () => {
    test('should save fingerprint data correctly', async () => {
      const user = await insertTestUser({ google_user_email: 'fp-save-test@example.com' });
      const fingerprintData = createMockFingerprintData();
      const headers = createMockHeaders();

      const result = await saveFingerprints(user, fingerprintData, headers);

      expect(result.kilo_free_tier_allowed).toBe(true);

      // Verify data was saved to database
      const savedFingerprint = await db.query.stytch_fingerprints.findFirst({
        where: eq(stytch_fingerprints.kilo_user_id, user.id),
      });

      expect(savedFingerprint).toBeDefined();
      expect(savedFingerprint?.kilo_user_id).toBe(user.id);
      expect(savedFingerprint?.visitor_fingerprint).toBe('visitor-fp-123');
      expect(savedFingerprint?.verdict_action).toBe('ALLOW');
      expect(savedFingerprint?.is_authentic_device).toBe(true);
      expect(savedFingerprint?.kilo_free_tier_allowed).toBe(true);
      expect(savedFingerprint?.http_x_forwarded_for).toBe('192.168.1.1');
      expect(savedFingerprint?.http_x_vercel_ip_city).toBe('San Francisco');
    });

    test('should set kilo_free_tier_allowed to false when verdict is not ALLOW', async () => {
      const user = await insertTestUser();
      const fingerprintData = {
        ...createMockFingerprintData(),
        verdict: {
          action: 'BLOCK',
          detected_device_type: 'desktop',
          is_authentic_device: false,
          reasons: ['suspicious_activity'],
          verdict_reason_overrides: [],
        },
      };
      const headers = createMockHeaders();

      const result = await saveFingerprints(user, fingerprintData, headers);

      expect(result.kilo_free_tier_allowed).toBe(false);

      const savedFingerprint = await db.query.stytch_fingerprints.findFirst({
        where: eq(stytch_fingerprints.kilo_user_id, user.id),
      });

      expect(savedFingerprint?.kilo_free_tier_allowed).toBe(false);
    });

    test('should set kilo_free_tier_allowed to false when fingerprint belongs to other user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();
      const fingerprintData = createMockFingerprintData();
      const headers = createMockHeaders();

      await saveFingerprints(user1, fingerprintData, headers);
      const result = await saveFingerprints(user2, fingerprintData, headers);

      expect(result.kilo_free_tier_allowed).toBe(false);

      const savedFingerprint = await db.query.stytch_fingerprints.findFirst({
        where: eq(stytch_fingerprints.kilo_user_id, user2.id),
      });

      expect(savedFingerprint?.kilo_free_tier_allowed).toBe(false);
    });

    test('should not grant any credits when validation passes without a signupSource', async () => {
      const user = await insertTestUser({ google_user_email: 'fp-credits-test@example.com' });
      const fingerprintData = createMockFingerprintData();
      const headers = createMockHeaders();

      const { kilo_free_tier_allowed } = await saveFingerprints(user, fingerprintData, headers);
      expect(kilo_free_tier_allowed).toBe(true);

      await handleSignupPromotion(user, kilo_free_tier_allowed);

      const creditTransaction = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });

      expect(creditTransaction).toBeUndefined();
    });

    test('should set kilo_free_tier_allowed to false when email local part has too many digits', async () => {
      const user = await insertTestUser({ google_user_email: 'user12345@example.com' });
      const fingerprintData = createMockFingerprintData();
      const headers = createMockHeaders();

      const result = await saveFingerprints(user, fingerprintData, headers);

      expect(result.kilo_free_tier_allowed).toBe(false);
    });

    test('should autoban user when verdict is BLOCK with SMART_RATE_LIMIT_BANNED reason', async () => {
      const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });
      const fingerprintData = {
        ...createMockFingerprintData(),
        verdict: {
          action: 'BLOCK',
          detected_device_type: 'desktop',
          is_authentic_device: false,
          reasons: ['SMART_RATE_LIMIT_BANNED'],
          verdict_reason_overrides: [],
        },
      };

      await saveFingerprints(user, fingerprintData, createMockHeaders());

      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
        columns: { blocked_reason: true, api_token_pepper: true },
      });
      expect(updatedUser?.blocked_reason).toBe('autoban: stytch SMART_RATE_LIMIT_BANNED');
      // Blocking rotates the pepper so existing API tokens are revoked everywhere.
      expect(updatedUser?.api_token_pepper).toEqual(expect.any(String));
      expect(updatedUser?.api_token_pepper).not.toBe('initial-pepper');
    });

    test('should not overwrite existing blocked_reason when autobanning', async () => {
      const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });
      await db
        .update(kilocode_users)
        .set({ blocked_reason: 'already blocked' })
        .where(eq(kilocode_users.id, user.id));

      const fingerprintData = {
        ...createMockFingerprintData(),
        verdict: {
          action: 'BLOCK',
          detected_device_type: 'desktop',
          is_authentic_device: false,
          reasons: ['SMART_RATE_LIMIT_BANNED'],
          verdict_reason_overrides: [],
        },
      };

      await saveFingerprints(user, fingerprintData, createMockHeaders());

      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
        columns: { blocked_reason: true, api_token_pepper: true },
      });
      expect(updatedUser?.blocked_reason).toBe('already blocked');
      // Already-blocked users are left untouched, including their pepper.
      expect(updatedUser?.api_token_pepper).toBe('initial-pepper');
    });

    test('should not autoban when verdict is BLOCK without SMART_RATE_LIMIT_BANNED reason', async () => {
      const user = await insertTestUser();
      const fingerprintData = {
        ...createMockFingerprintData(),
        verdict: {
          action: 'BLOCK',
          detected_device_type: 'desktop',
          is_authentic_device: false,
          reasons: ['suspicious_activity'],
          verdict_reason_overrides: [],
        },
      };

      await saveFingerprints(user, fingerprintData, createMockHeaders());

      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
        columns: { blocked_reason: true },
      });
      expect(updatedUser?.blocked_reason).toBeNull();
    });
  });

  describe('emailLocalPartHasTooManyDigits', () => {
    test('should return false for emails with 3 or fewer digits', () => {
      expect(emailLocalPartHasTooManyDigits('alice@example.com')).toBe(false);
      expect(emailLocalPartHasTooManyDigits('user1@example.com')).toBe(false);
      expect(emailLocalPartHasTooManyDigits('test12@example.com')).toBe(false);
      expect(emailLocalPartHasTooManyDigits('a1b2c3@example.com')).toBe(false);
    });

    test('should return true for emails with more than 3 digits', () => {
      expect(emailLocalPartHasTooManyDigits('user1234@example.com')).toBe(true);
      expect(emailLocalPartHasTooManyDigits('test123456789@example.com')).toBe(true);
      expect(emailLocalPartHasTooManyDigits('a1b2c3d4@example.com')).toBe(true);
    });

    test('should only count digits in the local part, not the domain', () => {
      expect(emailLocalPartHasTooManyDigits('alice@example123456.com')).toBe(false);
    });
  });

  describe('handleSignupPromotion with signupSource', () => {
    test('grants openclaw-security-advisor bonus when passed + source matches', async () => {
      const user = await insertTestUser({
        google_user_email: 'osa-bonus-pass@example.com',
      });

      await handleSignupPromotion(user, true, { kind: 'openclaw-security-advisor' });

      const grants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });

      const byCategory = new Map(grants.map(g => [g.credit_category, g]));
      // The automatic welcome credit was removed; only the source-specific
      // bonus should be granted.
      expect(byCategory.has('automatic-welcome-credits')).toBe(false);

      const bonus = byCategory.get('openclaw-security-advisor-signup-bonus');
      expect(bonus?.amount_microdollars).toBe(7_130_000);

      if (!bonus?.expiry_date) throw new Error('bonus.expiry_date should be set');
      const expiryMs = new Date(bonus.expiry_date).getTime();
      const expectedMs = Date.now() + OPENCLAW_SECURITY_ADVISOR_BONUS_EXPIRY_HRS * 60 * 60 * 1000;
      // Loose ±2 minute window — test DB inserts + clock drift
      expect(Math.abs(expiryMs - expectedMs)).toBeLessThan(2 * 60 * 1000);
    });

    test('grants nothing when signupSource is null', async () => {
      const user = await insertTestUser({
        google_user_email: 'osa-bonus-nosource@example.com',
      });

      await handleSignupPromotion(user, true, null);

      const grants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });

      expect(grants).toHaveLength(0);
    });

    test('grants nothing when Stytch validation fails even with source set', async () => {
      const user = await insertTestUser({
        google_user_email: 'osa-bonus-stytchfail@example.com',
      });

      await handleSignupPromotion(user, false, { kind: 'openclaw-security-advisor' });

      const grants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });

      expect(grants).toHaveLength(0);
    });

    test('bonus grant is idempotent: repeat call inserts no additional row', async () => {
      const user = await insertTestUser({
        google_user_email: 'osa-bonus-idempotent@example.com',
      });

      await handleSignupPromotion(user, true, { kind: 'openclaw-security-advisor' });
      await handleSignupPromotion(user, true, { kind: 'openclaw-security-advisor' });

      const bonusRows = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });

      const bonusOnly = bonusRows.filter(
        g => g.credit_category === 'openclaw-security-advisor-signup-bonus'
      );
      expect(bonusOnly).toHaveLength(1);
    });
  });

  describe('handleSignupPromotion with credit-campaign signupSource', () => {
    // Each test uses a unique slug so the shared test DB state doesn't
    // require a cleanup hook, and the (kilo_user_id, credit_category)
    // idempotency guard never crosses tests.
    async function insertCampaign(input: {
      slug: string;
      amount_microdollars: number;
      credit_expiry_hours?: number | null;
      campaign_ends_at?: string | null;
      total_redemptions_allowed?: number;
      active?: boolean;
    }) {
      const [row] = await db
        .insert(credit_campaigns)
        .values({
          slug: input.slug,
          credit_category: `c-${input.slug}`,
          amount_microdollars: input.amount_microdollars,
          credit_expiry_hours: input.credit_expiry_hours ?? null,
          campaign_ends_at: input.campaign_ends_at ?? null,
          // Default high cap so tests that don't pin this don't hit the
          // "capped" branch. The one test that exercises cap behavior
          // passes its own value (typically 1).
          total_redemptions_allowed: input.total_redemptions_allowed ?? 10_000,
          active: input.active ?? true,
          description: `test campaign ${input.slug}`,
          created_by_kilo_user_id: 'test-admin',
        })
        .returning();
      return row;
    }

    test('grants only the campaign bonus when campaign is active', async () => {
      const slug = `cc-active-${Date.now()}`;
      await insertCampaign({ slug, amount_microdollars: 5_000_000, credit_expiry_hours: 48 });
      const user = await insertTestUser({
        google_user_email: `${slug}@example.com`,
      });

      await handleSignupPromotion(user, true, { kind: 'credit-campaign', slug });

      const grants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });
      const byCategory = new Map(grants.map(g => [g.credit_category, g]));
      // The automatic welcome credit was removed; only the campaign bonus
      // should be granted.
      expect(byCategory.has('automatic-welcome-credits')).toBe(false);

      const campaignGrant = byCategory.get(`c-${slug}`);
      expect(campaignGrant?.amount_microdollars).toBe(5_000_000);

      if (!campaignGrant?.expiry_date) throw new Error('expiry_date should be set');
      const expiryMs = new Date(campaignGrant.expiry_date).getTime();
      const expectedMs = Date.now() + 48 * 60 * 60 * 1000;
      expect(Math.abs(expiryMs - expectedMs)).toBeLessThan(2 * 60 * 1000);
    });

    test('grants nothing when campaign slug is not in DB', async () => {
      const user = await insertTestUser({
        google_user_email: `cc-missing-${Date.now()}@example.com`,
      });

      await handleSignupPromotion(user, true, {
        kind: 'credit-campaign',
        slug: `never-created-${Date.now()}`,
      });

      const grants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });
      expect(grants).toHaveLength(0);
    });

    test('grants nothing when campaign is inactive', async () => {
      const slug = `cc-inactive-${Date.now()}`;
      await insertCampaign({ slug, amount_microdollars: 5_000_000, active: false });
      const user = await insertTestUser({
        google_user_email: `${slug}@example.com`,
      });

      await handleSignupPromotion(user, true, { kind: 'credit-campaign', slug });

      const grants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });
      expect(grants).toHaveLength(0);
    });

    test('grants nothing when campaign end date has passed', async () => {
      const slug = `cc-ended-${Date.now()}`;
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      await insertCampaign({
        slug,
        amount_microdollars: 5_000_000,
        campaign_ends_at: yesterday,
      });
      const user = await insertTestUser({
        google_user_email: `${slug}@example.com`,
      });

      await handleSignupPromotion(user, true, { kind: 'credit-campaign', slug });

      const grants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });
      expect(grants).toHaveLength(0);
    });

    test('grants nothing when redemption cap is reached', async () => {
      const slug = `cc-capped-${Date.now()}`;
      await insertCampaign({
        slug,
        amount_microdollars: 5_000_000,
        total_redemptions_allowed: 1,
      });

      const firstUser = await insertTestUser({
        google_user_email: `${slug}-first@example.com`,
      });
      await handleSignupPromotion(firstUser, true, { kind: 'credit-campaign', slug });

      const secondUser = await insertTestUser({
        google_user_email: `${slug}-second@example.com`,
      });
      await handleSignupPromotion(secondUser, true, { kind: 'credit-campaign', slug });

      const secondGrants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, secondUser.id),
      });
      expect(secondGrants).toHaveLength(0);
    });

    test('credit-campaign bonus is idempotent per user', async () => {
      const slug = `cc-idempotent-${Date.now()}`;
      await insertCampaign({ slug, amount_microdollars: 5_000_000 });
      const user = await insertTestUser({
        google_user_email: `${slug}@example.com`,
      });

      await handleSignupPromotion(user, true, { kind: 'credit-campaign', slug });
      await handleSignupPromotion(user, true, { kind: 'credit-campaign', slug });

      const rows = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });
      const campaignOnly = rows.filter(g => g.credit_category === `c-${slug}`);
      expect(campaignOnly).toHaveLength(1);
    });

    test('grants nothing when Stytch validation fails even with credit-campaign source', async () => {
      const slug = `cc-stytchfail-${Date.now()}`;
      await insertCampaign({ slug, amount_microdollars: 5_000_000 });
      const user = await insertTestUser({
        google_user_email: `${slug}@example.com`,
      });

      await handleSignupPromotion(user, false, { kind: 'credit-campaign', slug });

      const grants = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });
      expect(grants).toHaveLength(0);
    });
  });

  describe('Integration: saveFingerprints -> getStoredFingerprint -> isKnownFingerprintOfOtherUser', () => {
    test('should demonstrate complete workflow with multiple users', async () => {
      const user1 = await insertTestUser({ google_user_email: 'fp-workflow-alice@example.com' });
      const user2 = await insertTestUser({ google_user_email: 'fp-workflow-bob@example.com' });
      const user3 = await insertTestUser({ google_user_email: 'fp-workflow-carol@example.com' });
      const headers = createMockHeaders();

      const fingerprintData1 = {
        ...createMockFingerprintData(),
        fingerprints: {
          visitor_fingerprint: 'unique-fp-user1',
          browser_fingerprint: 'browser-fp-user1',
          browser_id: 'browser-id-user1',
          hardware_fingerprint: 'hardware-fp-user1',
          network_fingerprint: 'network-fp-user1',
          visitor_id: 'visitor-id-user1',
        },
      };

      const fingerprint_2_and_3 = {
        ...createMockFingerprintData(),
        fingerprints: {
          visitor_fingerprint: 'shared-fp-123',
          browser_fingerprint: 'shared-browser-fp',
          browser_id: 'shared-browser-id',
          hardware_fingerprint: 'shared-hardware-fp',
          network_fingerprint: 'shared-network-fp',
          visitor_id: 'shared-visitor-id',
        },
      };

      const result1 = await saveFingerprints(user1, fingerprintData1, headers);
      expect(result1.kilo_free_tier_allowed).toBe(true);

      const result2 = await saveFingerprints(user2, fingerprint_2_and_3, headers);
      expect(result2.kilo_free_tier_allowed).toBe(true);

      const result3 = await saveFingerprints(user3, fingerprint_2_and_3, headers);
      expect(result3.kilo_free_tier_allowed).toBe(false);

      const storedFp1 = await getStoredFingerprint(user1.id);
      const storedFp2 = await getStoredFingerprint(user2.id);
      const storedFp3 = await getStoredFingerprint(user3.id);

      expect(storedFp1?.visitor_fingerprint).toBe('unique-fp-user1');
      expect(storedFp2?.visitor_fingerprint).toBe('shared-fp-123');
      expect(storedFp3?.visitor_fingerprint).toBe('shared-fp-123');

      expect(await isKnownFingerprintOfOtherUser(user1.id, 'unique-fp-user1')).toBe(false); // Unique fingerprint
      expect(await isKnownFingerprintOfOtherUser(user2.id, 'shared-fp-123')).toBe(true); // Shared with user3
      expect(await isKnownFingerprintOfOtherUser(user3.id, 'shared-fp-123')).toBe(true); // Shared with user2
    });

    test('should handle edge case where user saves multiple different fingerprints', async () => {
      const user = await insertTestUser();
      const headers = createMockHeaders();

      const fingerprint1 = {
        ...createMockFingerprintData(),
        fingerprints: {
          visitor_fingerprint: 'fp1-for-user',
          browser_fingerprint: 'browser-fp1',
          browser_id: 'browser-id1',
          hardware_fingerprint: 'hardware-fp1',
          network_fingerprint: 'network-fp1',
          visitor_id: 'visitor-id1',
        },
      };

      const fingerprint2 = {
        ...createMockFingerprintData(),
        fingerprints: {
          visitor_fingerprint: 'fp2-for-user',
          browser_fingerprint: 'browser-fp2',
          browser_id: 'browser-id2',
          hardware_fingerprint: 'hardware-fp2',
          network_fingerprint: 'network-fp2',
          visitor_id: 'visitor-id2',
        },
      };

      await saveFingerprints(user, fingerprint1, headers);
      await saveFingerprints(user, fingerprint2, headers);

      const storedFp = await getStoredFingerprint(user.id);
      expect(storedFp).toBeDefined();
      expect(['fp1-for-user', 'fp2-for-user']).toContain(storedFp?.visitor_fingerprint);

      // Both fingerprints should not be considered as belonging to other users
      expect(await isKnownFingerprintOfOtherUser(user.id, 'fp1-for-user')).toBe(false);
      expect(await isKnownFingerprintOfOtherUser(user.id, 'fp2-for-user')).toBe(false);
    });
  });
});

describe('visitor fingerprint concurrency', () => {
  test('only one concurrent user sharing a visitor_fingerprint is allowed', async () => {
    const user1 = await insertTestUser({ google_user_email: 'concurrent-fp-user-1@example.com' });
    const user2 = await insertTestUser({ google_user_email: 'concurrent-fp-user-2@example.com' });
    const fingerprintData = createMockFingerprintData();
    const headers = createMockHeaders();
    const visitorFingerprint = fingerprintData.fingerprints.visitor_fingerprint;

    const suffix = randomUUID().replaceAll('-', '');
    const sequenceName = `stytch_fp_gate_seq_${suffix}`;
    const functionName = `stytch_fp_gate_fn_${suffix}`;
    const triggerName = `stytch_fp_gate_trigger_${suffix}`;
    const gateKey = `stytch-fp-test-gate:${suffix}`;

    let releaseGate: () => void = () => {};
    let signalGateHeld: () => void = () => {};
    let failGate: (error: unknown) => void = () => {};
    const gateReleased = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const gateHeld = new Promise<void>((resolve, reject) => {
      signalGateHeld = resolve;
      failGate = reject;
    });

    await db.execute(sql.raw(`CREATE SEQUENCE ${sequenceName}`));
    let gate: Promise<unknown> | undefined;
    let first: ReturnType<typeof saveFingerprints> | undefined;
    let second: ReturnType<typeof saveFingerprints> | undefined;
    try {
      // Delay only the first insert while its transaction is uncommitted, so a
      // concurrent save without per-fingerprint serialization can read no rows
      // and also grant free-tier access.
      await db.execute(
        sql.raw(
          `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ ` +
            `BEGIN ` +
            `IF nextval('${sequenceName}') = 1 THEN ` +
            `PERFORM pg_advisory_xact_lock(hashtextextended('${gateKey}', 0)); ` +
            `END IF; ` +
            `RETURN NEW; ` +
            `END; $$`
        )
      );
      await db.execute(
        sql.raw(
          `CREATE TRIGGER ${triggerName} BEFORE INSERT ON stytch_fingerprints ` +
            `FOR EACH ROW EXECUTE FUNCTION ${functionName}()`
        )
      );

      gate = db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${gateKey}, 0))`);
        signalGateHeld();
        await gateReleased;
      });
      void gate.catch(failGate);

      await gateHeld;

      first = saveFingerprints(user1, fingerprintData, headers);
      await waitForUngrantedLockWaiters(1);

      let secondSettled = false;
      second = saveFingerprints(user2, fingerprintData, headers).finally(() => {
        secondSettled = true;
      });

      // With the per-fingerprint lock, the second save blocks on it until the
      // first commits. Without the lock, the second save finishes instead.
      await waitForUngrantedLockWaiters(2, () => secondSettled);
      releaseGate();

      const results = await Promise.all([first, second]);

      expect(results.filter(result => result.kilo_free_tier_allowed)).toHaveLength(1);
      const persisted = await db.query.stytch_fingerprints.findMany({
        where: eq(stytch_fingerprints.visitor_fingerprint, visitorFingerprint),
      });
      expect(persisted).toHaveLength(2);
      expect(persisted.filter(row => row.kilo_free_tier_allowed)).toHaveLength(1);
    } finally {
      releaseGate();
      await Promise.allSettled([gate, first, second]);
      await db
        .execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON stytch_fingerprints`))
        .catch(() => undefined);
      await db
        .execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}() CASCADE`))
        .catch(() => undefined);
      await db.execute(sql.raw(`DROP SEQUENCE IF EXISTS ${sequenceName}`)).catch(() => undefined);
    }
  });
});

describe('first-validation atomicity', () => {
  test('only one concurrent saveFingerprints call transitions the user from null to non-null', async () => {
    const user = await insertTestUser({
      has_validation_stytch: null,
      google_user_email: 'occ-save@example.com',
    });
    const headers = createMockHeaders();

    const results = await Promise.all([
      saveFingerprints(user, createMockFingerprintData(), headers),
      saveFingerprints(user, createMockFingerprintData(), headers),
    ]);

    expect(results.filter(result => result.updatedValidation)).toHaveLength(1);
    const storedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
      columns: { has_validation_stytch: true },
    });
    expect(storedUser?.has_validation_stytch).toBe(true);
  });

  test('only one concurrent getStytchStatus call reports isFirstValidation', async () => {
    const secret = `test-secret-${Math.random()}`;
    const lookup = jest.fn(async () => createMockFingerprintData());
    jest.mocked(Client).mockImplementation(() => ({ fraud: { fingerprint: { lookup } } }) as never);
    installServerSecretRead(async () => secret);

    try {
      const user = await insertTestUser({
        has_validation_stytch: null,
        google_user_email: 'occ-status@example.com',
      });
      const headers = createMockHeaders();

      const results = await Promise.all([
        getStytchStatus(user, 'telemetry-1', headers),
        getStytchStatus(user, 'telemetry-2', headers),
      ]);

      expect(results.map(result => result.status)).toEqual([true, true]);
      expect(results.filter(result => result.isFirstValidation)).toHaveLength(1);
    } finally {
      jest.mocked(Client).mockReset();
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });

  test('returns persisted false status when validation update loses to a prior request', async () => {
    const secret = `test-secret-${Math.random()}`;
    const lookup = jest.fn(async () => createMockFingerprintData());
    jest.mocked(Client).mockImplementation(() => ({ fraud: { fingerprint: { lookup } } }) as never);
    installServerSecretRead(async () => secret);

    try {
      const user = await insertTestUser({
        has_validation_stytch: null,
        google_user_email: 'stale-false-status@example.com',
      });
      await db
        .update(kilocode_users)
        .set({ has_validation_stytch: false })
        .where(eq(kilocode_users.id, user.id));

      const result = await getStytchStatus(user, 'telemetry-stale', createMockHeaders());

      expect(result).toEqual({ status: false, isFirstValidation: false });
    } finally {
      jest.mocked(Client).mockReset();
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });

  test('returns persisted null status when validation update loses to a novel-card change', async () => {
    const secret = `test-secret-${Math.random()}`;
    const lookup = jest.fn(async () => createMockFingerprintData());
    jest.mocked(Client).mockImplementation(() => ({ fraud: { fingerprint: { lookup } } }) as never);
    installServerSecretRead(async () => secret);

    try {
      const user = await insertTestUser({
        has_validation_stytch: null,
        has_validation_novel_card_with_hold: false,
        google_user_email: 'stale-null-status@example.com',
      });
      await db
        .update(kilocode_users)
        .set({ has_validation_novel_card_with_hold: true })
        .where(eq(kilocode_users.id, user.id));

      const result = await getStytchStatus(user, 'telemetry-conflict', createMockHeaders());

      expect(result).toEqual({ status: null, isFirstValidation: false });
    } finally {
      jest.mocked(Client).mockReset();
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });
});

describe('privacy egress canaries', () => {
  const canaryMarkers = {
    email: 'CANARY_EMAIL_MARKER@example.test',
    ip: '203.0.113.254',
    city: 'CANARY_CITY_MARKER',
    country: 'CANARY_COUNTRY_MARKER',
    latitude: 'CANARY_LATITUDE_MARKER',
    longitude: 'CANARY_LONGITUDE_MARKER',
    userAgent: 'CANARY_USER_AGENT_MARKER',
    ja4: 'CANARY_JA4_MARKER',
    telemetryId: 'CANARY_TELEMETRY_ID_MARKER',
    requestId: 'CANARY_REQUEST_ID_MARKER',
    metadata: 'CANARY_METADATA_MARKER',
    visitorFingerprint: 'CANARY_VISITOR_FP_MARKER',
    browserFingerprint: 'CANARY_BROWSER_FP_MARKER',
    browserId: 'CANARY_BROWSER_ID_MARKER',
    hardwareFingerprint: 'CANARY_HARDWARE_FP_MARKER',
    networkFingerprint: 'CANARY_NETWORK_FP_MARKER',
    visitorId: 'CANARY_VISITOR_ID_MARKER',
  };

  const canaryValues = Object.values(canaryMarkers);

  function createCanaryFingerprintData(): FraudFingerprintLookupResponse {
    return {
      ...createMockFingerprintData(),
      request_id: canaryMarkers.requestId,
      telemetry_id: canaryMarkers.telemetryId,
      external_metadata: { external_id: canaryMarkers.metadata },
      fingerprints: {
        visitor_fingerprint: canaryMarkers.visitorFingerprint,
        browser_fingerprint: canaryMarkers.browserFingerprint,
        browser_id: canaryMarkers.browserId,
        hardware_fingerprint: canaryMarkers.hardwareFingerprint,
        network_fingerprint: canaryMarkers.networkFingerprint,
        visitor_id: canaryMarkers.visitorId,
      },
    };
  }

  function createCanaryHeaders(): Headers {
    const headers = new Headers();
    headers.set('x-forwarded-for', canaryMarkers.ip);
    headers.set('x-vercel-ip-city', canaryMarkers.city);
    headers.set('x-vercel-ip-country', canaryMarkers.country);
    headers.set('x-vercel-ip-latitude', canaryMarkers.latitude);
    headers.set('x-vercel-ip-longitude', canaryMarkers.longitude);
    headers.set('x-vercel-ja4-digest', canaryMarkers.ja4);
    headers.set('user-agent', canaryMarkers.userAgent);
    return headers;
  }

  function captureConsoleOutput(spies: Array<{ mock: { calls: unknown[][] } }>): string {
    return JSON.stringify(spies.map(spy => spy.mock.calls));
  }

  function expectNoCanaryValues(serialized: string): void {
    for (const marker of canaryValues) {
      expect(serialized).not.toContain(marker);
    }
  }

  test('redacts fingerprint metadata from console, Sentry, and PostHog', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'production' });

    try {
      const user1 = await insertTestUser({
        google_user_email: `${randomUUID()}-${canaryMarkers.email}`,
      });
      const user2 = await insertTestUser({
        google_user_email: `${randomUUID()}-second-canary@example.test`,
      });
      const fingerprintData = createCanaryFingerprintData();
      const headers = createCanaryHeaders();

      await saveFingerprints(user1, fingerprintData, headers);
      await saveFingerprints(user2, fingerprintData, headers);
      await expect(
        isKnownFingerprintOfOtherUser(user1.id, canaryMarkers.visitorFingerprint)
      ).resolves.toBe(true);

      const consoleOutput = captureConsoleOutput([logSpy, warnSpy, errorSpy, infoSpy]);
      const sentryOutput = JSON.stringify(jest.mocked(captureException).mock.calls);
      const posthogOutput = JSON.stringify(mockPostHogCapture.mock.calls);

      expectNoCanaryValues(consoleOutput);
      expectNoCanaryValues(sentryOutput);
      expectNoCanaryValues(posthogOutput);

      expect(mockPostHogCapture).toHaveBeenCalled();
      expect(posthogOutput).toContain('stytch_verdict_action');
      expect(posthogOutput).not.toContain('stytch_city');
      expect(posthogOutput).not.toContain('stytch_country');
      expect(posthogOutput).not.toContain('stytch_user_agent');
      expect(consoleOutput).toContain('verdict_action');
      expect(consoleOutput).toContain('ALLOW');
    } finally {
      jest.restoreAllMocks();
    }
  });

  test.each([
    { statusCode: 404, errorType: 'telemetry_id_not_found', level: 'info' },
    { statusCode: 500, errorType: 'internal_server_error', level: 'error' },
  ])(
    'sanitizes SDK lookup errors before Sentry capture ($statusCode $errorType)',
    async ({ statusCode, errorType, level }) => {
      const rawError = Object.assign(
        new Error(`${canaryMarkers.email} ${canaryMarkers.telemetryId} ${canaryMarkers.ip}`),
        { status_code: statusCode, error_type: errorType }
      );
      const lookup = jest.fn(async () => {
        throw rawError;
      });
      jest
        .mocked(Client)
        .mockImplementation(() => ({ fraud: { fingerprint: { lookup } } }) as never);
      installServerSecretRead(async () => `${randomUUID()}-test-secret`);

      try {
        const user = await insertTestUser({
          has_validation_stytch: null,
          google_user_email: `${randomUUID()}-${canaryMarkers.email}`,
        });

        const result = await getStytchStatus(
          user,
          canaryMarkers.telemetryId,
          createCanaryHeaders()
        );

        expect(result).toEqual({ status: null, isFirstValidation: false });
        expect(captureException).toHaveBeenCalledTimes(1);
        const [reportedError, context] = jest.mocked(captureException).mock.calls[0]!;
        expect(reportedError).not.toBe(rawError);
        expect(context).toEqual(
          expect.objectContaining({
            level,
            tags: expect.objectContaining({
              source: 'stytch_fingerprint_lookup',
              status_code: String(statusCode),
              error_type: errorType,
            }),
          })
        );
        const serialized = JSON.stringify({
          message: reportedError instanceof Error ? reportedError.message : String(reportedError),
          context,
        });
        expectNoCanaryValues(serialized);
      } finally {
        jest.mocked(Client).mockReset();
        jest.restoreAllMocks();
        globalThis.__kilocodeServerSecretRead = undefined;
      }
    }
  );

  test('sanitizes PostHog capture errors before Sentry capture', async () => {
    const rawError = Object.assign(new Error(`${canaryMarkers.email} ${canaryMarkers.userAgent}`), {
      status_code: 503,
      error_type: 'posthog_unavailable',
    });
    mockPostHogCapture.mockImplementationOnce(() => {
      throw rawError;
    });

    const user = await insertTestUser({
      google_user_email: `${randomUUID()}-${canaryMarkers.email}`,
    });
    await saveFingerprints(user, createCanaryFingerprintData(), createCanaryHeaders());

    expect(captureException).toHaveBeenCalledTimes(1);
    const [reportedError, context] = jest.mocked(captureException).mock.calls[0]!;
    expect(reportedError).not.toBe(rawError);
    const serialized = JSON.stringify({
      message: reportedError instanceof Error ? reportedError.message : String(reportedError),
      context,
    });
    expectNoCanaryValues(serialized);
    expect(context).toEqual(
      expect.objectContaining({
        tags: { source: 'posthog_capture_stytch_created_db' },
      })
    );
  });

  test('redacts dev-mode auto-approval emails from console logs', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'development' });
    const devEmail = `${randomUUID()}-canary.stytchpass@example.test`;

    try {
      const user = await insertTestUser({ google_user_email: devEmail });
      await saveFingerprints(user, createCanaryFingerprintData(), createCanaryHeaders());

      const serialized = captureConsoleOutput([logSpy]);
      expect(serialized).not.toContain(devEmail);
      expect(serialized).toContain('Auto-approving Stytch validation in dev mode');
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('redacts autoban emails from console logs', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'production' });

    try {
      const user = await insertTestUser({
        google_user_email: `${randomUUID()}-${canaryMarkers.email}`,
      });
      const fingerprintData = {
        ...createCanaryFingerprintData(),
        verdict: {
          action: 'BLOCK',
          detected_device_type: 'desktop',
          is_authentic_device: false,
          reasons: ['SMART_RATE_LIMIT_BANNED'],
          verdict_reason_overrides: [],
        },
      };

      await saveFingerprints(user, fingerprintData, createCanaryHeaders());

      const serialized = captureConsoleOutput([logSpy]);
      expectNoCanaryValues(serialized);
      expect(serialized).toContain('autobanned user for SMART_RATE_LIMIT_BANNED');
    } finally {
      jest.restoreAllMocks();
    }
  });
});

describe('stytch SDK boundary', () => {
  test('rejects unsafe project paths when constructing the real client', () => {
    const actualStytch = jest.requireActual<typeof Stytch>('stytch');

    expect(
      () =>
        new actualStytch.Client({
          project_id: 'project-test-#unsafe',
          secret: 'test-secret',
          env: actualStytch.envs.test,
        })
    ).toThrow(TypeError);
  });
});
