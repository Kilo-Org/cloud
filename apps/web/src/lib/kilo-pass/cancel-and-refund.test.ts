import '@/tests/setup/mock-device-session-realtime';
import { describe, expect, it, beforeEach, afterEach, jest } from '@jest/globals';
import type Stripe from 'stripe';

import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  kilo_pass_pause_events,
  kilo_pass_store_purchases,
  kilo_pass_subscriptions,
  kilocode_users,
  user_admin_notes,
} from '@kilocode/db/schema';
import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { cancelAndRefundKiloPassForUser } from '@/lib/kilo-pass/cancel-and-refund';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';

// ── Stripe mock ───────────────────────────────────────────────────────────────

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  const { errors } = require('stripe').default ?? require('stripe');
  const stripeMock = {
    subscriptions: {
      cancel: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
    },
    subscriptionSchedules: {
      release: jest.fn(),
    },
    invoices: {
      list: jest.fn(),
    },
    invoicePayments: {
      list: jest.fn(),
    },
    refunds: {
      create: jest.fn(),
    },
    errors,
  };
  return { getStripeClient: async () => stripeMock, __stripeMock: stripeMock };
});

type AnyMock = ReturnType<typeof jest.fn>;
type StripeMock = {
  subscriptions: { cancel: AnyMock; retrieve: AnyMock; update: AnyMock };
  subscriptionSchedules: { release: AnyMock };
  invoices: { list: AnyMock };
  invoicePayments: { list: AnyMock };
  refunds: { create: AnyMock };
  errors: Stripe['errors'];
};

function getStripeMock(): StripeMock {
  const mod: { __stripeMock: StripeMock } = jest.requireMock(
    '@kilocode/web-shared/lib/stripe-client'
  );
  return mod.__stripeMock;
}

// ── Fixture helpers ───────────────────────────────────────────────────────────

