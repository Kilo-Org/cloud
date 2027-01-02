import './stripe-test-env';

import { describe, test, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';
import type * as creditsModule from '@kilocode/web-shared/lib/credits';
import type * as organizationBillingModule from '@/lib/organizations/organization-billing';
import type * as bouncerClientModule from '@kilocode/web-shared/lib/bouncer/client';
import {
  ensurePaymentMethodStored,
  processStripePaymentEventHook,
  handleUpdateSeatCount,
  isCardFingerprintEligibleForFreeCredits,
  KNOWN_SEAT_PRICE_IDS,
  getStripeSeatsCheckoutUrl,
  getStripeTopUpCheckoutUrl,
} from '@/lib/stripe';

import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { chargeDecide, deliverCreditEventWireBody } from '@kilocode/web-shared/lib/bouncer/client';
import * as kiloPassOrgStripe from '@/lib/kilo-pass-org/stripe-adapter';
import { SEAT_PRODUCT_IDS } from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import {
  type User,
  payment_methods,
  kilo_pass_audit_log,
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
  organizations,
  bouncer_credit_event_outbox,
} from '@kilocode/db/schema';
import { db, pool, seatUpdateLockPool, auto_deleted_at } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestPaymentMethod } from '@kilocode/web-shared/tests/helpers/payment-method.helper';
import { createMemoryServiceFeeAssessmentStore } from '@kilocode/web-shared/tests/helpers/service-fee-assessment-store.helper';
import { eq, and } from 'drizzle-orm';
import Stripe from 'stripe';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { releaseScheduledChangeForSubscription } from '@/lib/kilo-pass/scheduled-change-release';
import {
  KiloPassCadence,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';

import { SERVICE_FEE_ACTIVATION_UNIX_SECONDS } from '@kilocode/web-shared/lib/service-fees/constants';
import type { OrganizationPayerFamily } from '@kilocode/worker-utils/account-access';
import {
  initStripeTestClient,
  sampleStripePaymentMethod,
  sampleStripeCard,
  baseStripeEvent,
  sampleStripeCharge,
  sampleStripeChargeResponse,
  CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID,
} from './stripe-test-helpers';

jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));

