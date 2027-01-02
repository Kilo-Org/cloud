import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  auto_top_up_configs,
  bouncer_credit_event_outbox,
  kilocode_users,
  organizations,
  stripe_dispute_cases,
} from '@kilocode/db/schema';
import {
  StripeDisputeCaseStatus,
  StripeDisputeOwnerClassification,
} from '@kilocode/db/schema-types';
import type { User, Organization } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createOrganization,
  addUserToOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  maybePerformAutoTopUp,
  maybePerformOrganizationAutoTopUp,
} from '@kilocode/web-shared/lib/autoTopUp';
import { sendAutoTopUpFailedEmail } from '@kilocode/web-shared/lib/email';
import {
  AUTO_TOP_UP_THRESHOLD_DOLLARS,
  DEFAULT_ORG_AUTO_TOP_UP_THRESHOLD_CENTS,
} from '@kilocode/web-shared/lib/autoTopUpConstants';
import type { UserForBalance } from '@kilocode/web-shared/lib/user/balance-types';
import {
  credit_transactions,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
} from '@kilocode/db/schema';
import {
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  type KiloPassIssuanceSource,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import { getPaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import {
  CHARGE_GATE_BLOCKED_MESSAGE,
  decideCheckoutCharge,
} from '@kilocode/web-shared/lib/bouncer/charge-gate';

// Convert dollars to microdollars
const toMicrodollars = (dollars: number) => dollars * 1_000_000;
const ORG_AUTO_TOP_UP_THRESHOLD_DOLLARS = DEFAULT_ORG_AUTO_TOP_UP_THRESHOLD_CENTS / 100;

// Mock email sending to avoid CustomerIO errors in tests
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendAutoTopUpFailedEmail: jest.fn().mockResolvedValue({ sent: true }),
}));

jest.mock('@kilocode/web-shared/lib/bouncer/charge-gate', () => ({
  CHARGE_GATE_BLOCKED_MESSAGE: 'We could not start this payment. Contact support.',
  decideCheckoutCharge: jest.fn().mockResolvedValue(null),
  assertChargeAllowed: jest.fn(),
}));

const mockedDecideCheckoutCharge = jest.mocked(decideCheckoutCharge);

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    invoices: {
      create: jest.fn(function (this: void) {}),
      update: jest.fn(function (this: void) {}),
      pay: jest.fn(function (this: void) {}),
    },
    invoiceItems: {
      create: jest.fn(function (this: void) {}),
    },
  };
  return { client, getStripeClient: async () => client };
});

const { client } = jest.requireMock<{ client: Stripe }>('@kilocode/web-shared/lib/stripe-client');

// Helper to create UserForBalance from test user
function toUserForBalance(user: User): UserForBalance {
  return {
    id: user.id,
    total_microdollars_acquired: user.total_microdollars_acquired,
    microdollars_used: user.microdollars_used,
    next_credit_expiration_at: user.next_credit_expiration_at,
    updated_at: user.updated_at,
    auto_top_up_enabled: user.auto_top_up_enabled,
  };
}

