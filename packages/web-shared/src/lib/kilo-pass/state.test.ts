import { describe, test, expect, afterEach } from '@jest/globals';

import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  kilo_pass_subscriptions,
  kilo_pass_pause_events,
  kilo_pass_store_purchases,
  kilocode_users,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { KiloPassCadence, KiloPassPaymentProvider } from './enums';
import { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

import {
  getKiloPassStateForUser,
  getKiloPassStatesForUsers,
} from '@kilocode/web-shared/lib/kilo-pass/state';

function stripeSubscriptionFields(prefix: string): {
  provider_subscription_id: string;
  stripe_subscription_id: string;
} {
  const stripeSubscriptionId = `${prefix}-${crypto.randomUUID()}`;
  return {
    provider_subscription_id: stripeSubscriptionId,
    stripe_subscription_id: stripeSubscriptionId,
  };
}

async function waitForKiloPassStateLockWaiter(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const { rows } = await db.execute<{ blocked: number }>(sql`
      SELECT count(*)::int AS blocked
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query ILIKE '%kilo_pass_subscriptions%'
    `);
    if ((rows[0]?.blocked ?? 0) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('expected the Kilo Pass state read to wait on the subscription row lock');
}

describe('getKiloPassStateForUser', () => {
  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilo_pass_pause_events);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilo_pass_store_purchases);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilo_pass_subscriptions);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilocode_users);
  });

  test('prefers most recently started active subscription over pending_cancel and ended', async () => {
    const user = await insertTestUser();

    await db.insert(kilo_pass_subscriptions).values([
      {
        kilo_user_id: user.id,
        ...stripeSubscriptionFields('test-stripe-sub-ended'),
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
        cancel_at_period_end: false,
        started_at: '2025-01-01T00:00:00.000Z',
        ended_at: '2025-02-01T00:00:00.000Z',
        current_streak_months: 1,
        next_yearly_issue_at: null,
      },
      {
        kilo_user_id: user.id,
        ...stripeSubscriptionFields('test-stripe-sub-pending'),
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: true, // pending cancellation
        started_at: '2025-03-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 3,
        next_yearly_issue_at: null,
      },
      {
        kilo_user_id: user.id,
        ...stripeSubscriptionFields('test-stripe-sub-active-old'),
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2025-04-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 5,
        next_yearly_issue_at: '2025-12-01T00:00:00.000Z',
      },
      {
        kilo_user_id: user.id,
        ...stripeSubscriptionFields('test-stripe-sub-active-new'),
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2025-05-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 6,
        next_yearly_issue_at: null,
      },
    ]);

    const state = await getKiloPassStateForUser(db, user.id);

    expect(state).toEqual(
      expect.objectContaining({
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: false,
        currentStreakMonths: 6,
        nextYearlyIssueAt: null,
        stripeSubscriptionId: expect.stringMatching(/^test-stripe-sub-active-new-/),
      })
    );
  });

  test('falls back to pending_cancel when there is no active subscription', async () => {
    const user = await insertTestUser();

    await db.insert(kilo_pass_subscriptions).values([
      {
        kilo_user_id: user.id,
        ...stripeSubscriptionFields('test-stripe-sub-ended'),
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
        cancel_at_period_end: false,
        started_at: '2025-01-01T00:00:00.000Z',
        ended_at: '2025-02-01T00:00:00.000Z',
        current_streak_months: 1,
        next_yearly_issue_at: null,
      },
      {
        kilo_user_id: user.id,
        ...stripeSubscriptionFields('test-stripe-sub-pending-old'),
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: true, // pending cancellation
        started_at: '2025-03-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 3,
        next_yearly_issue_at: null,
      },
      {
        kilo_user_id: user.id,
        ...stripeSubscriptionFields('test-stripe-sub-pending-new'),
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: true, // pending cancellation
        started_at: '2025-04-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 4,
        next_yearly_issue_at: '2025-12-01T00:00:00.000Z',
      },
    ]);

    const state = await getKiloPassStateForUser(db, user.id);

    expect(state).toEqual(
      expect.objectContaining({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancelAtPeriodEnd: true,
        currentStreakMonths: 4,
        nextYearlyIssueAt: '2025-12-01T00:00:00.000Z',
        stripeSubscriptionId: expect.stringMatching(/^test-stripe-sub-pending-new-/),
      })
    );
  });

  test('returns null when the user has no subscriptions', async () => {
    const user = await insertTestUser();
    const state = await getKiloPassStateForUser(db, user.id);
    expect(state).toBeNull();
  });

  test('keeps stripeSubscriptionId null for App Store subscriptions', async () => {
    const user = await insertTestUser();
    const providerSubscriptionId = `test-app-store-original-${crypto.randomUUID()}`;

    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      payment_provider: KiloPassPaymentProvider.AppStore,
      provider_subscription_id: providerSubscriptionId,
      stripe_subscription_id: null,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: '2025-06-01T00:00:00.000Z',
      ended_at: null,
      current_streak_months: 1,
      next_yearly_issue_at: null,
    });

    const state = await getKiloPassStateForUser(db, user.id);

    expect(state).toEqual(
      expect.objectContaining({
        paymentProvider: KiloPassPaymentProvider.AppStore,
        providerSubscriptionId,
        stripeSubscriptionId: null,
      })
    );
  });

  test('returns paused status when DB status is active but an open pause event exists', async () => {
    const user = await insertTestUser();
    const stripeSubId = `test-stripe-sub-paused-${crypto.randomUUID()}`;

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active', // Stripe reports active when pause_collection is first set
        cancel_at_period_end: false,
        started_at: '2025-06-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 3,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: sub!.id,
      paused_at: '2025-09-01T00:00:00.000Z',
      resumes_at: '2025-10-01T00:00:00.000Z',
    });

    const state = await getKiloPassStateForUser(db, user.id);
    expect(state).toEqual(
      expect.objectContaining({
        status: 'paused',
        resumesAt: '2025-10-01T00:00:00.000Z',
      })
    );
  });

  test('returns canceled status when a canceled subscription still has an open pause event', async () => {
    const user = await insertTestUser();
    const stripeSubId = `test-stripe-sub-canceled-paused-${crypto.randomUUID()}`;

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
        cancel_at_period_end: false,
        started_at: '2025-06-01T00:00:00.000Z',
        ended_at: '2025-09-10T00:00:00.000Z',
        current_streak_months: 0,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: sub!.id,
      paused_at: '2025-09-01T00:00:00.000Z',
      resumes_at: '2025-10-01T00:00:00.000Z',
    });

    const state = await getKiloPassStateForUser(db, user.id);
    expect(state).toEqual(
      expect.objectContaining({
        status: 'canceled',
        resumesAt: null,
        endedAt: '2025-09-10T00:00:00.000Z',
      })
    );
  });

  test('returns active status when pause event is closed (resumed)', async () => {
    const user = await insertTestUser();
    const stripeSubId = `test-stripe-sub-resumed-${crypto.randomUUID()}`;

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2025-06-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 3,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    // Closed pause event (has resumed_at)
    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: sub!.id,
      paused_at: '2025-09-01T00:00:00.000Z',
      resumes_at: '2025-10-01T00:00:00.000Z',
      resumed_at: '2025-09-15T00:00:00.000Z',
    });

    const state = await getKiloPassStateForUser(db, user.id);
    expect(state).toEqual(
      expect.objectContaining({
        status: 'active',
        resumesAt: null,
      })
    );
  });

  test('returns paused with null resumesAt for an indefinite open pause event', async () => {
    const user = await insertTestUser();
    const stripeSubId = `test-stripe-sub-indefinite-${crypto.randomUUID()}`;

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2025-06-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 3,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: sub!.id,
      paused_at: '2025-09-01T00:00:00.000Z',
      resumes_at: null,
    });

    const state = await getKiloPassStateForUser(db, user.id);
    expect(state).toEqual(
      expect.objectContaining({
        status: 'paused',
        resumesAt: null,
      })
    );
  });

  test('locks subscription rows when forUpdate is requested with an open pause event', async () => {
    const user = await insertTestUser();
    const stripeSubId = `test-stripe-sub-for-update-${crypto.randomUUID()}`;

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2025-06-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 3,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: sub!.id,
      paused_at: '2025-09-01T00:00:00.000Z',
      resumes_at: '2025-10-01T00:00:00.000Z',
    });

    const state = await getKiloPassStateForUser(db, user.id, { forUpdate: true });
    expect(state).toEqual(
      expect.objectContaining({
        status: 'paused',
        resumesAt: '2025-10-01T00:00:00.000Z',
      })
    );
  });

  test('reads pause events committed while forUpdate waits on the subscription row lock', async () => {
    const user = await insertTestUser();
    const stripeSubId = `test-stripe-sub-concurrent-${crypto.randomUUID()}`;

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2025-06-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 3,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    const holderLocked = Promise.withResolvers<void>();
    const releaseHolder = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx
        .select({ id: kilo_pass_subscriptions.id })
        .from(kilo_pass_subscriptions)
        .where(eq(kilo_pass_subscriptions.id, sub!.id))
        .for('update');
      holderLocked.resolve();
      await releaseHolder.promise;
      await tx.insert(kilo_pass_pause_events).values({
        kilo_pass_subscription_id: sub!.id,
        paused_at: '2025-09-01T00:00:00.000Z',
        resumes_at: '2025-10-01T00:00:00.000Z',
      });
    });
    // Surface a failure before the transaction locks the row instead of leaving
    // the gate unresolved until the test times out.
    void holder.catch(error => holderLocked.reject(error));

    let pending: Promise<Awaited<ReturnType<typeof getKiloPassStateForUser>>> | undefined;
    try {
      await holderLocked.promise;
      const inFlight = db.transaction(tx =>
        getKiloPassStateForUser(tx, user.id, { forUpdate: true })
      );
      pending = inFlight;
      await waitForKiloPassStateLockWaiter();
      releaseHolder.resolve();
      await holder;

      await expect(inFlight).resolves.toEqual(
        expect.objectContaining({
          status: 'paused',
          resumesAt: '2025-10-01T00:00:00.000Z',
        })
      );
    } finally {
      releaseHolder.resolve();
      await holder.catch(() => undefined);
      await pending?.catch(() => undefined);
    }
  });

  test('derives canceled from the latest expired store purchase', async () => {
    const user = await insertTestUser();
    const providerSubscriptionId = `test-app-store-expired-${crypto.randomUUID()}`;

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        provider_subscription_id: providerSubscriptionId,
        stripe_subscription_id: null,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: true,
        started_at: '2025-06-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 1,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    await db.insert(kilo_pass_store_purchases).values([
      {
        kilo_pass_subscription_id: sub!.id,
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        product_id: 'kilo_pass_tier_19_monthly',
        provider_subscription_id: providerSubscriptionId,
        provider_transaction_id: `test-store-tx-old-${crypto.randomUUID()}`,
        environment: 'sandbox',
        purchased_at: '2025-01-01T00:00:00.000Z',
        expires_at: '2999-01-01T00:00:00.000Z',
      },
      {
        kilo_pass_subscription_id: sub!.id,
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        product_id: 'kilo_pass_tier_19_monthly',
        provider_subscription_id: providerSubscriptionId,
        provider_transaction_id: `test-store-tx-latest-${crypto.randomUUID()}`,
        environment: 'sandbox',
        purchased_at: '2025-08-01T00:00:00.000Z',
        expires_at: '2025-09-01T00:00:00.000Z',
      },
    ]);

    const state = await getKiloPassStateForUser(db, user.id);
    expect(state).toEqual(
      expect.objectContaining({
        status: 'canceled',
        cancelAtPeriodEnd: false,
        endedAt: '2025-09-01T00:00:00.000Z',
        resumesAt: null,
      })
    );
  });

  test('getKiloPassStatesForUsers matches single-user projection per user', async () => {
    const activeUser = await insertTestUser();
    const pausedUser = await insertTestUser();
    const storeUser = await insertTestUser();
    const noSubUser = await insertTestUser();

    const activeStripeId = `test-batch-active-${crypto.randomUUID()}`;
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: activeUser.id,
      provider_subscription_id: activeStripeId,
      stripe_subscription_id: activeStripeId,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: '2025-02-01T00:00:00.000Z',
      ended_at: null,
      current_streak_months: 2,
      next_yearly_issue_at: null,
    });

    const pausedStripeId = `test-batch-paused-${crypto.randomUUID()}`;
    const [pausedSub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: pausedUser.id,
        provider_subscription_id: pausedStripeId,
        stripe_subscription_id: pausedStripeId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2025-03-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 4,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: pausedSub!.id,
      paused_at: '2025-04-01T00:00:00.000Z',
      resumes_at: '2025-05-01T00:00:00.000Z',
    });

    const storeProviderId = `test-batch-store-${crypto.randomUUID()}`;
    const [storeSub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: storeUser.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        provider_subscription_id: storeProviderId,
        stripe_subscription_id: null,
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: true,
        started_at: '2025-01-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 1,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    await db.insert(kilo_pass_store_purchases).values({
      kilo_pass_subscription_id: storeSub!.id,
      kilo_user_id: storeUser.id,
      payment_provider: KiloPassPaymentProvider.AppStore,
      product_id: 'kilo_pass_tier_199_yearly',
      provider_subscription_id: storeProviderId,
      provider_transaction_id: `test-batch-tx-${crypto.randomUUID()}`,
      environment: 'sandbox',
      purchased_at: '2025-01-01T00:00:00.000Z',
      expires_at: '2025-02-01T00:00:00.000Z',
    });

    const userIds = [activeUser.id, pausedUser.id, storeUser.id, noSubUser.id];
    const states = await getKiloPassStatesForUsers(db, userIds);

    expect([...states.keys()].sort()).toEqual([activeUser.id, pausedUser.id, storeUser.id].sort());
    for (const userId of userIds) {
      expect(states.get(userId) ?? null).toEqual(await getKiloPassStateForUser(db, userId));
    }
    expect(states.get(pausedUser.id)).toEqual(
      expect.objectContaining({ status: 'paused', resumesAt: '2025-05-01T00:00:00.000Z' })
    );
    expect(states.get(storeUser.id)).toEqual(
      expect.objectContaining({
        status: 'canceled',
        endedAt: '2025-02-01T00:00:00.000Z',
        resumesAt: null,
      })
    );
  });

  test('getKiloPassStatesForUsers deduplicates ids and returns an empty map for no ids', async () => {
    const user = await insertTestUser();
    const stripeSubscriptionId = `test-batch-dedupe-${crypto.randomUUID()}`;
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: '2025-06-01T00:00:00.000Z',
      ended_at: null,
      current_streak_months: 1,
      next_yearly_issue_at: null,
    });

    const states = await getKiloPassStatesForUsers(db, [user.id, user.id]);
    expect(states.size).toBe(1);
    expect(states.get(user.id)?.subscriptionId).toEqual(expect.any(String));
    expect((await getKiloPassStatesForUsers(db, [])).size).toBe(0);
  });

  test('keeps standard projection when the latest store purchase has not expired', async () => {
    const user = await insertTestUser();
    const providerSubscriptionId = `test-app-store-active-${crypto.randomUUID()}`;

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        provider_subscription_id: providerSubscriptionId,
        stripe_subscription_id: null,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2025-06-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 2,
        next_yearly_issue_at: null,
      })
      .returning({ id: kilo_pass_subscriptions.id });

    await db.insert(kilo_pass_store_purchases).values({
      kilo_pass_subscription_id: sub!.id,
      kilo_user_id: user.id,
      payment_provider: KiloPassPaymentProvider.AppStore,
      product_id: 'kilo_pass_tier_49_yearly',
      provider_subscription_id: providerSubscriptionId,
      provider_transaction_id: `test-store-tx-active-${crypto.randomUUID()}`,
      environment: 'sandbox',
      purchased_at: '2025-08-01T00:00:00.000Z',
      expires_at: '2999-01-01T00:00:00.000Z',
    });

    const state = await getKiloPassStateForUser(db, user.id);
    expect(state).toEqual(
      expect.objectContaining({
        status: 'active',
        cancelAtPeriodEnd: false,
        endedAt: null,
        resumesAt: null,
        tier: KiloPassTier.Tier49,
      })
    );
  });

  describe('structural query assertions', () => {
    function stateRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        subscriptionId: 'sub-1',
        stripeSubscriptionId: 'stripe-sub-1',
        paymentProvider: KiloPassPaymentProvider.Stripe,
        providerSubscriptionId: 'stripe-sub-1',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancelAtPeriodEnd: false,
        currentStreakMonths: 1,
        nextYearlyIssueAt: null,
        startedAt: '2025-01-01T00:00:00.000Z',
        endedAt: null,
        createdAt: '2025-01-01T00:00:00.000Z',
        openPauseEventId: null,
        openPauseResumesAt: null,
        latestStorePurchaseExpiresAt: null,
        ...overrides,
      };
    }

    function recordingDb(rows: unknown[]): {
      db: DrizzleConnection;
      state: {
        statements: {
          joins: number;
          forCalls: { lock: unknown; options: unknown }[];
        }[];
      };
    } {
      const state = {
        statements: [] as {
          joins: number;
          forCalls: { lock: unknown; options: unknown }[];
        }[],
      };
      const select = () => {
        let joins = 0;
        const forCalls: { lock: unknown; options: unknown }[] = [];
        const query: Record<string, unknown> = {};
        query.from = () => query;
        query.leftJoin = () => {
          joins += 1;
          return query;
        };
        query.leftJoinLateral = () => {
          joins += 1;
          return query;
        };
        query.where = () => query;
        query.orderBy = () => query;
        query.limit = () => query;
        query.as = () => ({});
        query.for = (lock: unknown, options: unknown) => {
          forCalls.push({ lock, options });
          return query;
        };
        query.then = (
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          const statementIndex = state.statements.length;
          state.statements.push({ joins, forCalls: [...forCalls] });
          const row = rows[statementIndex];
          return Promise.resolve(row ? (Array.isArray(row) ? row : [row]) : []).then(
            onFulfilled,
            onRejected
          );
        };
        return query;
      };
      return { db: { select } as unknown as DrizzleConnection, state };
    }

    test('executes a single joined statement and resolves an indefinite pause from the joined row', async () => {
      const { db: fakeDb, state } = recordingDb([
        stateRow({
          openPauseEventId: 'pause-1',
          openPauseResumesAt: null,
        }),
      ]);

      const result = await getKiloPassStateForUser(fakeDb, 'user-1');

      expect(result).toEqual(
        expect.objectContaining({
          status: 'paused',
          resumesAt: null,
        })
      );
      expect(state.statements).toEqual([{ joins: 2, forCalls: [] }]);
    });

    test('executes a single joined statement for an expired store-managed subscription', async () => {
      const expiresAt = '2025-02-01T00:00:00.000Z';
      const { db: fakeDb, state } = recordingDb([
        stateRow({
          paymentProvider: KiloPassPaymentProvider.AppStore,
          stripeSubscriptionId: null,
          providerSubscriptionId: 'store-sub-1',
          latestStorePurchaseExpiresAt: expiresAt,
        }),
      ]);

      const result = await getKiloPassStateForUser(fakeDb, 'user-1');

      expect(result).toEqual(
        expect.objectContaining({
          status: 'canceled',
          cancelAtPeriodEnd: false,
          endedAt: expiresAt,
          resumesAt: null,
        })
      );
      expect(state.statements).toEqual([{ joins: 2, forCalls: [] }]);
    });

    test('locks subscription rows before reading joined dependent tables', async () => {
      const { db: fakeDb, state } = recordingDb([
        stateRow(),
        stateRow({
          openPauseEventId: 'pause-1',
          openPauseResumesAt: '2025-10-01T00:00:00.000Z',
        }),
      ]);

      const result = await getKiloPassStateForUser(fakeDb, 'user-1', { forUpdate: true });

      expect(result).toEqual(
        expect.objectContaining({
          status: 'paused',
          resumesAt: '2025-10-01T00:00:00.000Z',
        })
      );
      expect(state.statements).toEqual([
        { joins: 0, forCalls: [{ lock: 'update', options: undefined }] },
        { joins: 2, forCalls: [] },
      ]);
    });

    test('getKiloPassStatesForUsers reads all users in one joined statement', async () => {
      const { db: fakeDb, state } = recordingDb([
        [
          stateRow({ kiloUserId: 'user-1' }),
          stateRow({
            kiloUserId: 'user-2',
            openPauseEventId: 'pause-1',
            openPauseResumesAt: null,
            tier: KiloPassTier.Tier49,
          }),
          stateRow({
            kiloUserId: 'user-1',
            status: 'canceled',
          }),
        ],
      ]);

      const states = await getKiloPassStatesForUsers(fakeDb, ['user-1', 'user-2', 'user-3']);

      expect(states.get('user-1')).toEqual(expect.objectContaining({ status: 'active' }));
      expect(states.get('user-2')).toEqual(
        expect.objectContaining({ status: 'paused', tier: KiloPassTier.Tier49 })
      );
      expect(states.has('user-3')).toBe(false);
      expect(state.statements).toEqual([{ joins: 2, forCalls: [] }]);
    });

    test('returns null when the locked subscription disappears before the joined read', async () => {
      const { db: fakeDb, state } = recordingDb([stateRow()]);

      const result = await getKiloPassStateForUser(fakeDb, 'user-1', { forUpdate: true });

      expect(result).toBeNull();
      expect(state.statements).toEqual([
        { joins: 0, forCalls: [{ lock: 'update', options: undefined }] },
        { joins: 2, forCalls: [] },
      ]);
    });
  });
});