// Allow spying on processTopUp / processTopupForOrganization inside stripe.ts.
// The mock delegates to the real implementation by default so existing tests are unaffected.
// We use global `jest` (not the @jest/globals import) because SWC only hoists bare
// `jest.mock(...)` calls — it does NOT hoist `importedJest.mock(...)`.
jest.mock('@kilocode/web-shared/lib/credits', () => {
  const actual = jest.requireActual<typeof creditsModule>('@kilocode/web-shared/lib/credits');
  return {
    __esModule: true,
    ...actual,
    processTopUp: jest.fn((...args: Parameters<typeof actual.processTopUp>) =>
      actual.processTopUp(...args)
    ),
  };
});
jest.mock('@/lib/organizations/organization-billing', () => {
  const actual = jest.requireActual<typeof organizationBillingModule>(
    '@/lib/organizations/organization-billing'
  );
  return {
    __esModule: true,
    ...actual,
    processTopupForOrganization: jest.fn(
      (...args: Parameters<typeof actual.processTopupForOrganization>) =>
        actual.processTopupForOrganization(...args)
    ),
  };
});
jest.mock('@kilocode/web-shared/lib/utils.server', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/utils.server');
  return { ...actual, logExceptInTest: jest.fn(), warnExceptInTest: jest.fn() };
});
jest.mock(
  'tldts',
  () => ({
    getDomain: jest.fn((host: string) => host),
  }),
  { virtual: true }
);
// The webhook's inline bouncer steps are stubbed at the HTTP boundary: delivery fails by default
// (the row stays queued) and the charge gate answers "unavailable" (fail open). Tests that state an
// outcome override these.
jest.mock('@/lib/organizations/paid-seat-coverage', () => ({
  handlePaidSeatCoverageInvoiceEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageChargeRefundEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageCreditNoteEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageDisputeByIdEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageDisputeEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageSubscriptionEvent: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => {
  const actual = jest.requireActual<typeof bouncerClientModule>(
    '@kilocode/web-shared/lib/bouncer/client'
  );
  return {
    __esModule: true,
    ...actual,
    deliverCreditEventWireBody: jest.fn(async () => ({
      delivered: false,
      permanent: false,
      status: null,
      error: 'TypeError',
    })),
    chargeDecide: jest.fn(async () => null),
  };
});
let client: Stripe;
beforeAll(async () => {
  client = await initStripeTestClient();
});

describe('ensurePaymentMethodStored', () => {
  let testUser: User;
  let mockStripePaymentMethod: Stripe.PaymentMethod;

  beforeEach(async () => {
    testUser = await insertTestUser();
    mockStripePaymentMethod = sampleStripePaymentMethod();
    mockStripePaymentMethod.customer = testUser.stripe_customer_id;
  });

  test('should not log canary user identifier or card fingerprint when storing a payment method', async () => {
    const canaryUserId = 'canary-user-identifier-4f2a9c';
    const canaryFingerprint = 'canary-card-fingerprint-9c7e1b';
    const canaryUser = await insertTestUser({ id: canaryUserId });
    const canaryPaymentMethod = sampleStripePaymentMethod();
    canaryPaymentMethod.customer = canaryUser.stripe_customer_id;
    canaryPaymentMethod.card = {
      ...canaryPaymentMethod.card!,
      fingerprint: canaryFingerprint,
    };
    const logMock = jest.mocked(logExceptInTest);
    logMock.mockClear();

    const result = await ensurePaymentMethodStored(canaryUserId, canaryPaymentMethod);

    expect(result?.stripe_fingerprint).toBe(canaryFingerprint);
    const stored = await db.query.payment_methods.findFirst({
      where: and(
        eq(payment_methods.user_id, canaryUserId),
        eq(payment_methods.stripe_id, canaryPaymentMethod.id)
      ),
    });
    expect(stored?.stripe_fingerprint).toBe(canaryFingerprint);
    expect(logMock).toHaveBeenCalled();
    const loggedText = logMock.mock.calls.map(call => JSON.stringify(call)).join('\n');
    expect(loggedText).not.toContain(canaryFingerprint);
    expect(loggedText).not.toContain(canaryUserId);
  });

  test('should create a new payment method when it does not exist', async () => {
    const headers = {
      http_x_forwarded_for: '192.168.1.1',
      http_x_vercel_ip_city: 'San Francisco',
      http_x_vercel_ip_country: 'US',
      http_x_vercel_ip_latitude: 37.7749,
      http_x_vercel_ip_longitude: -122.4194,
      http_x_vercel_ja4_digest: 'test_digest',
      http_user_agent: 'Mozilla/5.0 (test)',
    };

    const result = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod, headers);

    expect(result).not.toBeNull();
    expect(result?.user_id).toBe(testUser.id);
    expect(result?.stripe_id).toBe(mockStripePaymentMethod.id);
    expect(result?.stripe_fingerprint).toBe(mockStripePaymentMethod.card?.fingerprint);
    expect(result?.last4).toBe('4242');
    expect(result?.brand).toBe('visa');
    expect(result?.type).toBe('card');
    expect(result?.eligible_for_free_credits).toBe(true);
    expect(result?.http_x_forwarded_for).toBe(headers.http_x_forwarded_for);
    expect(result?.http_x_vercel_ip_city).toBe(headers.http_x_vercel_ip_city);
    expect(result?.http_x_vercel_ip_country).toBe(headers.http_x_vercel_ip_country);
    expect(result?.http_x_vercel_ip_latitude).toBe(headers.http_x_vercel_ip_latitude);
    expect(result?.http_x_vercel_ip_longitude).toBe(headers.http_x_vercel_ip_longitude);
    expect(result?.http_x_vercel_ja4_digest).toBe(headers.http_x_vercel_ja4_digest);
  });

  // This test verifies that when directly calling ensurePaymentMethodStored with a payment method
  // that already exists in the database but is soft-deleted, it will restore the payment method
  // and update its data with the latest information from Stripe
  test('should restore a soft-deleted payment method when directly storing the same payment method', async () => {
    const existingPaymentMethod = {
      ...createTestPaymentMethod(testUser.id),
      stripe_id: mockStripePaymentMethod.id,
      stripe_fingerprint: mockStripePaymentMethod.card?.fingerprint ?? undefined,
      last4: '1111', // Old value
      brand: 'mastercard', // Old value
      deleted_at: new Date().toISOString(), // Soft deleted
    };
    const insertResult = await db.insert(payment_methods).values(existingPaymentMethod).returning();
    const insertedPaymentMethod = insertResult[0];

    const result = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    expect(result).not.toBeNull();
    expect(result?.id).toBe(insertedPaymentMethod.id);
    expect(result?.deleted_at).toBeNull(); // Should be restored
    expect(result?.last4).toBe('4242'); // Should be updated
    expect(result?.brand).toBe('visa'); // Should be updated
    expect(result?.stripe_data).toEqual(mockStripePaymentMethod); // Should be updated
    expect(result?.eligible_for_free_credits).toBe(true); // Should remain true
  });

  test('should set eligible_for_free_credits to false when fingerprint is already used by another user', async () => {
    const anotherUser = await insertTestUser();
    const otherMockPaymentMethod = {
      ...mockStripePaymentMethod,
      id: 'pm_other_123',
    };
    const existingPaymentMethod = {
      ...createTestPaymentMethod(anotherUser.id),
      stripe_id: otherMockPaymentMethod.id,
      stripe_fingerprint: otherMockPaymentMethod.card?.fingerprint ?? undefined,
    };
    await db.insert(payment_methods).values(existingPaymentMethod);

    const result = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    expect(result).not.toBeNull();
    expect(result?.eligible_for_free_credits).toBe(false);
  });

  test('should set eligible_for_free_credits to false when card has no fingerprint', async () => {
    if (mockStripePaymentMethod.card) {
      mockStripePaymentMethod.card.fingerprint = null;
    }

    const result = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    expect(result).not.toBeNull();
    expect(result?.eligible_for_free_credits).toBe(false);
    expect(result?.stripe_fingerprint).toBeNull();
  });

  test('should handle payment methods without card data', async () => {
    mockStripePaymentMethod.card = undefined;
    mockStripePaymentMethod.type = 'bank_account' as Stripe.PaymentMethod.Type;

    const result = await ensurePaymentMethodStored(
      testUser.id,
      mockStripePaymentMethod as unknown as Stripe.PaymentMethod
    );

    expect(result).not.toBeNull();
    expect(result?.stripe_fingerprint).toBeNull();
    expect(result?.last4).toBeNull();
    expect(result?.brand).toBeNull();
    expect(result?.three_d_secure_supported).toBeNull();
    expect(result?.type).toBe('bank_account');
    expect(result?.eligible_for_free_credits).toBe(false);
  });

  test('should handle missing and partial headers gracefully', async () => {
    const resultMissing = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    expect(resultMissing).not.toBeNull();
    expect(resultMissing?.http_x_forwarded_for).toBeNull();
    expect(resultMissing?.http_x_vercel_ip_city).toBeNull();
    expect(resultMissing?.http_x_vercel_ip_country).toBeNull();
    expect(resultMissing?.http_x_vercel_ip_latitude).toBeNull();
    expect(resultMissing?.http_x_vercel_ip_longitude).toBeNull();
    expect(resultMissing?.http_x_vercel_ja4_digest).toBeNull();

    const partialHeaders = {
      http_x_forwarded_for: '192.168.1.1',
      http_x_vercel_ip_city: null,
      http_x_vercel_ip_country: 'US',
      http_x_vercel_ip_latitude: null,
      http_x_vercel_ip_longitude: null,
      http_x_vercel_ja4_digest: null,
      http_user_agent: null,
    };

    const uniquePaymentMethod = sampleStripePaymentMethod();
    uniquePaymentMethod.id = 'pm_test_partial_headers_' + Math.random();
    uniquePaymentMethod.customer = testUser.stripe_customer_id;

    const resultPartial = await ensurePaymentMethodStored(
      testUser.id,
      uniquePaymentMethod,
      partialHeaders
    );

    expect(resultPartial).not.toBeNull();
    expect(resultPartial?.http_x_forwarded_for).toBe('192.168.1.1');
    expect(resultPartial?.http_x_vercel_ip_city).toBeNull();
    expect(resultPartial?.http_x_vercel_ip_country).toBe('US');
    expect(resultPartial?.http_x_vercel_ip_latitude).toBeNull();
    expect(resultPartial?.http_x_vercel_ip_longitude).toBeNull();
    expect(resultPartial?.http_x_vercel_ja4_digest).toBeNull();
  });

  test('should capture exception and return null on database error', async () => {
    const uniquePaymentMethod = sampleStripePaymentMethod();
    uniquePaymentMethod.customer = testUser.stripe_customer_id;
    uniquePaymentMethod.id = null!;
    const result = await ensurePaymentMethodStored(testUser.id, uniquePaymentMethod);
    expect(result).toBeNull();
  });

  test('should handle unique constraint violation gracefully', async () => {
    mockStripePaymentMethod.id = 'pm_test_unique_constraint_' + Math.random();
    if (mockStripePaymentMethod.card) {
      mockStripePaymentMethod.card.last4 = '1111';
      mockStripePaymentMethod.card.brand = 'mastercard';
    }

    await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    // For the updated payment method, we need to modify the same object
    // since we're simulating an update to the same payment method ID
    if (mockStripePaymentMethod.card) {
      mockStripePaymentMethod.card.last4 = '2222';
      mockStripePaymentMethod.card.brand = 'amex';
    }

    const result = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    expect(result).not.toBeNull();
    expect(result?.stripe_id).toBe(mockStripePaymentMethod.id);
    expect(result?.last4).toBe('2222');
    expect(result?.brand).toBe('amex');
  });

  test('should update organization_id when the existing row has none', async () => {
    const org = await createOrganization(`PM org mismatch ${crypto.randomUUID()}`, testUser.id);
    const first = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);
    expect(first).not.toBeNull();
    expect(first?.organization_id).toBeNull();

    const second = await ensurePaymentMethodStored(
      testUser.id,
      mockStripePaymentMethod,
      undefined,
      org.id
    );

    expect(second).not.toBeNull();
    expect(second?.id).toBe(first!.id);
    expect(second?.organization_id).toBe(org.id);
  });

  test('should update organization_id when the existing row belongs to another organization', async () => {
    const orgA = await createOrganization(`PM org A ${crypto.randomUUID()}`, testUser.id);
    const orgB = await createOrganization(`PM org B ${crypto.randomUUID()}`, testUser.id);
    const first = await ensurePaymentMethodStored(
      testUser.id,
      mockStripePaymentMethod,
      undefined,
      orgA.id
    );
    expect(first).not.toBeNull();
    expect(first?.organization_id).toBe(orgA.id);

    const second = await ensurePaymentMethodStored(
      testUser.id,
      mockStripePaymentMethod,
      undefined,
      orgB.id
    );

    expect(second).not.toBeNull();
    expect(second?.id).toBe(first!.id);
    expect(second?.organization_id).toBe(orgB.id);
  });

  test('should preserve organization_id when organizationId is omitted', async () => {
    const org = await createOrganization(`PM org keep ${crypto.randomUUID()}`, testUser.id);
    const first = await ensurePaymentMethodStored(
      testUser.id,
      mockStripePaymentMethod,
      undefined,
      org.id
    );
    expect(first).not.toBeNull();

    const second = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    expect(second).not.toBeNull();
    expect(second?.id).toBe(first!.id);
    expect(second?.organization_id).toBe(org.id);
  });

  test('should handle concurrent inserts for the same (user_id, stripe_id)', async () => {
    const results = await Promise.all([
      ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod),
      ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod),
    ]);

    expect(results[0]).not.toBeNull();
    expect(results[1]).not.toBeNull();
    expect(results[0]?.id).toBe(results[1]?.id);

    const rows = await db.query.payment_methods.findMany({
      where: and(
        eq(payment_methods.user_id, testUser.id),
        eq(payment_methods.stripe_id, mockStripePaymentMethod.id)
      ),
    });
    expect(rows).toHaveLength(1);
  });

  test('should correctly check for existing fingerprints across deleted records', async () => {
    mockStripePaymentMethod.id = 'pm_deleted_123';

    const storedMethod = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);
    expect(storedMethod).not.toBeNull();
    await db
      .update(payment_methods)
      .set({ ...auto_deleted_at })
      .where(eq(payment_methods.id, storedMethod!.id));

    const userB = await insertTestUser();
    const userB_card = sampleStripePaymentMethod();
    userB_card.id = 'pm_test_deleted_check';
    userB_card.card!.fingerprint = mockStripePaymentMethod.card!.fingerprint; // Same fingerprint as userA
    userB_card.customer = userB.stripe_customer_id;

    const result = await ensurePaymentMethodStored(userB.id, userB_card);

    expect(result).not.toBeNull();
    // Should still be false because we check withDeleted: true
    expect(result?.eligible_for_free_credits).toBe(false);
  });

  test('should handle complex card data correctly', async () => {
    mockStripePaymentMethod.card = {
      ...sampleStripeCard(),
      three_d_secure_usage: {
        supported: false,
      },
      funding: 'debit',
      checks: {
        address_line1_check: 'pass',
        address_postal_code_check: 'fail',
        cvc_check: 'unavailable',
      },
      regulated_status: 'regulated',
    };
    mockStripePaymentMethod.billing_details = {
      address: {
        city: 'New York',
        country: 'US',
        line1: '123 Main St',
        line2: 'Apt 4B',
        postal_code: '10001',
        state: 'NY',
      },
      email: 'test@example.com',
      name: 'John Doe',
      phone: '+1234567890',
      tax_id: null,
    };

    const result = await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    expect(result).not.toBeNull();
    expect(result?.three_d_secure_supported).toBe(false);
    expect(result?.funding).toBe('debit');
    expect(result?.address_line1_check_status).toBe('pass');
    expect(result?.postal_code_check_status).toBe('fail');
    expect(result?.address_line1).toBe('123 Main St');
    expect(result?.address_line2).toBe('Apt 4B');
    expect(result?.address_city).toBe('New York');
    expect(result?.address_state).toBe('NY');
    expect(result?.address_zip).toBe('10001');
    expect(result?.address_country).toBe('US');
    expect(result?.name).toBe('John Doe');
    expect(result?.regulated_status).toBe('regulated');
    expect(result?.stripe_data).toEqual(mockStripePaymentMethod);

    await db.delete(payment_methods).where(eq(payment_methods.user_id, testUser.id));
  });
});