describe('autoTopUp', () => {
  let testUser: User;
  let testOrg: Organization;
  let orgOwner: User;

  beforeAll(async () => {
    // Create test user for user auto-top-up tests
    testUser = await insertTestUser({
      google_user_email: `auto-topup-test-${Date.now()}@example.com`,
      google_user_name: 'Auto TopUp Test User',
      stripe_customer_id: `cus_test_${Date.now()}`,
      auto_top_up_enabled: false,
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    // Create test org owner
    orgOwner = await insertTestUser({
      google_user_email: `org-owner-${Date.now()}@example.com`,
      google_user_name: 'Org Owner',
      stripe_customer_id: `cus_org_owner_${Date.now()}`,
    });

    // Create test organization
    testOrg = await createOrganization('Auto TopUp Test Org', orgOwner.id);
    await db
      .update(organizations)
      .set({
        stripe_customer_id: `cus_org_${Date.now()}`,
        auto_top_up_enabled: false,
      })
      .where(eq(organizations.id, testOrg.id));
  });

  afterAll(async () => {
    // Cleanup
    if (testUser?.id) {
      await db
        .delete(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_user_id, testUser.id));
    }
    if (testOrg?.id) {
      await db
        .delete(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_organization_id, testOrg.id));
      await db.delete(organizations).where(eq(organizations.id, testOrg.id));
    }
  });

  describe('maybePerformAutoTopUp (user)', () => {
    beforeEach(async () => {
      // Reset user state before each test
      await db
        .update(kilocode_users)
        .set({
          auto_top_up_enabled: false,
          total_microdollars_acquired: 0,
          microdollars_used: 0,
        })
        .where(eq(kilocode_users.id, testUser.id));
      await db
        .delete(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_user_id, testUser.id));
    });

    it('does nothing when auto_top_up_enabled is false', async () => {
      const user = toUserForBalance({
        ...testUser,
        auto_top_up_enabled: false,
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      });

      await maybePerformAutoTopUp(user);

      // Verify no config was created
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, testUser.id),
      });
      expect(config).toBeUndefined();
    });

    it('does nothing when balance is above threshold', async () => {
      const balanceAboveThreshold = toMicrodollars(AUTO_TOP_UP_THRESHOLD_DOLLARS + 10);
      const user = toUserForBalance({
        ...testUser,
        auto_top_up_enabled: true,
        total_microdollars_acquired: balanceAboveThreshold,
        microdollars_used: 0,
      });

      await maybePerformAutoTopUp(user);

      // Verify no config was created (no lock acquired)
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, testUser.id),
      });
      expect(config).toBeUndefined();
    });

    it('disables auto-top-up when no config exists (no payment method saved)', async () => {
      // Enable auto-top-up on user but don't create config
      await db
        .update(kilocode_users)
        .set({ auto_top_up_enabled: true })
        .where(eq(kilocode_users.id, testUser.id));

      const user = toUserForBalance({
        ...testUser,
        auto_top_up_enabled: true,
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      });

      await maybePerformAutoTopUp(user);

      // Verify auto_top_up_enabled was set to false
      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(updatedUser?.auto_top_up_enabled).toBe(false);
    });

    it('returns concurrent_attempt_in_progress when lock is held', async () => {
      // Create config with recent attempt_started_at (lock held)
      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: testUser.id,
        stripe_payment_method_id: 'pm_test_123',
        amount_cents: 5000,
        attempt_started_at: new Date().toISOString(), // Lock is held
      });

      await db
        .update(kilocode_users)
        .set({ auto_top_up_enabled: true })
        .where(eq(kilocode_users.id, testUser.id));

      const user = toUserForBalance({
        ...testUser,
        auto_top_up_enabled: true,
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      });

      // This should return early due to concurrent attempt
      await maybePerformAutoTopUp(user);

      // Verify the lock is still held (attempt_started_at not cleared)
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, testUser.id),
      });
      expect(config?.attempt_started_at).not.toBeNull();
    });

    // Note: Testing no_stripe_customer_id scenario is difficult because stripe_customer_id is NOT NULL in schema.
    // In practice, this would only happen if the column constraint was removed or data was corrupted.
    // The code handles this case, but we skip testing it to avoid violating DB constraints.

    it('releases lock after balance becomes sufficient', async () => {
      // Create config
      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: testUser.id,
        stripe_payment_method_id: 'pm_test_123',
        amount_cents: 5000,
      });

      // Enable auto-top-up with low balance initially
      await db
        .update(kilocode_users)
        .set({
          auto_top_up_enabled: true,
          total_microdollars_acquired: 0,
          microdollars_used: 0,
        })
        .where(eq(kilocode_users.id, testUser.id));

      // Increase balance above threshold BEFORE calling auto-top-up
      // This simulates a race condition where balance increases between the initial check and lock acquisition
      await db
        .update(kilocode_users)
        .set({
          total_microdollars_acquired: toMicrodollars(AUTO_TOP_UP_THRESHOLD_DOLLARS + 10),
        })
        .where(eq(kilocode_users.id, testUser.id));

      const user = toUserForBalance({
        ...testUser,
        auto_top_up_enabled: true,
        total_microdollars_acquired: 0, // Pass old balance to trigger the check
        microdollars_used: 0,
      });

      // Call auto-top-up - it should acquire lock, re-check balance, and release lock
      await maybePerformAutoTopUp(user);

      // Verify lock was released
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, testUser.id),
      });
      expect(config?.attempt_started_at).toBeNull();

      // Verify auto-top-up is still enabled (not disabled)
      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(updatedUser?.auto_top_up_enabled).toBe(true);
    });
  });

  describe('maybePerformOrganizationAutoTopUp', () => {
    beforeEach(async () => {
      // Reset org state before each test
      await db
        .update(organizations)
        .set({
          auto_top_up_enabled: false,
        })
        .where(eq(organizations.id, testOrg.id));
      await db
        .delete(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_organization_id, testOrg.id));
    });

    it('does nothing when auto_top_up_enabled is false', async () => {
      const org = {
        id: testOrg.id,
        auto_top_up_enabled: false,
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      };

      await maybePerformOrganizationAutoTopUp(org);

      // Verify no config was created
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config).toBeUndefined();
    });

    it('does nothing when balance is above threshold', async () => {
      const balanceAboveThreshold = toMicrodollars(ORG_AUTO_TOP_UP_THRESHOLD_DOLLARS + 10);
      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));
      const org = {
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: balanceAboveThreshold,
        microdollars_used: 0,
      };

      jest.mocked(sendAutoTopUpFailedEmail).mockClear();
      await maybePerformOrganizationAutoTopUp(org);

      // Verify no config was created (no lock acquired)
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config).toBeUndefined();
      const updatedOrg = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(updatedOrg?.auto_top_up_enabled).toBe(true);
      expect(sendAutoTopUpFailedEmail).not.toHaveBeenCalled();
    });

    it('disables auto-top-up when no config exists (no payment method saved)', async () => {
      // Enable auto-top-up on org but don't create config
      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));

      const org = {
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      };

      await maybePerformOrganizationAutoTopUp(org);

      // Verify auto_top_up_enabled was set to false
      const updatedOrg = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(updatedOrg?.auto_top_up_enabled).toBe(false);
    });

    it('returns concurrent_attempt_in_progress when lock is held', async () => {
      // Create config with recent attempt_started_at (lock held)
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_org_123',
        amount_cents: 5000,
        attempt_started_at: new Date().toISOString(), // Lock is held
      });

      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));

      const org = {
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      };

      // This should return early due to concurrent attempt
      await maybePerformOrganizationAutoTopUp(org);

      // Verify the lock is still held (attempt_started_at not cleared)
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.attempt_started_at).not.toBeNull();
    });

    it('disables auto-top-up when org has no stripe_customer_id', async () => {
      // Create config for org
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_org_123',
        amount_cents: 5000,
      });

      // Enable auto-top-up
      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));

      // Remove stripe_customer_id (organizations.stripe_customer_id is nullable)
      await db
        .update(organizations)
        .set({ stripe_customer_id: null })
        .where(eq(organizations.id, testOrg.id));

      const org = {
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      };

      await maybePerformOrganizationAutoTopUp(org);

      // Verify auto_top_up_enabled was set to false
      const updatedOrg = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(updatedOrg?.auto_top_up_enabled).toBe(false);

      // Verify disabled_reason was set
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.disabled_reason).toBe('no_stripe_customer');
    });

    it('releases lock after balance becomes sufficient', async () => {
      // Create config
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_org_123',
        amount_cents: 5000,
      });

      // Enable auto-top-up with low balance initially
      await db
        .update(organizations)
        .set({
          auto_top_up_enabled: true,
        })
        .where(eq(organizations.id, testOrg.id));

      // Increase balance above threshold BEFORE calling auto-top-up
      // This simulates a race condition where balance increases between the initial check and lock acquisition
      const aboveThreshold = toMicrodollars(ORG_AUTO_TOP_UP_THRESHOLD_DOLLARS + 10);
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: aboveThreshold,
        })
        .where(eq(organizations.id, testOrg.id));

      const org = {
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      };

      // Call auto-top-up - it should acquire lock, re-check balance, and release lock
      await maybePerformOrganizationAutoTopUp(org);

      // Verify lock was released
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.attempt_started_at).toBeNull();

      // Verify auto-top-up is still enabled (not disabled)
      const updatedOrg = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(updatedOrg?.auto_top_up_enabled).toBe(true);
    });
  });

  describe('balance threshold checks', () => {
    beforeEach(async () => {
      await db
        .update(organizations)
        .set({ auto_top_up_enabled: false })
        .where(eq(organizations.id, testOrg.id));
      await db
        .delete(auto_top_up_configs)
        .where(eq(auto_top_up_configs.owned_by_organization_id, testOrg.id));
    });

    it('triggers auto-top-up at exactly threshold - 0.01', async () => {
      const justBelowThreshold = toMicrodollars(ORG_AUTO_TOP_UP_THRESHOLD_DOLLARS - 0.01);

      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));

      const org = {
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: justBelowThreshold,
        microdollars_used: 0,
      };

      await maybePerformOrganizationAutoTopUp(org);

      // Should have attempted (and failed due to no config), disabling auto-top-up
      const updatedOrg = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(updatedOrg?.auto_top_up_enabled).toBe(false);
    });

    it('does not trigger auto-top-up at exactly threshold', async () => {
      const exactlyAtThreshold = toMicrodollars(ORG_AUTO_TOP_UP_THRESHOLD_DOLLARS);

      const org = {
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: exactlyAtThreshold,
        microdollars_used: 0,
      };

      // Reset org state
      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));

      await maybePerformOrganizationAutoTopUp(org);

      // Should NOT have attempted - auto_top_up_enabled should still be true
      const updatedOrg = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(updatedOrg?.auto_top_up_enabled).toBe(true);
    });

    it('triggers auto-top-up below a configured threshold above the default', async () => {
      const balance = toMicrodollars(200);
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_org_123',
        amount_cents: 100000,
        threshold_cents: 50000,
      });
      await db
        .update(organizations)
        .set({
          auto_top_up_enabled: true,
          stripe_customer_id: null,
          total_microdollars_acquired: balance,
          microdollars_used: 0,
        })
        .where(eq(organizations.id, testOrg.id));

      await maybePerformOrganizationAutoTopUp({
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: balance,
        microdollars_used: 0,
      });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.disabled_reason).toBe('no_stripe_customer');
    });

    it('does not trigger auto-top-up above a configured threshold', async () => {
      const balance = toMicrodollars(99);
      await db.insert(auto_top_up_configs).values({
        owned_by_organization_id: testOrg.id,
        stripe_payment_method_id: 'pm_test_org_123',
        amount_cents: 100000,
        threshold_cents: 5000,
      });
      await db
        .update(organizations)
        .set({ auto_top_up_enabled: true })
        .where(eq(organizations.id, testOrg.id));

      await maybePerformOrganizationAutoTopUp({
        id: testOrg.id,
        auto_top_up_enabled: true,
        total_microdollars_acquired: balance,
        microdollars_used: 0,
      });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_organization_id, testOrg.id),
      });
      expect(config?.attempt_started_at).toBeNull();
      expect(config?.disabled_reason).toBeNull();
      const updatedOrg = await db.query.organizations.findFirst({
        where: eq(organizations.id, testOrg.id),
      });
      expect(updatedOrg?.auto_top_up_enabled).toBe(true);
    });
  });
});