async function insertActiveAppStoreSubscription(kiloUserId: string) {
  const providerSubscriptionId = `apple-orig-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const futureExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  const [row] = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: kiloUserId,
      payment_provider: KiloPassPaymentProvider.AppStore,
      provider_subscription_id: providerSubscriptionId,
      stripe_subscription_id: null,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      current_streak_months: 1,
      started_at: now,
      ended_at: null,
      next_yearly_issue_at: null,
    })
    .returning({ id: kilo_pass_subscriptions.id });

  const subscriptionId = row!.id;

  // Insert a store purchase with a future expiry so getKiloPassStateForUser
  // does NOT mark it expired.
  await db.insert(kilo_pass_store_purchases).values({
    kilo_pass_subscription_id: subscriptionId,
    kilo_user_id: kiloUserId,
    payment_provider: KiloPassPaymentProvider.AppStore,
    product_id: 'kilopass.tier19.monthly.v1',
    provider_subscription_id: providerSubscriptionId,
    provider_transaction_id: `tx-${crypto.randomUUID()}`,
    provider_original_transaction_id: providerSubscriptionId,
    environment: 'Sandbox',
    purchased_at: now,
    expires_at: futureExpiry,
    raw_payload_json: {},
  });

  return { subscriptionId, providerSubscriptionId };
}

async function insertActiveStripeSubscription(kiloUserId: string, stripeSubscriptionId: string) {
  const [subscription] = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: kiloUserId,
      provider_subscription_id: stripeSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      started_at: '2026-01-01T00:00:00.000Z',
    })
    .returning({ id: kilo_pass_subscriptions.id });
  return subscription!.id;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('cancelAndRefundKiloPassForUser', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockReset();
    stripeMock.subscriptions.retrieve.mockReset();
    stripeMock.subscriptions.update.mockReset();
    stripeMock.subscriptionSchedules.release.mockReset();
    stripeMock.invoices.list.mockReset();
    stripeMock.invoicePayments.list.mockReset();
    stripeMock.refunds.create.mockReset();
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  it('returns store_managed_subscription for an active App Store subscription without calling Stripe', async () => {
    const stripeMock = getStripeMock();
    const user = await insertTestUser({
      google_user_email: 'apple-sub-user@example.com',
    });
    const { subscriptionId } = await insertActiveAppStoreSubscription(user.id);

    const result = await cancelAndRefundKiloPassForUser({
      db,
      stripe: stripeMock as unknown as Parameters<
        typeof cancelAndRefundKiloPassForUser
      >[0]['stripe'],
      userId: user.id,
      reason: 'test-reason',
      adminKiloUserId: user.id,
    });

    // Status must be skipped with the new reason kind
    expect(result.status).toBe('skipped');
    if (result.status !== 'skipped') throw new Error('unreachable');
    expect(result.reason.kind).toBe('store_managed_subscription');
    if (result.reason.kind !== 'store_managed_subscription') throw new Error('unreachable');
    expect(result.reason.paymentProvider).toBe('apple');

    // Stripe must not have been touched
    expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();

    // Subscription row must be untouched
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, subscriptionId),
    });
    expect(subRow?.status).toBe('active');
    expect(subRow?.ended_at).toBeNull();
  });

  it('closes the open pause event when cancelling and refunding a paused Stripe subscription', async () => {
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockResolvedValue({});
    stripeMock.invoices.list.mockResolvedValue({ data: [{ id: 'in_paused_paid' }] });
    stripeMock.invoicePayments.list.mockResolvedValue({
      data: [{ payment: { payment_intent: 'pi_paused_paid' } }],
    });
    stripeMock.refunds.create.mockResolvedValue({ amount: 1900 });
    const user = await insertTestUser();
    const stripeSubscriptionId = `sub_paused_${crypto.randomUUID()}`;
    const [subscription] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        started_at: '2026-01-01T00:00:00.000Z',
        current_streak_months: 5,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: subscription!.id,
      paused_at: '2026-02-01T00:00:00.000Z',
      resumes_at: null,
    });

    const result = await cancelAndRefundKiloPassForUser({
      db,
      stripe: stripeMock as unknown as Parameters<
        typeof cancelAndRefundKiloPassForUser
      >[0]['stripe'],
      userId: user.id,
      reason: 'test-reason',
      adminKiloUserId: user.id,
    });

    expect(result).toEqual(
      expect.objectContaining({ status: 'cancelled_and_refunded', refundedAmountCents: 1900 })
    );
    expect(stripeMock.subscriptions.cancel).toHaveBeenCalledWith(stripeSubscriptionId);
    expect(stripeMock.invoices.list).toHaveBeenCalledWith({
      subscription: stripeSubscriptionId,
      status: 'paid',
      limit: 1,
    });
    expect(stripeMock.refunds.create).toHaveBeenCalledWith({ payment_intent: 'pi_paused_paid' });
    const pauseEvents = await db
      .select({ resumedAt: kilo_pass_pause_events.resumed_at })
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, subscription!.id));
    expect(pauseEvents).toEqual([{ resumedAt: expect.any(String) }]);
    expect(await getKiloPassStateForUser(db, user.id)).toEqual(
      expect.objectContaining({ status: 'canceled', resumesAt: null })
    );
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, subscription!.id),
    });
    expect(subRow?.current_streak_months).toBe(0);
  });

  it('treats a 404 resource_missing Stripe cancel error as already canceled and completes cancellation', async () => {
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockRejectedValue(
      Object.assign(new Error('No such subscription'), {
        code: 'resource_missing',
        statusCode: 404,
      })
    );
    const user = await insertTestUser();
    const stripeSubscriptionId = `sub_missing_${crypto.randomUUID()}`;
    await insertActiveStripeSubscription(user.id, stripeSubscriptionId);

    const result = await cancelAndRefundKiloPassForUser({
      db,
      stripe: stripeMock as unknown as Parameters<
        typeof cancelAndRefundKiloPassForUser
      >[0]['stripe'],
      userId: user.id,
      reason: 'test-reason',
      adminKiloUserId: user.id,
      refundLatestPayment: false,
    });

    expect(result).toEqual(expect.objectContaining({ status: 'cancelled' }));
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId),
    });
    expect(subRow?.status).toBe('canceled');
  });

  it.each(['unpaid', 'incomplete_expired'] as const)(
    'skips a %s subscription as already_canceled without calling Stripe',
    async status => {
      const stripeMock = getStripeMock();
      const user = await insertTestUser();
      const stripeSubscriptionId = `sub_${status}_${crypto.randomUUID()}`;
      await insertActiveStripeSubscription(user.id, stripeSubscriptionId);
      await db
        .update(kilo_pass_subscriptions)
        .set({ status, ended_at: '2026-02-01T00:00:00.000Z' })
        .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId));

      const result = await cancelAndRefundKiloPassForUser({
        db,
        stripe: stripeMock as unknown as Parameters<
          typeof cancelAndRefundKiloPassForUser
        >[0]['stripe'],
        userId: user.id,
        reason: 'test-reason',
        adminKiloUserId: user.id,
      });

      expect(result).toEqual({
        status: 'skipped',
        reason: { kind: 'already_canceled' },
      });
      expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
      expect(stripeMock.refunds.create).not.toHaveBeenCalled();
    }
  );

  it('rejects a reserved account-deletion reason before calling Stripe or mutating local state', async () => {
    const stripeMock = getStripeMock();
    const user = await insertTestUser();
    const stripeSubscriptionId = `sub_reserved_${crypto.randomUUID()}`;
    const subscriptionId = await insertActiveStripeSubscription(user.id, stripeSubscriptionId);

    await expect(
      cancelAndRefundKiloPassForUser({
        db,
        stripe: stripeMock as unknown as Parameters<
          typeof cancelAndRefundKiloPassForUser
        >[0]['stripe'],
        userId: user.id,
        reason: createDeletionInProgressBlockedReason(new Date()),
        adminKiloUserId: user.id,
      })
    ).rejects.toThrow(/reserved/);

    expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, subscriptionId),
    });
    expect(subRow?.status).toBe('active');
    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
      columns: { blocked_reason: true, blocked_at: true, api_token_pepper: true },
    });
    expect(userRow).toEqual({
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: user.api_token_pepper,
    });
  });

  it('reports a superadmin target was not blocked while still cancelling the subscription', async () => {
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockResolvedValue({});
    const user = await insertTestUser({ is_admin: true, is_super_admin: true });
    const stripeSubscriptionId = `sub_super_${crypto.randomUUID()}`;
    await insertActiveStripeSubscription(user.id, stripeSubscriptionId);

    const result = await cancelAndRefundKiloPassForUser({
      db,
      stripe: stripeMock as unknown as Parameters<
        typeof cancelAndRefundKiloPassForUser
      >[0]['stripe'],
      userId: user.id,
      reason: 'test-reason',
      adminKiloUserId: user.id,
      refundLatestPayment: false,
    });

    expect(result).toEqual(
      expect.objectContaining({
        status: 'cancelled',
        alreadyBlocked: false,
        blockOutcome: 'superadmin_not_blocked',
      })
    );
    expect(stripeMock.subscriptions.cancel).toHaveBeenCalledWith(stripeSubscriptionId);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
      columns: { blocked_reason: true, blocked_at: true, api_token_pepper: true },
    });
    expect(userRow).toEqual({
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: user.api_token_pepper,
    });

    const notes = await db
      .select()
      .from(user_admin_notes)
      .where(eq(user_admin_notes.kilo_user_id, user.id));
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note_content).toContain('Account is a superadmin and was not blocked.');
    expect(notes[0]?.note_content).not.toContain('was already blocked');
  });

  it('runs the settlement transaction on the caller-supplied database', async () => {
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockResolvedValue({});
    const user = await insertTestUser();
    const stripeSubscriptionId = `sub_caller_db_${crypto.randomUUID()}`;
    await insertActiveStripeSubscription(user.id, stripeSubscriptionId);
    let transactions = 0;
    const callerDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'transaction') {
          return (...args: unknown[]) => {
            transactions += 1;
            return (target.transaction as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof db;

    const result = await cancelAndRefundKiloPassForUser({
      db: callerDb,
      stripe: stripeMock as unknown as Parameters<
        typeof cancelAndRefundKiloPassForUser
      >[0]['stripe'],
      userId: user.id,
      reason: 'test-reason',
      adminKiloUserId: user.id,
      refundLatestPayment: false,
    });

    expect(result).toEqual(
      expect.objectContaining({ status: 'cancelled', blockOutcome: 'blocked' })
    );
    expect(transactions).toBe(1);
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId),
    });
    expect(subRow?.status).toBe('canceled');
  });
});