describe('releaseScheduledChangeForSubscription', () => {
  test('only the caller that claims the row releases Stripe under concurrent reads', async () => {
    const scheduledChangeId = crypto.randomUUID();
    const stripeSubId = `sub_release_helper_concurrent_${Math.random()}`;
    const scheduleId = `sched_release_helper_concurrent_${Math.random()}`;
    const user = await insertTestUser({
      google_user_email: 'kilo-pass-release-helper-concurrent@example.com',
    });
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      current_streak_months: 1,
      started_at: '2026-01-01T00:00:00.000Z',
    });
    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Monthly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: scheduleId,
      effective_at: '2026-02-01T00:00:00.000Z',
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const realFindFirst = db.query.kilo_pass_scheduled_changes.findFirst.bind(
      db.query.kilo_pass_scheduled_changes
    );
    let readers = 0;
    let releaseReaders: (() => void) | null = null;
    const bothRead = new Promise<void>(resolve => {
      releaseReaders = resolve;
    });
    const concurrentDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'query') return Reflect.get(target, property, receiver);
        return {
          ...target.query,
          kilo_pass_scheduled_changes: {
            ...target.query.kilo_pass_scheduled_changes,
            findFirst: async (...args: Parameters<typeof realFindFirst>) => {
              const row = await realFindFirst(...args);
              readers += 1;
              if (readers === 2) releaseReaders?.();
              await bothRead;
              return row;
            },
          },
        };
      },
    });
    const release = jest.fn(async (_scheduleId: string) => ({}));
    const retrieve = jest.fn(async (_scheduleId: string) => ({ status: 'released' }));
    const params = {
      dbOrTx: concurrentDb,
      stripe: { subscriptionSchedules: { release, retrieve } },
      stripeSubscriptionId: stripeSubId,
      reason: 'cancel_scheduled_change' as const,
    };

    await Promise.all([
      releaseScheduledChangeForSubscription(params),
      releaseScheduledChangeForSubscription(params),
    ]);

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(scheduleId);
    const row = await db.query.kilo_pass_scheduled_changes.findFirst({
      where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
    });
    expect(row?.status).toBe(KiloPassScheduledChangeStatus.Released);
    expect(row?.deleted_at).not.toBeNull();
  });

  test('a concurrent caller does not report success while the claimed release fails', async () => {
    const scheduledChangeId = crypto.randomUUID();
    const stripeSubId = `sub_release_helper_concurrent_failure_${Math.random()}`;
    const scheduleId = `sched_release_helper_concurrent_failure_${Math.random()}`;
    const user = await insertTestUser({
      google_user_email: 'kilo-pass-release-helper-concurrent-failure@example.com',
    });
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      current_streak_months: 1,
      started_at: '2026-01-01T00:00:00.000Z',
    });
    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Monthly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: scheduleId,
      effective_at: '2026-02-01T00:00:00.000Z',
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const realFindFirst = db.query.kilo_pass_scheduled_changes.findFirst.bind(
      db.query.kilo_pass_scheduled_changes
    );
    let readers = 0;
    let releaseReaders: (() => void) | null = null;
    const bothRead = new Promise<void>(resolve => {
      releaseReaders = resolve;
    });
    const concurrentDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'query') return Reflect.get(target, property, receiver);
        return {
          ...target.query,
          kilo_pass_scheduled_changes: {
            ...target.query.kilo_pass_scheduled_changes,
            findFirst: async (...args: Parameters<typeof realFindFirst>) => {
              const row = await realFindFirst(...args);
              readers += 1;
              if (readers === 2) releaseReaders?.();
              await bothRead;
              return row;
            },
          },
        };
      },
    });
    let markClaimObserved: (() => void) | null = null;
    const claimObserved = new Promise<void>(resolve => {
      markClaimObserved = resolve;
    });
    const release = jest.fn(async (_scheduleId: string) => {
      // Keep the winning release in flight until the other caller observes its claim.
      await claimObserved;
      throw new Error('stripe release failed');
    });
    const retrieve = jest.fn(async (_scheduleId: string) => {
      markClaimObserved?.();
      return { status: 'active' };
    });
    const params = {
      dbOrTx: concurrentDb,
      stripe: { subscriptionSchedules: { release, retrieve } },
      stripeSubscriptionId: stripeSubId,
      reason: 'cancel_scheduled_change' as const,
    };

    const results = await Promise.allSettled([
      releaseScheduledChangeForSubscription(params),
      releaseScheduledChangeForSubscription(params),
    ]);

    expect(results.every(result => result.status === 'rejected')).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    const row = await db.query.kilo_pass_scheduled_changes.findFirst({
      where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
    });
    expect(row?.status).toBe(KiloPassScheduledChangeStatus.NotStarted);
    expect(row?.deleted_at).toBeNull();
  });

  test('soft-deletes first and reverts the delete if Stripe release fails', async () => {
    const scheduledChangeId = crypto.randomUUID();
    const stripeSubId = `sub_release_helper_${Math.random()}`;
    const scheduleId = `sched_release_helper_${Math.random()}`;

    const user = await insertTestUser({
      google_user_email: 'kilo-pass-release-helper-revert@example.com',
    });

    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      current_streak_months: 1,
      started_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      ended_at: null,
      next_yearly_issue_at: null,
    });

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Monthly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: scheduleId,
      effective_at: new Date('2026-02-01T00:00:00.000Z').toISOString(),
      status: KiloPassScheduledChangeStatus.NotStarted,
      deleted_at: null,
    });

    const stripeMock = {
      subscriptionSchedules: {
        release: jest.fn(async () => {
          throw new Error('stripe release failed');
        }),
      },
    };

    await expect(
      releaseScheduledChangeForSubscription({
        dbOrTx: db,
        stripe: stripeMock,
        stripeSubscriptionId: stripeSubId,
        kiloUserIdIfMissingRow: user.id,
        reason: 'cancel_scheduled_change',
      })
    ).rejects.toThrow('stripe release failed');

    const row = await db.query.kilo_pass_scheduled_changes.findFirst({
      where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
    });
    expect(row).toBeTruthy();
    expect(row?.deleted_at).toBeNull();
  });

  test('releasing a specific schedule id does not release the active DB schedule if they differ', async () => {
    const scheduledChangeId = crypto.randomUUID();
    const stripeSubId = `sub_release_helper_mismatch_${Math.random()}`;
    const activeScheduleId = `sched_active_${Math.random()}`;
    const orphanScheduleId = `sched_orphan_${Math.random()}`;

    const user = await insertTestUser({
      google_user_email: 'kilo-pass-release-helper-mismatch@example.com',
    });

    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      current_streak_months: 1,
      started_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      ended_at: null,
      next_yearly_issue_at: null,
    });

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Monthly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: activeScheduleId,
      effective_at: new Date('2026-02-01T00:00:00.000Z').toISOString(),
      status: KiloPassScheduledChangeStatus.NotStarted,
      deleted_at: null,
    });

    const release = jest.fn(async (_scheduleId: string) => ({}));
    const stripeMock = {
      subscriptionSchedules: {
        release,
      },
    };

    await releaseScheduledChangeForSubscription({
      dbOrTx: db,
      stripe: stripeMock,
      stripeEventId: 'evt_release_helper_mismatch',
      stripeSubscriptionId: stripeSubId,
      stripeScheduleIdIfMissingRow: orphanScheduleId,
      kiloUserIdIfMissingRow: user.id,
      reason: 'schedule_change_creation_failed',
    });

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(orphanScheduleId);
    expect(release).not.toHaveBeenCalledWith(activeScheduleId);

    const row = await db.query.kilo_pass_scheduled_changes.findFirst({
      where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
    });
    expect(row).toBeTruthy();
    expect(row?.deleted_at).toBeNull();
    expect(row?.status).toBe(KiloPassScheduledChangeStatus.NotStarted);

    const auditLog = await db.query.kilo_pass_audit_log.findFirst({
      where: eq(kilo_pass_audit_log.stripe_event_id, 'evt_release_helper_mismatch'),
    });
    expect(auditLog?.payload_json).toEqual(
      expect.objectContaining({
        note: 'released_schedule_id_mismatch',
        scheduleId: orphanScheduleId,
        activeScheduleId,
      })
    );
  });
});