describe('maybePerformAutoTopUp with Kilo Pass', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  test('does not trigger auto top up when user has active Kilo Pass and bonus credits are not yet received for current period', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      total_microdollars_acquired: 0,
      microdollars_used: 10_000_000, // -$10 balance (below $5 threshold)
    });

    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: 'pm_test_123',
      amount_cents: 5000,
      disabled_reason: null,
    });

    const stripeSubscriptionId = `sub_test_${Math.random()}`;
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      ended_at: null,
      current_streak_months: 1,
      next_yearly_issue_at: null,
    });

    const { maybePerformAutoTopUp } = await import('@kilocode/web-shared/lib/autoTopUp');

    await maybePerformAutoTopUp(user);

    expect(client.invoices.create).not.toHaveBeenCalled();
  });

  test('triggers auto top up when user has active Kilo Pass and bonus credits are already received for current period', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      total_microdollars_acquired: 0,
      microdollars_used: 10_000_000, // -$10 balance (below $5 threshold)
    });

    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: 'pm_test_123',
      amount_cents: 5000,
      disabled_reason: null,
    });

    const stripeSubscriptionId = `sub_test_${Math.random()}`;
    const insertedSub = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        ended_at: null,
        current_streak_months: 1,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    const subscriptionId = insertedSub[0]?.id;
    if (!subscriptionId) throw new Error('Failed to create kilo_pass_subscriptions row');

    const insertedIssuance = await db
      .insert(kilo_pass_issuances)
      .values({
        kilo_pass_subscription_id: subscriptionId,
        issue_month: '2026-01-01',
        source: 'cron' as KiloPassIssuanceSource,
        stripe_invoice_id: null,
      })
      .returning({ id: kilo_pass_issuances.id });

    const issuanceId = insertedIssuance[0]?.id;
    if (!issuanceId) throw new Error('Failed to create kilo_pass_issuances row');

    const creditTxId = crypto.randomUUID();
    await db.insert(credit_transactions).values({
      id: creditTxId,
      kilo_user_id: user.id,
      amount_microdollars: 1000,
      is_free: true,
      description: 'test bonus credit tx',
      original_baseline_microdollars_used: user.microdollars_used,
      stripe_payment_id: `pi_test_${Math.random()}`,
      created_at: new Date().toISOString(),
      organization_id: null,
      check_category_uniqueness: false,
    });

    await db.insert(kilo_pass_issuance_items).values({
      kilo_pass_issuance_id: issuanceId,
      kind: KiloPassIssuanceItemKind.Bonus,
      credit_transaction_id: creditTxId,
      amount_usd: 1,
      bonus_percent_applied: 0.1,
    });

    (client.invoices.create as jest.Mock).mockResolvedValue({
      id: 'inv_test_1',
      created: 1_700_000_000,
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: 'inv_test_1',
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: 'ii_test_1' });
    (client.invoices.pay as jest.Mock).mockResolvedValue({ status: 'paid' });

    const { maybePerformAutoTopUp } = await import('@kilocode/web-shared/lib/autoTopUp');

    await maybePerformAutoTopUp(user);

    expect(client.invoices.create).toHaveBeenCalledTimes(1);
  });
});