describe('isCardFingerprintEligibleForFreeCredits', () => {
  let testUser: User;
  let anotherUser: User;

  beforeEach(async () => {
    testUser = await insertTestUser();
    anotherUser = await insertTestUser();
  });

  test('should return false for null fingerprint', async () => {
    const result = await isCardFingerprintEligibleForFreeCredits(null, testUser.id);
    expect(result).toBe(false);
  });

  test('should return false for undefined fingerprint', async () => {
    const result = await isCardFingerprintEligibleForFreeCredits(undefined, testUser.id);
    expect(result).toBe(false);
  });

  test('should return false for empty string fingerprint', async () => {
    const result = await isCardFingerprintEligibleForFreeCredits('', testUser.id);
    expect(result).toBe(false);
  });

  test('should return true for valid fingerprint with no existing payment methods', async () => {
    const uniqueFingerprint = `test_fingerprint_${Date.now()}_${Math.random()}`;
    const result = await isCardFingerprintEligibleForFreeCredits(uniqueFingerprint, testUser.id);
    expect(result).toBe(true);
  });

  test('should return true when fingerprint exists only for the same user', async () => {
    const fingerprint = `test_fingerprint_same_user_${Date.now()}`;

    // Create payment method for the same user
    const paymentMethod = {
      ...createTestPaymentMethod(testUser.id),
      stripe_fingerprint: fingerprint,
    };
    await db.insert(payment_methods).values(paymentMethod);

    const result = await isCardFingerprintEligibleForFreeCredits(fingerprint, testUser.id);
    expect(result).toBe(true);
  });

  test('should return false when fingerprint exists for a different user', async () => {
    const fingerprint = `test_fingerprint_different_user_${Date.now()}`;

    // Create payment method for a different user
    const paymentMethod = {
      ...createTestPaymentMethod(anotherUser.id),
      stripe_fingerprint: fingerprint,
    };
    await db.insert(payment_methods).values(paymentMethod);

    const result = await isCardFingerprintEligibleForFreeCredits(fingerprint, testUser.id);
    expect(result).toBe(false);
  });

  test('should return false when fingerprint exists for different user even if soft-deleted', async () => {
    const fingerprint = `test_fingerprint_soft_deleted_${Date.now()}`;

    // Create soft-deleted payment method for a different user
    const paymentMethod = {
      ...createTestPaymentMethod(anotherUser.id),
      stripe_fingerprint: fingerprint,
      deleted_at: new Date().toISOString(),
    };
    await db.insert(payment_methods).values(paymentMethod);

    const result = await isCardFingerprintEligibleForFreeCredits(fingerprint, testUser.id);
    expect(result).toBe(false);
  });
});

describe('getStripeInvoicesPage', () => {
  test('returns hasMore, entries, and nextCursor from the last invoice', async () => {
    const invoices = [
      {
        id: 'in_page_1',
        object: 'invoice',
        number: 'INV-1',
        status: 'paid',
        amount_due: 100,
        currency: 'usd',
        created: 1000,
        hosted_invoice_url: null,
        invoice_pdf: null,
        lines: { data: [] },
      },
      {
        id: 'in_page_2',
        object: 'invoice',
        number: 'INV-2',
        status: 'paid',
        amount_due: 200,
        currency: 'usd',
        created: 2000,
        hosted_invoice_url: null,
        invoice_pdf: null,
        lines: { data: [] },
      },
    ] as unknown as Stripe.Invoice[];

    try {
      jest.resetModules();
      await jest.isolateModulesAsync(async () => {
        const stripe = await import('@/lib/stripe');
        const client = await (
          await import('@kilocode/web-shared/lib/stripe-client')
        ).getStripeClient();

        const listSpy = jest.spyOn(client.invoices, 'list').mockResolvedValue({
          data: invoices,
          has_more: true,
        } as unknown as Awaited<ReturnType<typeof client.invoices.list>>);

        const result = await stripe.getStripeInvoicesPage('cus_page_test');

        expect(listSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            customer: 'cus_page_test',
            limit: 25,
            expand: ['data.lines.data'],
          })
        );
        expect(result.hasMore).toBe(true);
        expect(result.entries).toHaveLength(2);
        expect(result.nextCursor).toBe('in_page_2');

        listSpy.mockRestore();
      });
    } finally {
      jest.resetModules();
    }
  });

  test('returns no cursor on a full final page', async () => {
    const invoices = [
      {
        id: 'in_final',
        object: 'invoice',
        number: 'INV-9',
        status: 'paid',
        amount_due: 100,
        currency: 'usd',
        created: 1000,
        hosted_invoice_url: null,
        invoice_pdf: null,
        lines: { data: [] },
      },
    ] as unknown as Stripe.Invoice[];

    try {
      jest.resetModules();
      await jest.isolateModulesAsync(async () => {
        const stripe = await import('@/lib/stripe');
        const client = await (
          await import('@kilocode/web-shared/lib/stripe-client')
        ).getStripeClient();

        const listSpy = jest.spyOn(client.invoices, 'list').mockResolvedValue({
          data: invoices,
          has_more: false,
        } as unknown as Awaited<ReturnType<typeof client.invoices.list>>);

        const result = await stripe.getStripeInvoicesPage('cus_page_test');

        expect(result.hasMore).toBe(false);
        expect(result.entries).toHaveLength(1);
        expect(result.nextCursor).toBeNull();

        listSpy.mockRestore();
      });
    } finally {
      jest.resetModules();
    }
  });

  test('passes starting_after and date threshold through to Stripe', async () => {
    try {
      jest.resetModules();
      await jest.isolateModulesAsync(async () => {
        const stripe = await import('@/lib/stripe');
        const client = await (
          await import('@kilocode/web-shared/lib/stripe-client')
        ).getStripeClient();

        const listSpy = jest.spyOn(client.invoices, 'list').mockResolvedValue({
          data: [],
          has_more: false,
        } as unknown as Awaited<ReturnType<typeof client.invoices.list>>);

        const threshold = new Date('2026-01-01T00:00:00.000Z');
        const result = await stripe.getStripeInvoicesPage('cus_page_test', threshold, 'in_cursor');

        expect(listSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            customer: 'cus_page_test',
            limit: 25,
            starting_after: 'in_cursor',
            created: { gte: Math.floor(threshold.getTime() / 1000) },
          })
        );
        expect(result.hasMore).toBe(false);
        expect(result.entries).toEqual([]);
        expect(result.nextCursor).toBeNull();

        listSpy.mockRestore();
      });
    } finally {
      jest.resetModules();
    }
  });
});

describe('getStripeInvoices', () => {
  test('getStripeInvoices expands only invoice lines', async () => {
    try {
      jest.resetModules();
      await jest.isolateModulesAsync(async () => {
        const stripe = await import('@/lib/stripe');
        const client = await (
          await import('@kilocode/web-shared/lib/stripe-client')
        ).getStripeClient();

        const listSpy = jest.spyOn(client.invoices, 'list').mockResolvedValue({
          data: [],
        } as unknown as Awaited<ReturnType<typeof client.invoices.list>>);

        await stripe.getStripeInvoices('cus_list_test');

        expect(listSpy).toHaveBeenCalledWith({
          customer: 'cus_list_test',
          limit: 100,
          expand: ['data.lines.data'],
        });

        listSpy.mockRestore();
      });
    } finally {
      jest.resetModules();
    }
  });
});

describe('handleUpdateSeatCount organization Kilo Pass service fee', () => {
  const subscriptionId = 'sub_seat_capacity_fee';
  const seatItemId = 'si_seat_paid';
  const passItemId = 'si_pass';
  const seatPriceId = 'price_test_seat_capacity';
  const prorationDate = SERVICE_FEE_ACTIVATION_UNIX_SECONDS;
  const now = new Date(prorationDate * 1000);
  const seatProductId = [...SEAT_PRODUCT_IDS][0] ?? 'prod_seat';
  let actor: User;
  let organizationId: string;

  function memoryStore() {
    return createMemoryServiceFeeAssessmentStore();
  }

  function invoiceLine(params: {
    id: string;
    amount: number;
    priceId: string;
    productId: string;
    subscriptionItem: string;
  }): Stripe.InvoiceLineItem {
    return {
      id: params.id,
      object: 'line_item',
      amount: params.amount,
      currency: 'usd',
      description: params.subscriptionItem,
      discountable: true,
      discount_amounts: null,
      discounts: [],
      invoice: 'in_preview',
      livemode: false,
      metadata: {},
      parent: {
        type: 'subscription_item_details',
        invoice_item_details: null,
        subscription_item_details: {
          invoice_item: null,
          proration: true,
          proration_details: { credited_items: null },
          subscription: subscriptionId,
          subscription_item: params.subscriptionItem,
        },
      },
      period: { start: prorationDate, end: prorationDate + 86_400 },
      pretax_credit_amounts: null,
      pricing: {
        type: 'price_details',
        unit_amount_decimal: Stripe.Decimal.from(params.amount),
        price_details: { price: params.priceId, product: params.productId },
      },
      quantity: 10,
      quantity_decimal: Stripe.Decimal.from(10),
      subtotal: params.amount,
      subscription: subscriptionId,
      taxes: null,
    } as Stripe.InvoiceLineItem;
  }

  function mixedLines() {
    return [
      invoiceLine({
        id: 'il_seat',
        amount: 8_000,
        priceId: seatPriceId,
        productId: seatProductId,
        subscriptionItem: seatItemId,
      }),
      invoiceLine({
        id: 'il_pass',
        amount: 3_000,
        priceId: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID,
        productId: 'prod_kilo_pass',
        subscriptionItem: passItemId,
      }),
    ];
  }

  function orgSubscription(overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
    return {
      id: subscriptionId,
      object: 'subscription',
      status: 'active',
      customer: 'cus_seat_capacity',
      metadata: {
        type: 'kilo-pass-org',
        organizationId,
        kiloUserId: actor.id,
        tier: 'tier_19',
        cadence: 'monthly',
        seats: '10',
      },
      items: {
        object: 'list',
        data: [
          {
            id: seatItemId,
            quantity: 5,
            current_period_start: prorationDate,
            current_period_end: prorationDate + 2_592_000,
            price: {
              id: seatPriceId,
              product: seatProductId,
              unit_amount: 2_900,
              recurring: { interval: 'month' },
            },
          },
          {
            id: passItemId,
            quantity: 5,
            current_period_start: prorationDate,
            current_period_end: prorationDate + 2_592_000,
            price: { id: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID, product: 'prod_kilo_pass' },
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
      ...overrides,
    } as Stripe.Subscription;
  }

  function previewInvoice(lines = mixedLines()): Stripe.Invoice {
    return {
      id: 'in_preview',
      object: 'invoice',
      created: prorationDate,
      status: 'draft',
      currency: 'usd',
      customer: 'cus_seat_capacity',
      lines: {
        object: 'list',
        data: lines,
        has_more: false,
        url: '/v1/invoices/upcoming/lines',
      },
    } as Stripe.Invoice;
  }

  function draftInvoice(lines = mixedLines()): Stripe.Invoice {
    return {
      ...previewInvoice(lines),
      id: 'in_actual',
      status: 'draft',
    } as Stripe.Invoice;
  }

  beforeEach(async () => {
    KNOWN_SEAT_PRICE_IDS.add(seatPriceId);
    jest.spyOn(client.invoices, 'list').mockResolvedValue({
      object: 'list',
      data: [],
      has_more: false,
      url: '/v1/invoices',
    } as never);
    jest.spyOn(client.invoiceItems, 'list').mockResolvedValue({
      object: 'list',
      data: [],
      has_more: false,
      url: '/v1/invoiceitems',
    } as never);
    actor = await insertTestUser();
    const organization = await createOrganization(`Seat capacity fee ${Date.now()}`, actor.id);
    organizationId = organization.id;
  });

  afterEach(() => {
    KNOWN_SEAT_PRICE_IDS.delete(seatPriceId);
    jest.restoreAllMocks();
  });

  test('preview and update share proration_date and exclude seat amount', async () => {
    const store = memoryStore();
    const retrieve = jest
      .spyOn(client.subscriptions, 'retrieve')
      .mockResolvedValue(orgSubscription() as never);
    const createPreview = jest
      .spyOn(client.invoices, 'createPreview')
      .mockResolvedValue(previewInvoice() as never);
    const update = jest.spyOn(client.subscriptions, 'update').mockResolvedValue({
      ...orgSubscription(),
      latest_invoice: draftInvoice(),
    } as never);
    const createItem = jest.spyOn(client.invoiceItems, 'create').mockResolvedValue({
      id: 'ii_fee',
      amount: 150,
    } as never);
    const finalize = jest.spyOn(client.invoices, 'finalizeInvoice').mockResolvedValue({
      ...draftInvoice(),
      status: 'open',
    } as never);
    jest.spyOn(client.invoices, 'pay').mockResolvedValue({
      ...draftInvoice(),
      status: 'paid',
      parent: {
        type: 'subscription_details',
        quote_details: null,
        subscription_details: { subscription: subscriptionId },
      },
    } as never);

    await handleUpdateSeatCount(subscriptionId, 10, 5, {
      now,
      store,
      getOrganizationPurchaseChannel: async () => 'self_serve',
      resolveTaxInput: async () => ({
        source: 'price',
        taxBehavior: 'exclusive',
      }),
      sendAlert: async () => undefined,
    });

    expect(createPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        subscription: subscriptionId,
        subscription_details: expect.objectContaining({
          proration_date: prorationDate,
          items: [
            { id: seatItemId, quantity: 10 },
            { id: passItemId, quantity: 10 },
          ],
        }),
      })
    );
    expect(update).toHaveBeenCalledWith(
      subscriptionId,
      expect.objectContaining({
        proration_date: prorationDate,
        proration_behavior: 'always_invoice',
        expand: ['latest_invoice.lines'],
      }),
      expect.any(Object)
    );
    expect(update.mock.calls[0]?.[1]).not.toHaveProperty('metadata');
    expect(createItem).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 150,
        discountable: false,
      })
    );
    expect(createItem.mock.calls[0]?.[0]).not.toEqual(
      expect.objectContaining({ invoice: 'in_actual' })
    );
    expect(
      await store.findByAssessmentKey(
        kiloPassOrgStripe.createSeatCapacityServiceFeeAssessmentKey({
          subscriptionId,
          prorationDate,
          paidSeatQuantity: 10,
        })
      )
    ).toMatchObject({
      eligibleSubtotalMinor: 3_000,
      expectedFeeMinor: 150,
      chargedFeeMinor: 150,
      outcome: 'charged',
    });
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalled();
  });

  test('seat-only updates do not preview or persist an assessment', async () => {
    const store = memoryStore();
    const insert = jest.spyOn(store, 'insert');
    jest.spyOn(client.subscriptions, 'retrieve').mockResolvedValue({
      id: subscriptionId,
      object: 'subscription',
      status: 'active',
      metadata: {
        type: 'seats',
        kiloUserId: actor.id,
        organizationId,
        seats: '10',
      },
      items: {
        data: [
          {
            id: seatItemId,
            quantity: 5,
            current_period_start: prorationDate,
            current_period_end: prorationDate + 2_592_000,
            price: {
              id: seatPriceId,
              product: seatProductId,
              unit_amount: 2_900,
              recurring: { interval: 'month' },
            },
          },
        ],
      },
    } as never);
    const createPreview = jest.spyOn(client.invoices, 'createPreview');
    jest.spyOn(client.subscriptions, 'update').mockResolvedValue({
      id: subscriptionId,
      object: 'subscription',
      status: 'active',
      metadata: {
        type: 'seats',
        kiloUserId: actor.id,
        organizationId,
        seats: '10',
      },
      items: {
        data: [
          {
            id: seatItemId,
            quantity: 10,
            current_period_start: prorationDate,
            current_period_end: prorationDate + 2_592_000,
            price: {
              id: seatPriceId,
              product: seatProductId,
              unit_amount: 2_900,
              recurring: { interval: 'month' },
            },
          },
        ],
      },
      latest_invoice: {
        id: 'in_seat_only_paid',
        status: 'paid',
        amount_paid: 14_500,
        parent: { subscription_details: { subscription: subscriptionId } },
        lines: { data: [] },
      },
    } as never);

    await expect(handleUpdateSeatCount(subscriptionId, 10, 5, { now, store })).resolves.toEqual(
      expect.objectContaining({ success: true })
    );
    expect(createPreview).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  describe('with an attached cancellation schedule', () => {
    const periodEnd = prorationDate + 2_592_000;
    const nextPeriodEnd = periodEnd + 2_592_000;

    function cancellationSchedule(
      phases: { start: number; end: number; items: { price: string; quantity: number }[] }[],
      metadata: Record<string, string> = { origin: 'kilo-pass-org-cancellation' }
    ): Stripe.SubscriptionSchedule {
      return {
        id: 'sub_sched_cancel',
        object: 'subscription_schedule',
        status: 'active',
        metadata,
        current_phase: { start_date: prorationDate, end_date: periodEnd },
        phases: phases.map(phase => ({
          start_date: phase.start,
          end_date: phase.end,
          items: phase.items,
        })),
      } as unknown as Stripe.SubscriptionSchedule;
    }

    const currentItems = (quantity: number) => [
      { price: seatPriceId, quantity },
      { price: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID, quantity },
    ];

    function removalPendingSchedule() {
      return cancellationSchedule([
        { start: prorationDate, end: periodEnd, items: currentItems(5) },
        { start: periodEnd, end: nextPeriodEnd, items: [{ price: seatPriceId, quantity: 5 }] },
      ]);
    }

    test.each([
      ['increase', 10],
      ['decrease', 3],
    ])('refuses a seat %s while a Kilo Pass removal is pending', async (_change, seats) => {
      jest
        .spyOn(client.subscriptions, 'retrieve')
        .mockResolvedValue(orgSubscription({ schedule: removalPendingSchedule() }) as never);
      const preview = jest.spyOn(client.invoices, 'createPreview');
      const scheduleUpdate = jest.spyOn(client.subscriptionSchedules, 'update');
      const release = jest.spyOn(client.subscriptionSchedules, 'release');
      const update = jest.spyOn(client.subscriptions, 'update');

      await expect(handleUpdateSeatCount(subscriptionId, seats, 5, { now })).rejects.toThrow(
        'KILO_PASS_ORG_CANCELLATION_PENDING'
      );
      expect(preview).not.toHaveBeenCalled();
      expect(scheduleUpdate).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    test('releases an idle owned schedule before updating seats directly', async () => {
      const idle = cancellationSchedule([
        { start: prorationDate, end: periodEnd, items: currentItems(5) },
      ]);
      jest
        .spyOn(client.subscriptions, 'retrieve')
        .mockResolvedValue(orgSubscription({ schedule: idle }) as never);
      const release = jest
        .spyOn(client.subscriptionSchedules, 'release')
        .mockResolvedValue({ ...idle, status: 'released' } as never);
      const update = jest
        .spyOn(client.subscriptions, 'update')
        .mockResolvedValue(orgSubscription() as never);

      await handleUpdateSeatCount(subscriptionId, 3, 5, { now });

      expect(release).toHaveBeenCalledWith('sub_sched_cancel');
      expect(update).toHaveBeenCalled();
      expect(release.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[0]!);
    });

    test('refuses to change seats under a schedule it cannot safely rewrite', async () => {
      jest.spyOn(client.subscriptions, 'retrieve').mockResolvedValue(
        orgSubscription({
          schedule: cancellationSchedule(
            [
              { start: prorationDate, end: periodEnd, items: currentItems(5) },
              {
                start: periodEnd,
                end: nextPeriodEnd + 28_944_000,
                items: [
                  { price: 'price_seat_yearly', quantity: 5 },
                  { price: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID, quantity: 5 },
                ],
              },
            ],
            { origin: 'billing-cycle-change' }
          ),
        }) as never
      );
      const scheduleUpdate = jest.spyOn(client.subscriptionSchedules, 'update');
      const update = jest.spyOn(client.subscriptions, 'update');

      await expect(handleUpdateSeatCount(subscriptionId, 10, 5, { now })).rejects.toThrow(
        'SCHEDULE_REWRITE_UNSAFE'
      );
      expect(scheduleUpdate).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });
  });

  test('tax resolution failure fails open and still updates seats', async () => {
    const store = memoryStore();
    const sendAlert = jest.fn(async () => undefined);
    jest.spyOn(client.subscriptions, 'retrieve').mockResolvedValue(orgSubscription() as never);
    jest.spyOn(client.invoices, 'createPreview').mockResolvedValue(previewInvoice() as never);
    const update = jest.spyOn(client.subscriptions, 'update').mockResolvedValue({
      ...orgSubscription(),
      latest_invoice: { ...draftInvoice(), status: 'open' },
    } as never);
    const createItem = jest.spyOn(client.invoiceItems, 'create');
    jest.spyOn(client.invoices, 'pay').mockResolvedValue({
      ...draftInvoice(),
      status: 'paid',
    } as never);

    await expect(
      handleUpdateSeatCount(subscriptionId, 10, 5, {
        now,
        store,
        getOrganizationPurchaseChannel: async () => 'self_serve',
        resolveTaxInput: async () => {
          throw new Error('fee_application_failed');
        },
        sendAlert,
      })
    ).resolves.toEqual(expect.objectContaining({ success: true }));

    expect(update).toHaveBeenCalled();
    expect(createItem).not.toHaveBeenCalled();
    expect(
      await store.findByAssessmentKey(
        kiloPassOrgStripe.createSeatCapacityServiceFeeAssessmentKey({
          subscriptionId,
          prorationDate,
          paidSeatQuantity: 10,
        })
      )
    ).toMatchObject({
      outcome: 'missed',
      failureCode: 'fee_application_failed',
      expectedFeeMinor: 150,
    });
    expect(sendAlert).toHaveBeenCalled();
  });

  test('injected tax attaches the prepared fee before finalize', async () => {
    const store = memoryStore();
    const calls: string[] = [];
    jest.spyOn(client.subscriptions, 'retrieve').mockResolvedValue(orgSubscription() as never);
    jest.spyOn(client.invoices, 'createPreview').mockImplementation(async () => {
      calls.push('preview');
      return previewInvoice() as never;
    });
    jest.spyOn(client.subscriptions, 'update').mockImplementation(async () => {
      calls.push('update');
      return {
        ...orgSubscription(),
        latest_invoice: draftInvoice(),
      } as never;
    });
    jest.spyOn(client.invoiceItems, 'create').mockImplementation(async () => {
      calls.push('attach');
      return { id: 'ii_fee', amount: 150 } as never;
    });
    jest.spyOn(client.invoices, 'finalizeInvoice').mockImplementation(async () => {
      calls.push('finalize');
      return { ...draftInvoice(), status: 'open' } as never;
    });
    jest.spyOn(client.invoices, 'pay').mockImplementation(async () => {
      calls.push('pay');
      return { ...draftInvoice(), status: 'paid' } as never;
    });

    await handleUpdateSeatCount(subscriptionId, 10, 5, {
      now,
      store,
      getOrganizationPurchaseChannel: async () => 'self_serve',
      resolveTaxInput: async () => ({
        source: 'price',
        taxBehavior: 'exclusive',
      }),
      sendAlert: async () => undefined,
    });

    expect(calls).toEqual(['preview', 'attach', 'update', 'attach', 'finalize', 'pay']);
  });

  test('runs Stripe seat update outside any Postgres transaction with no primary-pool connection held', async () => {
    const store = memoryStore();
    const calls: string[] = [];
    const transactionSpy = jest.spyOn(db, 'transaction');
    let transactionCallsDuringUpdate = -1;
    let activePrimaryConnectionsDuringUpdate = -1;
    let activeSeatUpdateLockConnectionsDuringUpdate = -1;
    const originalInsert = store.insert.bind(store);
    jest.spyOn(store, 'insert').mockImplementation(async record => {
      calls.push('assessment-insert');
      return originalInsert(record);
    });
    jest.spyOn(client.subscriptions, 'retrieve').mockResolvedValue(orgSubscription() as never);
    jest.spyOn(client.invoices, 'createPreview').mockImplementation(async () => {
      calls.push('preview');
      return previewInvoice() as never;
    });
    const resolveTaxInput = jest.fn(async () => {
      calls.push('tax');
      return {
        source: 'price' as const,
        taxBehavior: 'exclusive' as const,
      };
    });
    const findEffectiveExemption = jest.fn(async () => {
      calls.push('exemption');
      return null;
    });
    jest.spyOn(client.subscriptions, 'update').mockImplementation(async () => {
      calls.push('update');
      transactionCallsDuringUpdate = transactionSpy.mock.calls.length;
      activePrimaryConnectionsDuringUpdate = pool.totalCount - pool.idleCount;
      activeSeatUpdateLockConnectionsDuringUpdate =
        seatUpdateLockPool.totalCount - seatUpdateLockPool.idleCount;
      return {
        ...orgSubscription(),
        latest_invoice: draftInvoice(),
      } as never;
    });
    jest.spyOn(client.invoiceItems, 'create').mockImplementation(async () => {
      calls.push('attach');
      return { id: 'ii_fee', amount: 150 } as never;
    });
    jest.spyOn(client.invoices, 'finalizeInvoice').mockResolvedValue({
      ...draftInvoice(),
      status: 'open',
    } as never);
    jest.spyOn(client.invoices, 'pay').mockResolvedValue({
      ...draftInvoice(),
      status: 'paid',
    } as never);

    await handleUpdateSeatCount(subscriptionId, 10, 5, {
      now,
      store,
      getOrganizationPurchaseChannel: async () => 'self_serve',
      resolveTaxInput,
      findEffectiveExemption,
      sendAlert: async () => undefined,
    });

    expect(transactionCallsDuringUpdate).toBe(0);
    expect(activePrimaryConnectionsDuringUpdate).toBe(0);
    expect(activeSeatUpdateLockConnectionsDuringUpdate).toBe(1);
    const updateIndex = calls.indexOf('update');
    expect(updateIndex).toBeGreaterThan(-1);
    expect(calls.indexOf('preview')).toBeLessThan(updateIndex);
    expect(calls.indexOf('tax')).toBeLessThan(updateIndex);
    expect(calls.indexOf('exemption')).toBeLessThan(updateIndex);
    expect(calls.indexOf('assessment-insert')).toBeLessThan(updateIndex);
    expect(calls.indexOf('attach')).toBeLessThan(updateIndex);
    expect(calls.lastIndexOf('attach')).toBeGreaterThan(updateIndex);
  });
});

describe('getStripeSeatsCheckoutUrl bouncer charge.attempted', () => {
  beforeEach(async () => {
    await db
      .delete(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.user_id, 'user-seats'));
  });

  test.each([
    // Teams seats cost $18/month billed monthly and $15/month billed annually ($180/year).
    ['monthly', 18_00 * 3],
    ['annual', 180_00 * 3],
  ] as const)('reports the amount the %s checkout charges', async (billingCycle, amountCents) => {
    const createSpy = jest.spyOn(client.checkout.sessions, 'create').mockResolvedValue({
      url: 'https://checkout.stripe.test/s',
    } as Stripe.Response<Stripe.Checkout.Session>);

    await getStripeSeatsCheckoutUrl({
      kiloUserId: 'user-seats',
      stripeCustomerId: 'cus_seats',
      quantity: 3,
      organizationId: '0b0b0b0b-0000-4000-8000-000000000002',
      cancelUrl: 'https://app.test/cancel',
      plan: 'teams',
      billingCycle,
      attempt: {
        accountCreatedAt: '2026-01-01T00:00:00.000Z',
        accountUsedMicrodollars: 1_250_000,
      },
    });

    const rows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.user_id, 'user-seats'));
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.attempted');
    expect(rows[0].user_id).toBe('user-seats');
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.attempted',
        flow: 'seats',
        userId: 'user-seats',
        orgId: '0b0b0b0b-0000-4000-8000-000000000002',
        amountCents,
        accountCreatedAt: '2026-01-01T00:00:00.000Z',
        accountUsedMicrodollars: 1_250_000,
      })
    );
    createSpy.mockRestore();
  });
});