describe('invoice metadata includes traceId', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  test('client.invoices.create receives metadata.traceId as a UUID', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      stripe_customer_id: `cus_trace_${Date.now()}`,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10), // -$10 balance, well below $5 threshold
    });

    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: 'pm_trace_test',
      amount_cents: 5000,
      disabled_reason: null,
    });

    (client.invoices.create as jest.Mock).mockResolvedValue({
      id: 'inv_trace_test',
      created: 1_700_000_000,
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: 'inv_trace_test',
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: 'ii_trace_test' });
    (client.invoices.pay as jest.Mock).mockResolvedValue({ id: 'inv_trace_test', status: 'paid' });

    const { maybePerformAutoTopUp } = await import('@kilocode/web-shared/lib/autoTopUp');
    await maybePerformAutoTopUp(user);

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    expect(client.invoices.create).toHaveBeenCalledTimes(1);
    expect(client.invoices.create).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          traceId: expect.stringMatching(uuidPattern),
          type: 'auto-topup',
          paid_credit_policy: getPaidCreditTerms('stripe', new Date()),
          serviceFeePrincipalMinor: '5000',
          serviceFeeFlow: 'personal_auto_top_up',
        }),
      })
    );
    expect(client.invoices.update).toHaveBeenCalledWith(
      'inv_trace_test',
      expect.objectContaining({
        metadata: expect.objectContaining({
          serviceFeePrincipalMinor: '5000',
          paid_credit_policy: getPaidCreditTerms('stripe', new Date()),
          serviceFeeAssessmentKey: expect.stringMatching(/^invoice:inv_trace_test$/),
        }),
      })
    );
    expect(client.invoiceItems.create).toHaveBeenCalledTimes(1);
    expect(client.invoiceItems.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 5000,
        description: 'Kilo automatic top up',
      })
    );
    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.attempted');
    expect(rows[0].user_id).toBe(user.id);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.attempted',
        flow: 'auto_topup',
        userId: user.id,
        amountCents: 5000,
        accountCreatedAt: new Date(user.created_at).toISOString(),
        accountUsedMicrodollars: toMicrodollars(10),
      })
    );
  });

  test('a declined off-session charge reports only charge.attempted', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      stripe_customer_id: `cus_decline_${Date.now()}`,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });

    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: 'pm_decline_test',
      amount_cents: 2000,
      disabled_reason: null,
    });

    (client.invoices.create as jest.Mock).mockResolvedValue({
      id: 'inv_decline_test',
      created: 1_700_000_000,
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: 'inv_decline_test',
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: 'ii_decline_test' });
    (client.invoices.pay as jest.Mock).mockRejectedValue(
      new Stripe.errors.StripeCardError({
        type: 'card_error',
        message: 'Your card was declined.',
      })
    );

    const { maybePerformAutoTopUp } = await import('@kilocode/web-shared/lib/autoTopUp');
    await maybePerformAutoTopUp(user);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.attempted');
    expect(rows[0].user_id).toBe(user.id);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.attempted',
        flow: 'auto_topup',
        userId: user.id,
        amountCents: 2000,
      })
    );
    // Stripe's `charge.failed` webhook reports the decline, with Stripe's event id; a local
    // report would count the same decline twice.
    expect(rows.some(row => row.event_type === 'charge.failed')).toBe(false);
  });
});

describe('auto top-up card errors with empty decline codes', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  test.each([
    ['user', '', 'unknown_error'],
    ['user', 'authentication_required', 'authentication_required'],
    ['organization', '', 'unknown_error'],
    ['organization', 'authentication_required', 'authentication_required'],
  ] as const)(
    '%s auto top-up with empty decline_code and code "%s" disables with %s without crediting',
    async (entityType, code, expectedReason) => {
      const user = await insertTestUser({
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_empty_decline_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      });
      const org =
        entityType === 'organization'
          ? await createOrganization('Empty decline code test', user.id)
          : undefined;

      if (org) {
        await db
          .update(organizations)
          .set({
            auto_top_up_enabled: true,
            stripe_customer_id: `cus_empty_decline_org_${crypto.randomUUID()}`,
            total_microdollars_acquired: 0,
            microdollars_used: toMicrodollars(10),
          })
          .where(eq(organizations.id, org.id));
      }

      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: org ? null : user.id,
        owned_by_organization_id: org?.id ?? null,
        created_by_user_id: user.id,
        stripe_payment_method_id: 'pm_empty_decline_test',
        amount_cents: 2000,
        disabled_reason: null,
      });

      const invoiceId = `inv_empty_decline_${crypto.randomUUID()}`;
      (client.invoices.create as jest.Mock).mockResolvedValue({
        id: invoiceId,
        created: 1_700_000_000,
      });
      (client.invoices.update as jest.Mock).mockResolvedValue({
        id: invoiceId,
        created: 1_700_000_000,
      });
      (client.invoiceItems.create as jest.Mock).mockResolvedValue({
        id: `ii_empty_decline_${crypto.randomUUID()}`,
      });
      (client.invoices.pay as jest.Mock).mockRejectedValue(
        new Stripe.errors.StripeCardError({
          type: 'card_error',
          message: 'This payment requires authentication.',
          decline_code: '',
          code,
        })
      );

      if (org) {
        await maybePerformOrganizationAutoTopUp({
          id: org.id,
          auto_top_up_enabled: true,
          total_microdollars_acquired: 0,
          microdollars_used: toMicrodollars(10),
        });
      } else {
        await maybePerformAutoTopUp(toUserForBalance(user));
      }

      expect(client.invoices.pay).toHaveBeenCalledTimes(1);
      expect(client.invoices.pay).toHaveBeenCalledWith(invoiceId, {
        payment_method: 'pm_empty_decline_test',
        off_session: true,
      });
      const config = await db.query.auto_top_up_configs.findFirst({
        where: org
          ? eq(auto_top_up_configs.owned_by_organization_id, org.id)
          : eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(config?.disabled_reason).toBe(expectedReason);
      expect(config?.attempt_started_at).toBeNull();
      const account = org
        ? await db.query.organizations.findFirst({ where: eq(organizations.id, org.id) })
        : await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) });
      expect(account).toMatchObject({
        auto_top_up_enabled: false,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      });
      expect(await db.select().from(credit_transactions)).toHaveLength(0);
      const events = await db.select().from(bouncer_credit_event_outbox);
      expect(events).toHaveLength(1);
      expect(events[0].event_type).toBe('charge.attempted');
    }
  );

  test.each(['toString', 'constructor', 'hasOwnProperty'] as const)(
    'a decline code that names an inherited property ("%s") disables with the unknown_error fallback',
    async inheritedName => {
      const user = await insertTestUser({
        google_user_email: `at-inherited-${crypto.randomUUID()}@example.com`,
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_inherited_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      });
      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: user.id,
        created_by_user_id: user.id,
        stripe_payment_method_id: 'pm_inherited_test',
        amount_cents: 2000,
        disabled_reason: null,
      });

      const invoiceId = `inv_inherited_${crypto.randomUUID()}`;
      (client.invoices.create as jest.Mock).mockResolvedValue({
        id: invoiceId,
        created: 1_700_000_000,
      });
      (client.invoices.update as jest.Mock).mockResolvedValue({
        id: invoiceId,
        created: 1_700_000_000,
      });
      (client.invoiceItems.create as jest.Mock).mockResolvedValue({
        id: `ii_inherited_${crypto.randomUUID()}`,
      });
      (client.invoices.pay as jest.Mock).mockRejectedValue(
        new Stripe.errors.StripeCardError({
          type: 'card_error',
          message: 'This card was declined.',
          decline_code: inheritedName,
          code: inheritedName,
        })
      );

      await maybePerformAutoTopUp(toUserForBalance(user));

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(config?.disabled_reason).toBe(inheritedName);

      const sendMock = sendAutoTopUpFailedEmail as jest.Mock;
      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(sendMock.mock.calls[0][1]).toMatchObject({ reason: '' });
    }
  );
});