describe('getStripeTopUpCheckoutUrl payer family', () => {
  const familyFor = (rootId: string, overrides: Partial<OrganizationPayerFamily> = {}) =>
    ({
      payerRootOrganizationId: rootId,
      payerRootCreatedAt: '2024-01-01T00:00:00.000Z',
      payerRootFreeTrialEndAt: null,
      payerRootSsoDomain: null,
      payerMicrodollarsUsed: 42,
      payerTotalMicrodollarsAcquired: 100,
      payerTrustedOrganization: true,
      ...overrides,
    }) satisfies OrganizationPayerFamily;

  const otherRootId = crypto.randomUUID();

  afterEach(async () => {
    await cleanupDbForTest();
  });

  async function topUpParamsForPayerFamilies(
    attemptPayerFamily: OrganizationPayerFamily | null | undefined,
    topLevelPayerFamily: OrganizationPayerFamily | null | undefined
  ): Promise<{
    userId: string;
    organizationId: string;
    params: Stripe.Checkout.SessionCreateParams;
  }> {
    const user = await insertTestUser();
    const parent = await createOrganization(`Top-up payer root ${crypto.randomUUID()}`, user.id);
    const organization = await createOrganization(`Top-up payer ${crypto.randomUUID()}`, user.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, organization.id));
    const createSpy = jest.spyOn(client.checkout.sessions, 'create').mockResolvedValue({
      id: 'cs_topup_payer_family',
      object: 'checkout.session',
      url: 'https://checkout.stripe.test/s',
      created: 1234567890,
    } as unknown as Stripe.Response<Stripe.Checkout.Session>);
    const listLineItemsSpy = jest
      .spyOn(client.checkout.sessions, 'listLineItems')
      .mockResolvedValue({
        object: 'list',
        data: [],
        has_more: false,
        url: '/v1/checkout/sessions/cs_topup_payer_family/line_items',
      } as unknown as Stripe.Response<Stripe.ApiList<Stripe.LineItem>>);
    try {
      await getStripeTopUpCheckoutUrl(
        user.id,
        user.stripe_customer_id,
        20,
        'web',
        organization.id,
        null,
        {
          accountCreatedAt: '2026-01-01T00:00:00.000Z',
          accountUsedMicrodollars: 1_250_000,
          payerFamily: attemptPayerFamily,
        },
        topLevelPayerFamily
      );
      const params = createSpy.mock.calls[0]?.[0];
      if (!params) {
        throw new Error('expected a checkout session create call');
      }
      return {
        userId: user.id,
        organizationId: organization.id,
        params,
      };
    } finally {
      listLineItemsSpy.mockRestore();
      createSpy.mockRestore();
    }
  }

  test('uses attempt.payerFamily for both trust metadata and charge.attempted', async () => {
    const attemptFamily = familyFor(crypto.randomUUID(), {
      payerMicrodollarsUsed: 1_250_000,
    });
    const conflictingFamily = familyFor(otherRootId, {
      payerRootCreatedAt: '2025-01-01T00:00:00.000Z',
      payerMicrodollarsUsed: 999,
    });

    const { userId, params } = await topUpParamsForPayerFamilies(attemptFamily, conflictingFamily);

    expect(params.metadata?.rootOrganizationId).toBe(attemptFamily.payerRootOrganizationId);
    expect(params.payment_intent_data?.metadata?.rootOrganizationId).toBe(
      attemptFamily.payerRootOrganizationId
    );
    const rows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.user_id, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.attempted',
        userId,
        orgId: attemptFamily.payerRootOrganizationId,
        accountCreatedAt: attemptFamily.payerRootCreatedAt,
        accountUsedMicrodollars: 1_250_000,
      })
    );
  });

  test('falls back to the top-level payerFamily when the attempt carries none', async () => {
    const topLevelFamily = familyFor(crypto.randomUUID(), {
      payerMicrodollarsUsed: 1_250_000,
    });

    const { userId, params } = await topUpParamsForPayerFamilies(undefined, topLevelFamily);

    expect(params.metadata?.rootOrganizationId).toBe(topLevelFamily.payerRootOrganizationId);
    expect(params.payment_intent_data?.metadata?.rootOrganizationId).toBe(
      topLevelFamily.payerRootOrganizationId
    );
    const rows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.user_id, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.attempted',
        userId,
        orgId: topLevelFamily.payerRootOrganizationId,
        accountCreatedAt: topLevelFamily.payerRootCreatedAt,
        accountUsedMicrodollars: 1_250_000,
      })
    );
  });

  test('treats an explicit null attempt.payerFamily as canonical instead of falling back', async () => {
    const conflictingFamily = familyFor(otherRootId);

    const { userId, organizationId, params } = await topUpParamsForPayerFamilies(
      null,
      conflictingFamily
    );

    expect(params.metadata?.rootOrganizationId).toBe(organizationId);
    expect(params.payment_intent_data?.metadata?.rootOrganizationId).toBe(organizationId);
    const rows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.user_id, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.attempted',
        userId,
        orgId: organizationId,
      })
    );
  });
});

describe('processStripePaymentEventHook bouncer decline gate', () => {
  let testUser: User;
  const mockDeliver = jest.mocked(deliverCreditEventWireBody);
  const mockChargeDecide = jest.mocked(chargeDecide);
  let listSpy: jest.SpiedFunction<typeof client.checkout.sessions.list>;
  let expireSpy: jest.SpiedFunction<typeof client.checkout.sessions.expire>;

  const failedPaymentIntentEvent = (chargeId: string, paymentIntentId: string) =>
    ({
      ...baseStripeEvent(),
      id: `evt_gate_${paymentIntentId}`,
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: paymentIntentId,
          customer: testUser.stripe_customer_id,
          latest_charge: chargeId,
          metadata: { kiloUserId: testUser.id },
        },
      },
    }) as unknown as Stripe.Event;

  beforeEach(async () => {
    jest.restoreAllMocks();
    await cleanupDbForTest();
    testUser = await insertTestUser();
    mockDeliver.mockReset();
    mockDeliver.mockResolvedValue({ delivered: true, status: 204 });
    mockChargeDecide.mockReset();
    jest
      .spyOn(client.charges, 'retrieve')
      .mockImplementation(async chargeId =>
        sampleStripeChargeResponse(sampleStripeCharge({ id: String(chargeId) }))
      );
    listSpy = jest.spyOn(client.checkout.sessions, 'list').mockResolvedValue({
      object: 'list',
      data: [{ id: 'cs_gate_open', status: 'open' }],
      has_more: false,
      url: '/v1/checkout/sessions',
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.Checkout.Session>>);
    expireSpy = jest.spyOn(client.checkout.sessions, 'expire').mockResolvedValue({
      id: 'cs_gate_open',
      object: 'checkout.session',
      status: 'expired',
    } as unknown as Stripe.Response<Stripe.Checkout.Session>);
  });

  test('an enforced failure verdict expires the open checkout session of the customer', async () => {
    mockChargeDecide.mockResolvedValue({
      enforced: true,
      code: 'charge_blocked',
      flags: [{ name: 'card_testing', decision: 'block', enforced: true, until: null }],
    });

    await processStripePaymentEventHook(failedPaymentIntentEvent('ch_gate_stop', 'pi_gate_stop'));

    expect(mockChargeDecide).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'failure',
        accountId: `user:${testUser.id}`,
        requestId: 'ch_gate_stop',
      })
    );
    expect(listSpy).toHaveBeenCalledWith(
      { customer: testUser.stripe_customer_id, status: 'open', limit: 10 },
      expect.objectContaining({ timeout: 5_000 })
    );
    expect(expireSpy).toHaveBeenCalledWith(
      'cs_gate_open',
      expect.objectContaining({ timeout: 5_000 })
    );
  });

  test('an enforced decline expires an open subscription-mode session', async () => {
    mockChargeDecide.mockResolvedValue({ enforced: true, code: 'charge_blocked', flags: [] });
    listSpy.mockResolvedValue({
      object: 'list',
      // A `mode: 'subscription'` session carries no payment intent; only the customer finds it.
      data: [
        { id: 'cs_gate_kilo_pass', mode: 'subscription', status: 'open', payment_intent: null },
        { id: 'cs_gate_closed_pass', mode: 'subscription', status: 'complete' },
      ],
      has_more: false,
      url: '/v1/checkout/sessions',
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.Checkout.Session>>);

    await processStripePaymentEventHook(failedPaymentIntentEvent('ch_gate_sub', 'pi_gate_sub'));

    expect(listSpy).toHaveBeenCalledWith(
      { customer: testUser.stripe_customer_id, status: 'open', limit: 10 },
      expect.objectContaining({ timeout: 5_000 })
    );
    expect(expireSpy).toHaveBeenCalledTimes(1);
    expect(expireSpy).toHaveBeenCalledWith(
      'cs_gate_kilo_pass',
      expect.objectContaining({ timeout: 5_000 })
    );
  });

  test('one session that fails to expire does not keep the other open sessions alive', async () => {
    mockChargeDecide.mockResolvedValue({ enforced: true, code: 'charge_blocked', flags: [] });
    listSpy.mockResolvedValue({
      object: 'list',
      data: [
        { id: 'cs_gate_closed_meanwhile', status: 'open' },
        { id: 'cs_gate_second', status: 'open' },
      ],
      has_more: false,
      url: '/v1/checkout/sessions',
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.Checkout.Session>>);
    expireSpy.mockImplementation(async id => {
      if (id === 'cs_gate_closed_meanwhile') throw new Error('session is not open');
      return {
        id,
        object: 'checkout.session',
        status: 'expired',
      } as unknown as Stripe.Response<Stripe.Checkout.Session>;
    });

    await processStripePaymentEventHook(failedPaymentIntentEvent('ch_gate_two', 'pi_gate_two'));

    expect(expireSpy).toHaveBeenCalledWith(
      'cs_gate_second',
      expect.objectContaining({ timeout: 5_000 })
    );
  });

  test('a failed immediate delivery leaves the open checkout session alone', async () => {
    mockDeliver.mockResolvedValue({
      delivered: false,
      permanent: false,
      status: 503,
      error: 'http_503',
    });
    mockChargeDecide.mockResolvedValue({
      enforced: true,
      code: 'charge_blocked',
      flags: [],
    });

    await processStripePaymentEventHook(failedPaymentIntentEvent('ch_gate_retry', 'pi_gate_retry'));

    expect(mockChargeDecide).not.toHaveBeenCalled();
    expect(expireSpy).not.toHaveBeenCalled();
    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows[0]?.status).toBe('pending');
  });

  test('a verdict that is not enforced leaves the open checkout session alone', async () => {
    mockChargeDecide.mockResolvedValue({ enforced: false, flags: [] });

    await processStripePaymentEventHook(failedPaymentIntentEvent('ch_gate_allow', 'pi_gate_allow'));

    expect(mockChargeDecide).toHaveBeenCalledTimes(1);
    expect(listSpy).not.toHaveBeenCalled();
    expect(expireSpy).not.toHaveBeenCalled();
  });
});