describe('auto top-up failed email recipients for organizations', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  test('sends auto top-up failed email to both org owners and billing managers', async () => {
    const owner = await insertTestUser({
      google_user_email: `atuf-owner-${Date.now()}@example.com`,
    });
    const billingManager = await insertTestUser({
      google_user_email: `atuf-billing-mgr-${Date.now()}@example.com`,
    });
    const member = await insertTestUser({
      google_user_email: `atuf-member-${Date.now()}@example.com`,
    });

    const org = await createOrganization('ATUF Test Org', owner.id);
    await db
      .update(organizations)
      .set({ auto_top_up_enabled: true, stripe_customer_id: `cus_atuf_${Date.now()}` })
      .where(eq(organizations.id, org.id));
    await addUserToOrganization(org.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(org.id, member.id, 'member');

    // Trigger auto-top-up with no config — causes disable and failure email
    await maybePerformOrganizationAutoTopUp({
      id: org.id,
      auto_top_up_enabled: true,
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const sendMock = sendAutoTopUpFailedEmail as jest.Mock;
    const recipients = sendMock.mock.calls.map((call: [string, ...unknown[]]) => call[0]).sort();
    expect(recipients).toEqual([owner.google_user_email, billingManager.google_user_email].sort());
    expect(recipients).not.toContain(member.google_user_email);
  });
});

describe('deferred funding opt-out', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  test.each(['user', 'organization'] as const)(
    'honors a fresh %s opt-out after an opted-in usage snapshot',
    async type => {
      const user = await insertTestUser({
        auto_top_up_enabled: false,
        stripe_customer_id: 'cus_opt_out',
        total_microdollars_acquired: 0,
        microdollars_used: 0,
      });
      const organization =
        type === 'organization'
          ? await createOrganization('Opted out funding', user.id)
          : undefined;
      const [config] = await db
        .insert(auto_top_up_configs)
        .values({
          ...(organization
            ? { owned_by_organization_id: organization.id }
            : { owned_by_user_id: user.id }),
          stripe_payment_method_id: 'pm_opt_out',
          amount_cents: 5000,
        })
        .returning();

      if (organization) {
        await maybePerformOrganizationAutoTopUp({
          ...organization,
          auto_top_up_enabled: true,
        });
      } else {
        await maybePerformAutoTopUp({ ...user, auto_top_up_enabled: true });
      }

      expect(client.invoices.create).not.toHaveBeenCalled();
      const savedConfig = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.id, config.id),
      });
      expect(savedConfig?.attempt_started_at).toBeNull();
      expect(sendAutoTopUpFailedEmail).not.toHaveBeenCalled();
    }
  );
});

describe('auto top-up invoice that does not reach paid', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  test.each(['user', 'organization'] as const)(
    'disables %s auto top-up with the verification reason and emails it',
    async entityType => {
      const user = await insertTestUser({
        google_user_email: `at-unpaid-${entityType}-${crypto.randomUUID()}@example.com`,
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_unpaid_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      });
      const org =
        entityType === 'organization'
          ? await createOrganization('Unpaid invoice test', user.id)
          : undefined;

      if (org) {
        await db
          .update(organizations)
          .set({
            auto_top_up_enabled: true,
            stripe_customer_id: `cus_unpaid_org_${crypto.randomUUID()}`,
            total_microdollars_acquired: 0,
            microdollars_used: toMicrodollars(10),
          })
          .where(eq(organizations.id, org.id));
      }

      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: org ? null : user.id,
        owned_by_organization_id: org?.id ?? null,
        created_by_user_id: user.id,
        stripe_payment_method_id: 'pm_unpaid_test',
        amount_cents: 2000,
        disabled_reason: null,
      });

      const invoiceId = `inv_unpaid_${crypto.randomUUID()}`;
      (client.invoices.create as jest.Mock).mockResolvedValue({
        id: invoiceId,
        created: 1_700_000_000,
      });
      (client.invoices.update as jest.Mock).mockResolvedValue({
        id: invoiceId,
        created: 1_700_000_000,
      });
      (client.invoiceItems.create as jest.Mock).mockResolvedValue({
        id: `ii_unpaid_${crypto.randomUUID()}`,
      });
      // The off-session payment needs further customer action, so the invoice is not paid.
      (client.invoices.pay as jest.Mock).mockResolvedValue({
        id: invoiceId,
        status: 'requires_action',
      });

      if (org) {
        await maybePerformOrganizationAutoTopUp({
          id: org.id,
          auto_top_up_enabled: true,
          total_microdollars_acquired: 0,
          microdollars_used: toMicrodollars(10),
        });
      } else {
        await maybePerformAutoTopUp(toUserForBalance(user));
      }

      const config = await db.query.auto_top_up_configs.findFirst({
        where: org
          ? eq(auto_top_up_configs.owned_by_organization_id, org.id)
          : eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(config?.disabled_reason).toBe('unexpected_invoice_status');
      expect(config?.attempt_started_at).toBeNull();
      expect(await db.select().from(credit_transactions)).toHaveLength(0);

      const sendMock = sendAutoTopUpFailedEmail as jest.Mock;
      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(sendMock.mock.calls[0][1]).toMatchObject({
        reason: 'The payment requires additional verification.',
      });
    }
  );
});

describe('auto-top-up charge enforcement', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
    (client.invoices.create as jest.Mock).mockReset();
    (client.invoices.update as jest.Mock).mockReset();
    (client.invoiceItems.create as jest.Mock).mockReset();
    (client.invoices.pay as jest.Mock).mockReset();
    mockedDecideCheckoutCharge.mockReset();
    mockedDecideCheckoutCharge.mockResolvedValue(null);
  });

  test.each(['stripe_dispute_accepted', 'stripe_dispute_accepted:dp_test'] as const)(
    'refuses off-session charging while dispute-disabled with "%s"',
    async reason => {
      const user = await insertTestUser({
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_dispute_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      });
      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: user.id,
        created_by_user_id: user.id,
        stripe_payment_method_id: 'pm_dispute_locked',
        amount_cents: 2000,
        disabled_reason: reason,
      });

      await maybePerformAutoTopUp(toUserForBalance(user));

      expect(client.invoices.create).not.toHaveBeenCalled();
      expect(client.invoiceItems.create).not.toHaveBeenCalled();
      expect(client.invoices.pay).not.toHaveBeenCalled();
      expect(await db.select().from(bouncer_credit_event_outbox)).toHaveLength(0);
      expect(sendAutoTopUpFailedEmail).not.toHaveBeenCalled();
      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(config?.disabled_reason).toBe(reason);
      expect(config?.attempt_started_at).toBeNull();
      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(updatedUser?.auto_top_up_enabled).toBe(false);
    }
  );

  test('blocks an off-session organization charge when Bouncer enforces the charge gate', async () => {
    const owner = await insertTestUser({
      google_user_email: `bouncer-block-${crypto.randomUUID()}@example.com`,
    });
    const org = await createOrganization('Bouncer block org', owner.id);
    await db
      .update(organizations)
      .set({
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_bouncer_block_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      })
      .where(eq(organizations.id, org.id));
    await db.insert(auto_top_up_configs).values({
      owned_by_organization_id: org.id,
      created_by_user_id: owner.id,
      stripe_payment_method_id: 'pm_bouncer_block',
      amount_cents: 10000,
    });
    mockedDecideCheckoutCharge.mockResolvedValueOnce({ enforced: true, flags: [] });

    await maybePerformOrganizationAutoTopUp({
      id: org.id,
      auto_top_up_enabled: true,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });

    expect(mockedDecideCheckoutCharge).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: owner.id,
        organizationId: org.id,
        flow: 'auto_topup',
        payerFamily: expect.anything(),
      })
    );
    expect(client.invoices.create).not.toHaveBeenCalled();
    expect(client.invoiceItems.create).not.toHaveBeenCalled();
    expect(client.invoices.pay).not.toHaveBeenCalled();
    expect(await db.select().from(bouncer_credit_event_outbox)).toHaveLength(0);
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
    });
    expect(config?.disabled_reason).toBe('charge_gate_blocked');
    expect(config?.attempt_started_at).toBeNull();
    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, org.id),
    });
    expect(updatedOrg?.auto_top_up_enabled).toBe(false);
    expect(sendAutoTopUpFailedEmail).toHaveBeenCalledWith(owner.google_user_email, {
      reason: CHARGE_GATE_BLOCKED_MESSAGE,
      organizationId: org.id,
    });
  });

  test('preserves a dispute reason that lands while the charge gate is checked', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      stripe_customer_id: `cus_gate_race_${crypto.randomUUID()}`,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      created_by_user_id: user.id,
      stripe_payment_method_id: 'pm_gate_race',
      amount_cents: 2000,
    });
    mockedDecideCheckoutCharge.mockImplementationOnce(async () => {
      await db
        .update(auto_top_up_configs)
        .set({ disabled_reason: 'stripe_dispute_accepted:dp_race' })
        .where(eq(auto_top_up_configs.owned_by_user_id, user.id));
      return { enforced: true, flags: [] };
    });

    await maybePerformAutoTopUp(toUserForBalance(user));

    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(config?.disabled_reason).toBe('stripe_dispute_accepted:dp_race');
    expect(config?.attempt_started_at).toBeNull();
    expect(client.invoices.create).not.toHaveBeenCalled();
    expect(sendAutoTopUpFailedEmail).toHaveBeenCalledWith(expect.any(String), {
      reason: CHARGE_GATE_BLOCKED_MESSAGE,
    });
  });

  test('allows off-session charging when Bouncer returns no verdict', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      stripe_customer_id: `cus_gate_null_${crypto.randomUUID()}`,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      created_by_user_id: user.id,
      stripe_payment_method_id: 'pm_gate_null',
      amount_cents: 2000,
    });
    const invoiceId = `inv_gate_null_${crypto.randomUUID()}`;
    (client.invoices.create as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: `ii_${invoiceId}` });
    (client.invoices.pay as jest.Mock).mockResolvedValue({ id: invoiceId, status: 'paid' });
    mockedDecideCheckoutCharge.mockResolvedValueOnce(null);

    await maybePerformAutoTopUp(toUserForBalance(user));

    expect(client.invoices.create).toHaveBeenCalledTimes(1);
    expect(client.invoices.pay).toHaveBeenCalledTimes(1);
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(config?.disabled_reason).toBeNull();
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser?.auto_top_up_enabled).toBe(true);
  });

  test('does not charge when a dispute lands while the charge gate is checked', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      stripe_customer_id: `cus_gate_dispute_${crypto.randomUUID()}`,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      created_by_user_id: user.id,
      stripe_payment_method_id: 'pm_gate_dispute',
      amount_cents: 2000,
    });
    mockedDecideCheckoutCharge.mockImplementationOnce(async () => {
      await db
        .update(auto_top_up_configs)
        .set({ disabled_reason: 'stripe_dispute_accepted:dp_gate_null_race' })
        .where(eq(auto_top_up_configs.owned_by_user_id, user.id));
      await db
        .update(kilocode_users)
        .set({ auto_top_up_enabled: false })
        .where(eq(kilocode_users.id, user.id));
      return null;
    });

    await maybePerformAutoTopUp(toUserForBalance(user));

    expect(client.invoices.create).not.toHaveBeenCalled();
    expect(client.invoiceItems.create).not.toHaveBeenCalled();
    expect(client.invoices.pay).not.toHaveBeenCalled();
    expect(await db.select().from(bouncer_credit_event_outbox)).toHaveLength(0);
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(config?.disabled_reason).toBe('stripe_dispute_accepted:dp_gate_null_race');
    expect(config?.attempt_started_at).toBeNull();
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser?.auto_top_up_enabled).toBe(false);
  });

  test('does not pay an invoice when a dispute lands after the charge gate', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      stripe_customer_id: `cus_pay_dispute_${crypto.randomUUID()}`,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      created_by_user_id: user.id,
      stripe_payment_method_id: 'pm_pay_dispute',
      amount_cents: 2000,
    });
    const invoiceId = `inv_pay_dispute_${crypto.randomUUID()}`;
    (client.invoices.create as jest.Mock).mockImplementation(async () => {
      await db
        .update(auto_top_up_configs)
        .set({ disabled_reason: 'stripe_dispute_accepted:dp_pay_race' })
        .where(eq(auto_top_up_configs.owned_by_user_id, user.id));
      await db
        .update(kilocode_users)
        .set({ auto_top_up_enabled: false })
        .where(eq(kilocode_users.id, user.id));
      return { id: invoiceId, created: 1_700_000_000 };
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: `ii_${invoiceId}` });
    (client.invoices.pay as jest.Mock).mockResolvedValue({ id: invoiceId, status: 'paid' });

    await maybePerformAutoTopUp(toUserForBalance(user));

    expect(client.invoices.create).toHaveBeenCalledTimes(1);
    expect(client.invoices.pay).not.toHaveBeenCalled();
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(config?.disabled_reason).toBe('stripe_dispute_accepted:dp_pay_race');
    expect(config?.attempt_started_at).toBeNull();
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser?.auto_top_up_enabled).toBe(false);
  });

  test('preserves a dispute reason when an in-flight charge ends without payment', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      stripe_customer_id: `cus_unpaid_dispute_${crypto.randomUUID()}`,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      created_by_user_id: user.id,
      stripe_payment_method_id: 'pm_unpaid_dispute',
      amount_cents: 2000,
    });
    const invoiceId = `inv_unpaid_dispute_${crypto.randomUUID()}`;
    (client.invoices.create as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: `ii_${invoiceId}` });
    (client.invoices.pay as jest.Mock).mockImplementation(async () => {
      await db
        .update(auto_top_up_configs)
        .set({ disabled_reason: 'stripe_dispute_accepted:dp_unpaid_race' })
        .where(eq(auto_top_up_configs.owned_by_user_id, user.id));
      await db
        .update(kilocode_users)
        .set({ auto_top_up_enabled: false })
        .where(eq(kilocode_users.id, user.id));
      return { id: invoiceId, status: 'requires_action' };
    });

    await maybePerformAutoTopUp(toUserForBalance(user));

    expect(client.invoices.pay).toHaveBeenCalledTimes(1);
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(config?.disabled_reason).toBe('stripe_dispute_accepted:dp_unpaid_race');
    expect(config?.attempt_started_at).toBeNull();
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser?.auto_top_up_enabled).toBe(false);
  });

  test('preserves a dispute reason when a declined charge disables auto-top-up', async () => {
    const user = await insertTestUser({
      auto_top_up_enabled: true,
      stripe_customer_id: `cus_declined_dispute_${crypto.randomUUID()}`,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      created_by_user_id: user.id,
      stripe_payment_method_id: 'pm_declined_dispute',
      amount_cents: 2000,
    });
    const invoiceId = `inv_declined_dispute_${crypto.randomUUID()}`;
    (client.invoices.create as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: `ii_${invoiceId}` });
    (client.invoices.pay as jest.Mock).mockImplementation(async () => {
      await db
        .update(auto_top_up_configs)
        .set({ disabled_reason: 'stripe_dispute_accepted:dp_declined_race' })
        .where(eq(auto_top_up_configs.owned_by_user_id, user.id));
      await db
        .update(kilocode_users)
        .set({ auto_top_up_enabled: false })
        .where(eq(kilocode_users.id, user.id));
      throw new Stripe.errors.StripeCardError({
        type: 'card_error',
        message: 'Your card was declined.',
        decline_code: 'insufficient_funds',
      });
    });

    await maybePerformAutoTopUp(toUserForBalance(user));

    expect(client.invoices.pay).toHaveBeenCalledTimes(1);
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_user_id, user.id),
    });
    expect(config?.disabled_reason).toBe('stripe_dispute_accepted:dp_declined_race');
    expect(config?.attempt_started_at).toBeNull();
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser?.auto_top_up_enabled).toBe(false);
  });

  test.each([
    ['user', StripeDisputeCaseStatus.Processing],
    ['organization', StripeDisputeCaseStatus.Processing],
    ['organization', StripeDisputeCaseStatus.Accepted],
    ['organization', StripeDisputeCaseStatus.EnforcementFailed],
  ] as const)(
    'refuses a %s charge when a dispute case has status %s and the config row has no reason',
    async (entityType, status) => {
      const owner = await insertTestUser({
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_case_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      });
      const org =
        entityType === 'organization'
          ? await createOrganization('Dispute case lock org', owner.id)
          : undefined;

      if (org) {
        await db
          .update(organizations)
          .set({
            auto_top_up_enabled: true,
            stripe_customer_id: `cus_case_org_${crypto.randomUUID()}`,
            total_microdollars_acquired: 0,
            microdollars_used: toMicrodollars(10),
          })
          .where(eq(organizations.id, org.id));
      }

      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: org ? null : owner.id,
        owned_by_organization_id: org?.id ?? null,
        created_by_user_id: owner.id,
        stripe_payment_method_id: `pm_case_${crypto.randomUUID()}`,
        amount_cents: 2000,
      });
      const disputeId = `dp_case_${crypto.randomUUID()}`;
      await db.insert(stripe_dispute_cases).values({
        stripe_dispute_id: disputeId,
        stripe_event_id: `evt_case_${crypto.randomUUID()}`,
        owner_classification: org
          ? StripeDisputeOwnerClassification.Organization
          : StripeDisputeOwnerClassification.Personal,
        organization_id: org?.id ?? null,
        kilo_user_id: org ? null : owner.id,
        status,
      });

      if (org) {
        await maybePerformOrganizationAutoTopUp({
          id: org.id,
          auto_top_up_enabled: true,
          total_microdollars_acquired: 0,
          microdollars_used: toMicrodollars(10),
        });
      } else {
        await maybePerformAutoTopUp(toUserForBalance(owner));
      }

      expect(client.invoices.create).not.toHaveBeenCalled();
      expect(client.invoiceItems.create).not.toHaveBeenCalled();
      expect(client.invoices.pay).not.toHaveBeenCalled();
      expect(await db.select().from(bouncer_credit_event_outbox)).toHaveLength(0);
      const config = await db.query.auto_top_up_configs.findFirst({
        where: org
          ? eq(auto_top_up_configs.owned_by_organization_id, org.id)
          : eq(auto_top_up_configs.owned_by_user_id, owner.id),
      });
      expect(config?.disabled_reason).toBe(`stripe_dispute_accepted:${disputeId}`);
      expect(config?.attempt_started_at).toBeNull();
      const account = org
        ? await db.query.organizations.findFirst({ where: eq(organizations.id, org.id) })
        : await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, owner.id) });
      expect(account?.auto_top_up_enabled).toBe(false);
      expect(sendAutoTopUpFailedEmail).not.toHaveBeenCalled();
    }
  );

  test('does not create an organization invoice when a dispute case starts during the charge gate', async () => {
    const owner = await insertTestUser();
    const org = await createOrganization('Gate dispute case org', owner.id);
    await db
      .update(organizations)
      .set({
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_case_gate_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      })
      .where(eq(organizations.id, org.id));
    await db.insert(auto_top_up_configs).values({
      owned_by_organization_id: org.id,
      created_by_user_id: owner.id,
      stripe_payment_method_id: `pm_case_gate_${crypto.randomUUID()}`,
      amount_cents: 10000,
    });
    const disputeId = `dp_case_gate_${crypto.randomUUID()}`;
    mockedDecideCheckoutCharge.mockImplementationOnce(async () => {
      await db.insert(stripe_dispute_cases).values({
        stripe_dispute_id: disputeId,
        stripe_event_id: `evt_case_gate_${crypto.randomUUID()}`,
        owner_classification: StripeDisputeOwnerClassification.Organization,
        organization_id: org.id,
        status: StripeDisputeCaseStatus.Processing,
      });
      return null;
    });

    await maybePerformOrganizationAutoTopUp({
      id: org.id,
      auto_top_up_enabled: true,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });

    expect(client.invoices.create).not.toHaveBeenCalled();
    expect(client.invoiceItems.create).not.toHaveBeenCalled();
    expect(client.invoices.pay).not.toHaveBeenCalled();
    expect(await db.select().from(bouncer_credit_event_outbox)).toHaveLength(0);
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
    });
    expect(config?.disabled_reason).toBe(`stripe_dispute_accepted:${disputeId}`);
    expect(config?.attempt_started_at).toBeNull();
    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, org.id),
    });
    expect(updatedOrg?.auto_top_up_enabled).toBe(false);
  });

  test('does not pay an organization invoice when a dispute case starts during invoice preparation', async () => {
    const owner = await insertTestUser();
    const org = await createOrganization('Pay dispute case org', owner.id);
    await db
      .update(organizations)
      .set({
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_case_pay_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      })
      .where(eq(organizations.id, org.id));
    await db.insert(auto_top_up_configs).values({
      owned_by_organization_id: org.id,
      created_by_user_id: owner.id,
      stripe_payment_method_id: `pm_case_pay_${crypto.randomUUID()}`,
      amount_cents: 10000,
    });
    const invoiceId = `inv_case_pay_${crypto.randomUUID()}`;
    const disputeId = `dp_case_pay_${crypto.randomUUID()}`;
    (client.invoices.create as jest.Mock).mockImplementation(async () => {
      await db.insert(stripe_dispute_cases).values({
        stripe_dispute_id: disputeId,
        stripe_event_id: `evt_case_pay_${crypto.randomUUID()}`,
        owner_classification: StripeDisputeOwnerClassification.Organization,
        organization_id: org.id,
        status: StripeDisputeCaseStatus.Processing,
      });
      return { id: invoiceId, created: 1_700_000_000 };
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: `ii_${invoiceId}` });
    (client.invoices.pay as jest.Mock).mockResolvedValue({ id: invoiceId, status: 'paid' });

    await maybePerformOrganizationAutoTopUp({
      id: org.id,
      auto_top_up_enabled: true,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });

    expect(client.invoices.create).toHaveBeenCalledTimes(1);
    expect(client.invoices.pay).not.toHaveBeenCalled();
    const config = await db.query.auto_top_up_configs.findFirst({
      where: eq(auto_top_up_configs.owned_by_organization_id, org.id),
    });
    expect(config?.disabled_reason).toBe(`stripe_dispute_accepted:${disputeId}`);
    expect(config?.attempt_started_at).toBeNull();
    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, org.id),
    });
    expect(updatedOrg?.auto_top_up_enabled).toBe(false);
  });

  test('shares the organization family root across the charge gate and charge event', async () => {
    const owner = await insertTestUser();
    const parent = await createOrganization('Payer Family Root', owner.id);
    const child = await createOrganization('Payer Family Child', owner.id);
    await db
      .update(organizations)
      .set({
        parent_organization_id: parent.id,
        auto_top_up_enabled: true,
        stripe_customer_id: `cus_family_child_${crypto.randomUUID()}`,
        total_microdollars_acquired: 0,
        microdollars_used: toMicrodollars(10),
      })
      .where(eq(organizations.id, child.id));
    await db.insert(auto_top_up_configs).values({
      owned_by_organization_id: child.id,
      created_by_user_id: owner.id,
      stripe_payment_method_id: 'pm_family_child',
      amount_cents: 10000,
    });
    const invoiceId = `inv_family_child_${crypto.randomUUID()}`;
    (client.invoices.create as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoices.update as jest.Mock).mockResolvedValue({
      id: invoiceId,
      created: 1_700_000_000,
    });
    (client.invoiceItems.create as jest.Mock).mockResolvedValue({ id: `ii_${invoiceId}` });
    (client.invoices.pay as jest.Mock).mockResolvedValue({ id: invoiceId, status: 'paid' });

    await maybePerformOrganizationAutoTopUp({
      id: child.id,
      auto_top_up_enabled: true,
      total_microdollars_acquired: 0,
      microdollars_used: toMicrodollars(10),
    });

    expect(mockedDecideCheckoutCharge).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: child.id,
        flow: 'auto_topup',
        payerFamily: expect.objectContaining({ payerRootOrganizationId: parent.id }),
      })
    );
    const events = await db.select().from(bouncer_credit_event_outbox);
    expect(events).toHaveLength(1);
    expect(events[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.attempted',
        flow: 'auto_topup',
        orgId: parent.id,
        accountCreatedAt: new Date(parent.created_at).toISOString(),
      })
    );
  });
});
