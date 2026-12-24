/* eslint-disable drizzle/enforce-delete-with-where */
import { and, eq, inArray, sql } from 'drizzle-orm';

import {
  processCodingPlanCancellationAtPeriodEnd,
  runCodingPlanBillingLifecycleCron,
} from '@/lib/coding-plans/billing-lifecycle-cron';
import { subscribeToCodingPlan, uploadKeysToInventory } from '@/lib/coding-plans';
import type { CodingPlanId } from '@/lib/coding-plans/pricing';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { maybePerformAutoTopUp } from '@kilocode/web-shared/lib/autoTopUp';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import {
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { sealedInventoryColumns } from '@/tests/helpers/coding-plan-inventory.helper';
import { getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import {
  byok_api_keys,
  coding_plan_key_inventory,
  coding_plan_subscriptions,
  coding_plan_terms,
  credit_transactions,
  kilocode_users,
} from '@kilocode/db/schema';

jest.mock('@kilocode/web-shared/lib/autoTopUp', () => ({
  maybePerformAutoTopUp: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus', () => ({
  maybeIssueKiloPassBonusFromUsageThreshold: jest.fn(async () => {}),
}));
jest.mock('@kilocode/db/credit-expiration', () => {
  const actual = jest.requireActual('@kilocode/db/credit-expiration');
  return {
    ...actual,
    reconcileCreditExpirationsInTransaction: jest.fn((...args: unknown[]) =>
      actual.reconcileCreditExpirationsInTransaction(...args)
    ),
  };
});
const MAX_PLAN_ID = 'minimax-token-plan-max';
const ADMIN_USER_ID = 'admin-user-id';
const BYTEPLUS_PLAN_ID = 'byteplus-coding-plan-team-lite';
const BYTEPLUS_PRO_PLAN_ID = 'byteplus-coding-plan-team-pro';
const COST_MICRODOLLARS = 20_000_000;
const MAX_COST_MICRODOLLARS = 50_000_000;
const BYTEPLUS_PRO_COST_MICRODOLLARS = 100_000_000;
const dueAt = new Date(Date.now() - 60_000).toISOString();

async function createSubscription(
  balance = COST_MICRODOLLARS,
  autoTopUpEnabled = false,
  planId: CodingPlanId = BYTEPLUS_PLAN_ID
) {
  const user = await insertTestUser({
    total_microdollars_acquired: balance,
    microdollars_used: 0,
    auto_top_up_enabled: autoTopUpEnabled,
  });
  const upstreamPlanId = `upstream-plan-${crypto.randomUUID()}`;
  await uploadKeysToInventory(
    planId === BYTEPLUS_PLAN_ID || planId === BYTEPLUS_PRO_PLAN_ID ? 'byteplus-coding' : 'minimax',
    planId,
    [`cron-key-${crypto.randomUUID()}::${upstreamPlanId}`],
    ADMIN_USER_ID,
    {
      validateCredential: async ({ providerId }) =>
        providerId === 'byteplus-coding'
          ? { valid: true, upstreamUsageId: `seat-${upstreamPlanId}` }
          : { valid: true },
    }
  );
  const created = await subscribeToCodingPlan(user.id, planId, `activate-${crypto.randomUUID()}`);
  await db
    .update(coding_plan_subscriptions)
    .set({ current_period_end: dueAt, credit_renewal_at: dueAt })
    .where(eq(coding_plan_subscriptions.id, created.subscriptionId));
  return { user, subscriptionId: created.subscriptionId };
}

// MiniMax Token Plans are closed to new signups (see pricing.ts). This seeds a
// pre-existing MiniMax subscription directly, bypassing subscribeToCodingPlan,
// to confirm the billing lifecycle cron still renews a grandfathered MiniMax
// subscriber correctly.
async function createGrandfatheredMiniMaxSubscription(planId: CodingPlanId, cost: number) {
  const user = await insertTestUser({
    total_microdollars_acquired: cost * 2,
    microdollars_used: 0,
  });
  const [inventory] = await db
    .insert(coding_plan_key_inventory)
    .values({
      plan_id: planId,
      provider_id: 'minimax',
      upstream_plan_id: `minimax-grandfathered-${crypto.randomUUID()}`,
      ...sealedInventoryColumns(`grandfathered-${crypto.randomUUID()}`),
      credential_fingerprint: crypto.randomUUID(),
      status: 'assigned',
      assigned_to_user_id: user.id,
      assigned_at: new Date().toISOString(),
    })
    .returning();
  const [installedByok] = await db
    .insert(byok_api_keys)
    .values({
      kilo_user_id: user.id,
      provider_id: 'minimax',
      encrypted_api_key_envelope: testByokEnvelope('grandfathered-installed-key'),
      management_source: 'coding_plan',
      created_by: user.id,
    })
    .returning();
  const [subscription] = await db
    .insert(coding_plan_subscriptions)
    .values({
      user_id: user.id,
      plan_id: planId,
      provider_id: 'minimax',
      key_inventory_id: inventory.id,
      installed_byok_key_id: installedByok.id,
      status: 'active',
      cost_microdollars: cost,
      billing_period_days: 30,
      current_period_start: new Date().toISOString(),
      current_period_end: dueAt,
      credit_renewal_at: dueAt,
    })
    .returning();
  return { user, subscriptionId: subscription.id };
}

useFakeByokKms();

async function insertDueSubscriptions(
  subscriptionsPerUser: number[],
  options: {
    totalMicrodollarsAcquired: number;
    microdollarsUsed: number;
    autoTopUpEnabled?: boolean;
    kiloPassThreshold?: number | null;
  }
) {
  const users = subscriptionsPerUser.map(() =>
    defineTestUserInsert({
      id: `due-user-${crypto.randomUUID()}`,
      total_microdollars_acquired: options.totalMicrodollarsAcquired,
      microdollars_used: options.microdollarsUsed,
      auto_top_up_enabled: options.autoTopUpEnabled ?? false,
      kilo_pass_threshold: options.kiloPassThreshold ?? null,
    })
  );
  await db.insert(kilocode_users).values(users);
  const userIds = users.map(user => user.id!);
  const subscriptionSpecs = subscriptionsPerUser.flatMap((count, userIndex) =>
    Array.from({ length: count }, (_, subscriptionIndex) => ({
      userId: userIds[userIndex]!,
      planId: subscriptionIndex === 0 ? BYTEPLUS_PLAN_ID : 'minimax-token-plan-plus',
      providerId: subscriptionIndex === 0 ? 'byteplus-coding' : 'minimax',
      inventoryKey: `due-plan-${crypto.randomUUID()}`,
    }))
  );
  const inventories = await db
    .insert(coding_plan_key_inventory)
    .values(
      subscriptionSpecs.map(spec => ({
        plan_id: spec.planId,
        provider_id: spec.providerId,
        upstream_plan_id: spec.inventoryKey,
        credential_fingerprint: crypto.randomUUID(),
        status: 'assigned' as const,
        assigned_to_user_id: spec.userId,
        assigned_at: dueAt,
      }))
    )
    .returning({
      id: coding_plan_key_inventory.id,
      upstream_plan_id: coding_plan_key_inventory.upstream_plan_id,
    });
  const inventoryIdByKey = new Map(
    inventories.map(inventory => [inventory.upstream_plan_id, inventory.id])
  );
  const subscriptions = await db
    .insert(coding_plan_subscriptions)
    .values(
      subscriptionSpecs.map(spec => ({
        user_id: spec.userId,
        plan_id: spec.planId,
        provider_id: spec.providerId,
        key_inventory_id: inventoryIdByKey.get(spec.inventoryKey)!,
        status: 'active' as const,
        cost_microdollars: COST_MICRODOLLARS,
        billing_period_days: 30,
        current_period_start: dueAt,
        current_period_end: dueAt,
        credit_renewal_at: dueAt,
      }))
    )
    .returning({
      id: coding_plan_subscriptions.id,
      user_id: coding_plan_subscriptions.user_id,
    });
  return { userIds, subscriptions };
}

afterEach(async () => {
  jest.mocked(maybePerformAutoTopUp).mockReset();
  jest.mocked(maybePerformAutoTopUp).mockImplementation(async () => undefined);
  jest.mocked(maybeIssueKiloPassBonusFromUsageThreshold).mockReset();
  jest.mocked(maybeIssueKiloPassBonusFromUsageThreshold).mockImplementation(async () => {});
  jest.mocked(reconcileCreditExpirationsInTransaction).mockClear();
  await db.delete(coding_plan_terms);
  await db.delete(coding_plan_subscriptions);
  await db.delete(byok_api_keys);
  await db.delete(coding_plan_key_inventory);
  await db.delete(credit_transactions);
  await db.delete(kilocode_users);
});

describe('Coding Plan billing lifecycle cron', () => {
  it('renews and cancels due subscriptions in bounded chunked transactions', async () => {
    const canceled = [
      await createSubscription(COST_MICRODOLLARS),
      await createSubscription(COST_MICRODOLLARS),
    ];
    await db
      .update(coding_plan_subscriptions)
      .set({ cancel_at_period_end: true })
      .where(
        inArray(
          coding_plan_subscriptions.id,
          canceled.map(subscription => subscription.subscriptionId)
        )
      );
    const renewed = [
      await createSubscription(COST_MICRODOLLARS * 2),
      await createSubscription(COST_MICRODOLLARS * 2),
    ];

    let transactionCount = 0;
    const originalTransaction = db.transaction.bind(db);
    const wrappedDatabase = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'transaction') {
          return async (...args: Parameters<typeof originalTransaction>) => {
            transactionCount++;
            return originalTransaction(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const summary = await runCodingPlanBillingLifecycleCron(wrappedDatabase);

    expect(summary.renewals).toBe(2);
    expect(summary.canceled_at_period_end).toBe(2);
    expect(transactionCount).toBe(2);
    const subscriptions = await db
      .select({ id: coding_plan_subscriptions.id, status: coding_plan_subscriptions.status })
      .from(coding_plan_subscriptions);
    expect(
      subscriptions
        .filter(subscription => subscription.status === 'active')
        .map(subscription => subscription.id)
        .sort()
    ).toEqual(renewed.map(subscription => subscription.subscriptionId).sort());
    expect(
      subscriptions
        .filter(subscription => subscription.status === 'canceled')
        .map(subscription => subscription.id)
        .sort()
    ).toEqual(canceled.map(subscription => subscription.subscriptionId).sort());
  });

  it('skips row-locked due subscriptions instead of blocking the sweep', async () => {
    const locked = await createSubscription(COST_MICRODOLLARS * 2);
    const free = await createSubscription(COST_MICRODOLLARS * 2);

    const summary = await db.transaction(async lockTx => {
      await lockTx.execute(
        sql`SELECT id FROM coding_plan_subscriptions WHERE id = ${locked.subscriptionId} FOR UPDATE`
      );
      const originalTransaction = db.transaction.bind(db);
      const wrappedDatabase = new Proxy(db, {
        get(target, property, receiver) {
          if (property === 'transaction') {
            return async (callback: Parameters<typeof originalTransaction>[0]) =>
              originalTransaction(async tx => {
                await tx.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
                return callback(tx);
              });
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return runCodingPlanBillingLifecycleCron(wrappedDatabase);
    });

    expect(summary).toMatchObject({ errors: 0, renewals: 1 });
    const [freeSubscription] = await db
      .select({ status: coding_plan_subscriptions.status })
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, free.subscriptionId));
    const [lockedSubscription] = await db
      .select({ status: coding_plan_subscriptions.status })
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, locked.subscriptionId));
    expect(freeSubscription.status).toBe('active');
    expect(lockedSubscription.status).toBe('active');
  });

  it('skips row-locked cancellations in the per-subscription fallback instead of blocking', async () => {
    const locked = await createSubscription(COST_MICRODOLLARS);
    const free = await createSubscription(COST_MICRODOLLARS);
    await db
      .update(coding_plan_subscriptions)
      .set({ cancel_at_period_end: true })
      .where(inArray(coding_plan_subscriptions.id, [locked.subscriptionId, free.subscriptionId]));

    let transactionCount = 0;
    const summary = await db.transaction(async lockTx => {
      await lockTx.execute(
        sql`SELECT id FROM coding_plan_subscriptions WHERE id = ${locked.subscriptionId} FOR UPDATE`
      );
      const originalTransaction = db.transaction.bind(db);
      const wrappedDatabase = new Proxy(db, {
        get(target, property, receiver) {
          if (property === 'transaction') {
            return async (callback: Parameters<typeof originalTransaction>[0]) => {
              transactionCount++;
              if (transactionCount === 1) {
                throw new Error('cancellation chunk failed');
              }
              return originalTransaction(async tx => {
                await tx.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
                return callback(tx);
              });
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return runCodingPlanBillingLifecycleCron(wrappedDatabase);
    });

    expect(summary).toMatchObject({ errors: 0, canceled_at_period_end: 1 });
    const [freeSubscription] = await db
      .select({ status: coding_plan_subscriptions.status })
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, free.subscriptionId));
    const [lockedSubscription] = await db
      .select({ status: coding_plan_subscriptions.status })
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, locked.subscriptionId));
    expect(freeSubscription.status).toBe('canceled');
    expect(lockedSubscription.status).toBe('active');
  });

  it('advances a keyset cursor past waiting past_due subscriptions across chunks', async () => {
    const waitingDueAt = new Date(Date.now() - 120_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, '.123456Z');
    const activeDueAt = new Date(Date.now() - 30_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, '.654321Z');
    const graceExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const waitingUsers = Array.from({ length: 100 }, () =>
      defineTestUserInsert({
        id: `waiting-user-${crypto.randomUUID()}`,
        total_microdollars_acquired: COST_MICRODOLLARS,
        microdollars_used: COST_MICRODOLLARS,
      })
    );
    await db.insert(kilocode_users).values(waitingUsers);
    const inventories = await db
      .insert(coding_plan_key_inventory)
      .values(
        waitingUsers.map(user => ({
          plan_id: BYTEPLUS_PLAN_ID,
          provider_id: 'byteplus-coding',
          upstream_plan_id: `waiting-plan-${crypto.randomUUID()}`,
          credential_fingerprint: crypto.randomUUID(),
          status: 'assigned' as const,
          assigned_to_user_id: user.id,
          assigned_at: waitingDueAt,
        }))
      )
      .returning({
        id: coding_plan_key_inventory.id,
        assigned_to_user_id: coding_plan_key_inventory.assigned_to_user_id,
      });
    const inventoryByUserId = new Map(
      inventories.map(inventory => [inventory.assigned_to_user_id!, inventory.id])
    );
    await db.insert(coding_plan_subscriptions).values(
      waitingUsers.map(user => ({
        user_id: user.id,
        plan_id: BYTEPLUS_PLAN_ID,
        provider_id: 'byteplus-coding',
        key_inventory_id: inventoryByUserId.get(user.id)!,
        status: 'past_due' as const,
        cost_microdollars: COST_MICRODOLLARS,
        billing_period_days: 30,
        current_period_start: waitingDueAt,
        current_period_end: waitingDueAt,
        credit_renewal_at: waitingDueAt,
        past_due_started_at: waitingDueAt,
        payment_grace_expires_at: graceExpiresAt,
        auto_top_up_attempted_for_due: waitingDueAt,
      }))
    );

    const active = await createSubscription(COST_MICRODOLLARS * 2);
    await db
      .update(coding_plan_subscriptions)
      .set({ current_period_end: activeDueAt, credit_renewal_at: activeDueAt })
      .where(eq(coding_plan_subscriptions.id, active.subscriptionId));

    const summary = await runCodingPlanBillingLifecycleCron(db);

    expect(summary.renewals).toBe(1);
    expect(summary.canceled_insufficient_balance).toBe(0);
    const [renewed] = await db
      .select({ status: coding_plan_subscriptions.status })
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, active.subscriptionId));
    expect(renewed.status).toBe('active');
    const [term] = await db
      .select({
        period_start: coding_plan_terms.period_start,
        idempotency_key: coding_plan_terms.idempotency_key,
      })
      .from(coding_plan_terms)
      .where(
        and(
          eq(coding_plan_terms.subscription_id, active.subscriptionId),
          eq(coding_plan_terms.kind, 'renewal')
        )
      );
    const { rows: persistedPeriodStarts } = await db.execute<{ period_start: string }>(sql`
      SELECT to_char(
        period_start AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      ) AS period_start
      FROM coding_plan_terms
      WHERE subscription_id = ${active.subscriptionId}
        AND kind = 'renewal'
    `);
    const renewalTransactions = await db
      .select({ credit_category: credit_transactions.credit_category })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, active.user.id));
    const renewalTransaction = renewalTransactions.find(transaction =>
      transaction.credit_category?.startsWith(`coding-plan:renewal:${active.subscriptionId}:`)
    );
    expect(persistedPeriodStarts).toEqual([{ period_start: activeDueAt }]);
    expect(term.idempotency_key).toContain('.654321');
    expect(term.period_start).toContain('.654321');
    expect(renewalTransaction?.credit_category).toContain('.654321');
  });

  it('renews an overdue subscription only once per sweep', async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const waitingDueTimes = Array.from({ length: 99 }, (_, index) =>
      new Date(now - (89 - Math.floor((index * 27) / 98)) * dayMs).toISOString()
    );
    const waitingUsers = waitingDueTimes.map(() =>
      defineTestUserInsert({
        id: `overdue-waiting-${crypto.randomUUID()}`,
        total_microdollars_acquired: COST_MICRODOLLARS,
        microdollars_used: COST_MICRODOLLARS,
      })
    );
    await db.insert(kilocode_users).values(waitingUsers);
    const inventories = await db
      .insert(coding_plan_key_inventory)
      .values(
        waitingUsers.map((user, index) => ({
          plan_id: BYTEPLUS_PLAN_ID,
          provider_id: 'byteplus-coding',
          upstream_plan_id: `overdue-waiting-plan-${crypto.randomUUID()}`,
          credential_fingerprint: crypto.randomUUID(),
          status: 'assigned' as const,
          assigned_to_user_id: user.id,
          assigned_at: waitingDueTimes[index],
        }))
      )
      .returning({
        id: coding_plan_key_inventory.id,
        assigned_to_user_id: coding_plan_key_inventory.assigned_to_user_id,
      });
    const inventoryByUserId = new Map(
      inventories.map(inventory => [inventory.assigned_to_user_id!, inventory.id])
    );
    const graceExpiresAt = new Date(now + 60 * 60 * 1000).toISOString();
    await db.insert(coding_plan_subscriptions).values(
      waitingUsers.map((user, index) => ({
        user_id: user.id,
        plan_id: BYTEPLUS_PLAN_ID,
        provider_id: 'byteplus-coding',
        key_inventory_id: inventoryByUserId.get(user.id)!,
        status: 'past_due' as const,
        cost_microdollars: COST_MICRODOLLARS,
        billing_period_days: 30,
        current_period_start: waitingDueTimes[index],
        current_period_end: waitingDueTimes[index],
        credit_renewal_at: waitingDueTimes[index],
        past_due_started_at: waitingDueTimes[index],
        payment_grace_expires_at: graceExpiresAt,
        auto_top_up_attempted_for_due: waitingDueTimes[index],
      }))
    );
    const overdueDueAt = new Date(now - 90 * dayMs).toISOString();
    const overdue = await createSubscription(COST_MICRODOLLARS * 3);
    await db
      .update(coding_plan_subscriptions)
      .set({ current_period_end: overdueDueAt, credit_renewal_at: overdueDueAt })
      .where(eq(coding_plan_subscriptions.id, overdue.subscriptionId));

    const summary = await runCodingPlanBillingLifecycleCron(db);

    expect(summary.renewals).toBe(1);
    const terms = await db
      .select({ kind: coding_plan_terms.kind })
      .from(coding_plan_terms)
      .where(eq(coding_plan_terms.subscription_id, overdue.subscriptionId));
    expect(terms.filter(term => term.kind === 'renewal')).toHaveLength(1);
  });

  it('isolates a failing renewal so other due subscriptions still renew', async () => {
    const failing = await createSubscription(COST_MICRODOLLARS * 2);
    const healthy = await createSubscription(COST_MICRODOLLARS * 2);
    const { rows: renewalDueRows } = await db.execute<{ renewal_due: string }>(sql`
      SELECT credit_renewal_at::text AS renewal_due
      FROM coding_plan_subscriptions
      WHERE id = ${failing.subscriptionId}
    `);
    await db.insert(credit_transactions).values({
      kilo_user_id: failing.user.id,
      amount_microdollars: -1,
      is_free: false,
      description: 'Existing renewal category collision',
      credit_category: `coding-plan:renewal:${failing.subscriptionId}:${
        renewalDueRows[0].renewal_due
      }`,
      check_category_uniqueness: true,
    });

    const summary = await runCodingPlanBillingLifecycleCron(db);

    expect(summary).toMatchObject({ renewals: 1, errors: 1 });
    const [failingSubscription] = await db
      .select({
        status: coding_plan_subscriptions.status,
        credit_renewal_at: coding_plan_subscriptions.credit_renewal_at,
      })
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, failing.subscriptionId));
    const [healthySubscription] = await db
      .select({
        status: coding_plan_subscriptions.status,
        credit_renewal_at: coding_plan_subscriptions.credit_renewal_at,
      })
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, healthy.subscriptionId));
    expect(failingSubscription.status).toBe('active');
    expect(new Date(failingSubscription.credit_renewal_at).getTime()).toBe(
      new Date(dueAt).getTime()
    );
    expect(healthySubscription.status).toBe('active');
    expect(new Date(healthySubscription.credit_renewal_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('retries payer loading individually after a batch failure', async () => {
    const first = await createSubscription(COST_MICRODOLLARS, true);
    const second = await createSubscription(COST_MICRODOLLARS, true);
    let payerSelectAttempts = 0;
    const wrappedDatabase = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'select') {
          return (...args: Parameters<typeof db.select>) => {
            payerSelectAttempts++;
            if (payerSelectAttempts === 1) {
              throw new Error('payer batch load failed');
            }
            return db.select(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const summary = await runCodingPlanBillingLifecycleCron(wrappedDatabase);

    expect(summary).toMatchObject({ past_due_started: 2, auto_top_up_triggered: 2 });
    expect(payerSelectAttempts).toBe(3);
    expect(maybePerformAutoTopUp).toHaveBeenCalledTimes(2);
    expect(maybePerformAutoTopUp).toHaveBeenCalledWith(
      expect.objectContaining({ id: first.user.id })
    );
    expect(maybePerformAutoTopUp).toHaveBeenCalledWith(
      expect.objectContaining({ id: second.user.id })
    );
  });

  it('runs auto top-up recovery with bounded concurrency and sequential per-user attempts', async () => {
    const { userIds } = await insertDueSubscriptions([2, 1, 1, 1, 1, 1, 1, 1, 1, 1], {
      totalMicrodollarsAcquired: COST_MICRODOLLARS * 2,
      microdollarsUsed: COST_MICRODOLLARS * 2,
      autoTopUpEnabled: true,
    });
    const multiSubscriptionUserId = userIds[0];
    let inFlight = 0;
    let peakInFlight = 0;
    const inFlightByUser = new Map<string, number>();
    const peakByUser = new Map<string, number>();
    jest.mocked(maybePerformAutoTopUp).mockImplementation(async payer => {
      const userId = (payer as { id: string }).id;
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const userInFlight = (inFlightByUser.get(userId) ?? 0) + 1;
      inFlightByUser.set(userId, userInFlight);
      peakByUser.set(userId, Math.max(peakByUser.get(userId) ?? 0, userInFlight));
      await new Promise(resolve => setTimeout(resolve, 20));
      inFlight--;
      inFlightByUser.set(userId, userInFlight - 1);
    });

    const summary = await runCodingPlanBillingLifecycleCron(db);

    expect(summary).toMatchObject({ past_due_started: 11, auto_top_up_triggered: 11 });
    expect(maybePerformAutoTopUp).toHaveBeenCalledTimes(11);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(8);
    expect(peakByUser.get(multiSubscriptionUserId)).toBe(1);
  });

  it('evaluates usage bonuses concurrently and completes them before auto top-up recovery', async () => {
    const { userIds: bonusUserIds } = await insertDueSubscriptions(
      Array.from({ length: 10 }, () => 1),
      {
        totalMicrodollarsAcquired: COST_MICRODOLLARS * 2,
        microdollarsUsed: COST_MICRODOLLARS,
        kiloPassThreshold: 0,
      }
    );
    await insertDueSubscriptions([1], {
      totalMicrodollarsAcquired: COST_MICRODOLLARS * 2,
      microdollarsUsed: COST_MICRODOLLARS * 2,
      autoTopUpEnabled: true,
    });
    let bonusInFlight = 0;
    let bonusPeakInFlight = 0;
    let bonusCompleted = 0;
    jest.mocked(maybeIssueKiloPassBonusFromUsageThreshold).mockImplementation(async () => {
      bonusInFlight++;
      bonusPeakInFlight = Math.max(bonusPeakInFlight, bonusInFlight);
      await new Promise(resolve => setTimeout(resolve, 20));
      bonusInFlight--;
      bonusCompleted++;
    });
    let completedBonusesWhenAutoTopUpStarted: number | null = null;
    jest.mocked(maybePerformAutoTopUp).mockImplementation(async () => {
      completedBonusesWhenAutoTopUpStarted ??= bonusCompleted;
    });

    const summary = await runCodingPlanBillingLifecycleCron(db);

    expect(summary).toMatchObject({ renewals: 10, past_due_started: 1, auto_top_up_triggered: 1 });
    expect(maybeIssueKiloPassBonusFromUsageThreshold).toHaveBeenCalledTimes(10);
    const bonusCalls = jest.mocked(maybeIssueKiloPassBonusFromUsageThreshold).mock.calls;
    expect(bonusCalls.map(([params]) => params.kiloUserId)).toEqual(
      expect.arrayContaining(bonusUserIds)
    );
    expect(bonusPeakInFlight).toBeGreaterThan(1);
    expect(bonusPeakInFlight).toBeLessThanOrEqual(8);
    expect(completedBonusesWhenAutoTopUpStarted).toBe(10);
  });

  it('loads a missing batch payer once per user even with multiple due terms', async () => {
    await insertDueSubscriptions([2, 1], {
      totalMicrodollarsAcquired: COST_MICRODOLLARS * 2,
      microdollarsUsed: COST_MICRODOLLARS * 2,
      autoTopUpEnabled: true,
    });
    let payerSelectAttempts = 0;
    const wrappedDatabase = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'select') {
          return (...args: Parameters<typeof db.select>) => {
            payerSelectAttempts++;
            if (payerSelectAttempts === 1) {
              throw new Error('payer batch load failed');
            }
            return db.select(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const summary = await runCodingPlanBillingLifecycleCron(wrappedDatabase);

    expect(summary).toMatchObject({ past_due_started: 3, auto_top_up_triggered: 3 });
    expect(payerSelectAttempts).toBe(3);
    expect(maybePerformAutoTopUp).toHaveBeenCalledTimes(3);
  });

  it('isolates a failing auto top-up so other users still recover', async () => {
    const { userIds } = await insertDueSubscriptions([1, 1], {
      totalMicrodollarsAcquired: COST_MICRODOLLARS,
      microdollarsUsed: COST_MICRODOLLARS,
      autoTopUpEnabled: true,
    });
    const failingUserId = userIds[0];
    jest.mocked(maybePerformAutoTopUp).mockImplementation(async payer => {
      if ((payer as { id: string }).id === failingUserId) {
        throw new Error('top-up failed');
      }
    });

    const summary = await runCodingPlanBillingLifecycleCron(db);

    expect(summary).toMatchObject({ past_due_started: 2, auto_top_up_triggered: 2, errors: 0 });
    expect(maybePerformAutoTopUp).toHaveBeenCalledTimes(2);
  });

  it('continues per-payer auto top-up when one individual payer load fails', async () => {
    const first = await createSubscription(COST_MICRODOLLARS, true);
    const second = await createSubscription(COST_MICRODOLLARS, true);
    let payerSelectAttempts = 0;
    const wrappedDatabase = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'select') {
          return (...args: Parameters<typeof db.select>) => {
            payerSelectAttempts++;
            if (payerSelectAttempts === 1) {
              throw new Error('payer batch load failed');
            }
            if (payerSelectAttempts === 2) {
              throw new Error('individual payer load failed');
            }
            return db.select(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const summary = await runCodingPlanBillingLifecycleCron(wrappedDatabase);

    expect(summary).toMatchObject({ past_due_started: 2, auto_top_up_triggered: 1 });
    expect(payerSelectAttempts).toBe(3);
    expect(maybePerformAutoTopUp).toHaveBeenCalledTimes(1);
    const attemptedIds = jest
      .mocked(maybePerformAutoTopUp)
      .mock.calls.map(([payer]) => (payer as { id: string }).id);
    expect(attemptedIds).toHaveLength(1);
    expect([first.user.id, second.user.id]).toContain(attemptedIds[0]);
  });

  it('does not count an auto top-up when the payer cannot be loaded', async () => {
    await createSubscription(COST_MICRODOLLARS, true);
    const wrappedDatabase = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'select') {
          return () => {
            throw new Error('payer load failed');
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const summary = await runCodingPlanBillingLifecycleCron(wrappedDatabase);

    expect(summary).toMatchObject({ past_due_started: 1, auto_top_up_triggered: 0 });
    expect(maybePerformAutoTopUp).not.toHaveBeenCalled();
  });

  it('renews multiple due subscriptions for one user sequentially with exact baselines', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: COST_MICRODOLLARS * 2,
      microdollars_used: 0,
      auto_top_up_enabled: false,
    });
    const firstDueAt = new Date(Date.now() - 120_000).toISOString();
    const secondDueAt = new Date(Date.now() - 60_000).toISOString();
    const inventories = await db
      .insert(coding_plan_key_inventory)
      .values([
        {
          plan_id: BYTEPLUS_PLAN_ID,
          provider_id: 'byteplus-coding',
          upstream_plan_id: `multi-first-${crypto.randomUUID()}`,
          ...sealedInventoryColumns(`multi-first-${crypto.randomUUID()}`),
          credential_fingerprint: crypto.randomUUID(),
          status: 'assigned',
          assigned_to_user_id: user.id,
          assigned_at: firstDueAt,
        },
        {
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          upstream_plan_id: `multi-second-${crypto.randomUUID()}`,
          ...sealedInventoryColumns(`multi-second-${crypto.randomUUID()}`),
          credential_fingerprint: crypto.randomUUID(),
          status: 'assigned',
          assigned_to_user_id: user.id,
          assigned_at: secondDueAt,
        },
      ])
      .returning({ id: coding_plan_key_inventory.id, plan_id: coding_plan_key_inventory.plan_id });
    const inventoryByPlan = new Map(
      inventories.map(inventory => [inventory.plan_id, inventory.id])
    );
    await db.insert(coding_plan_subscriptions).values([
      {
        user_id: user.id,
        plan_id: BYTEPLUS_PLAN_ID,
        provider_id: 'byteplus-coding',
        key_inventory_id: inventoryByPlan.get(BYTEPLUS_PLAN_ID)!,
        status: 'active',
        cost_microdollars: COST_MICRODOLLARS,
        billing_period_days: 30,
        current_period_start: firstDueAt,
        current_period_end: firstDueAt,
        credit_renewal_at: firstDueAt,
      },
      {
        user_id: user.id,
        plan_id: 'minimax-token-plan-plus',
        provider_id: 'minimax',
        key_inventory_id: inventoryByPlan.get('minimax-token-plan-plus')!,
        status: 'active',
        cost_microdollars: COST_MICRODOLLARS,
        billing_period_days: 30,
        current_period_start: secondDueAt,
        current_period_end: secondDueAt,
        credit_renewal_at: secondDueAt,
      },
    ]);

    const summary = await runCodingPlanBillingLifecycleCron(db);

    expect(summary.renewals).toBe(2);
    const transactions = await db
      .select({
        description: credit_transactions.description,
        baseline: credit_transactions.original_baseline_microdollars_used,
      })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id));
    expect(transactions).toHaveLength(2);
    expect(transactions).toEqual(
      expect.arrayContaining([
        {
          description: 'Coding plan renewal: BytePlus Enterprise Coding Plan Lite',
          baseline: 0,
        },
        {
          description: 'Coding plan renewal: MiniMax Token Plan Plus',
          baseline: COST_MICRODOLLARS,
        },
      ])
    );
    const [savedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(savedUser.microdollars_used).toBe(COST_MICRODOLLARS * 2);
  });

  it('reconciles due credit expirations during scheduled renewal', async () => {
    const { user } = await createSubscription(COST_MICRODOLLARS * 2);
    await db
      .update(kilocode_users)
      .set({ next_credit_expiration_at: dueAt })
      .where(eq(kilocode_users.id, user.id));
    jest.mocked(reconcileCreditExpirationsInTransaction).mockClear();

    const summary = await runCodingPlanBillingLifecycleCron(db);

    expect(summary.renewals).toBe(1);
    expect(reconcileCreditExpirationsInTransaction).toHaveBeenCalledWith(
      { type: 'user', id: user.id },
      expect.anything(),
      expect.any(Date),
      { onlyIfDue: true }
    );
  });

  it('renews atomically with a charged term and retains assigned access', async () => {
    const { subscriptionId } = await createSubscription(COST_MICRODOLLARS * 2);

    const summary = await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const terms = await db
      .select()
      .from(coding_plan_terms)
      .where(eq(coding_plan_terms.subscription_id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    const renewalTransaction = await db
      .select({
        description: credit_transactions.description,
        createdAt: credit_transactions.created_at,
      })
      .from(credit_transactions)
      .where(
        eq(
          credit_transactions.description,
          'Coding plan renewal: BytePlus Enterprise Coding Plan Lite'
        )
      );

    expect(summary.renewals).toBe(1);
    expect(subscription.status).toBe('active');
    expect(terms.map(term => term.kind)).toEqual(['activation', 'renewal']);
    expect(renewalTransaction).toEqual([
      {
        description: 'Coding plan renewal: BytePlus Enterprise Coding Plan Lite',
        createdAt: expect.any(String),
      },
    ]);
    expect(credential.status).toBe('assigned');
  });

  it('uses the subscribed MiniMax token plan name and snapshotted cost during renewal for a grandfathered subscriber', async () => {
    const { subscriptionId } = await createGrandfatheredMiniMaxSubscription(
      MAX_PLAN_ID,
      MAX_COST_MICRODOLLARS
    );

    const summary = await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const renewalTransaction = await db
      .select({
        amountMicrodollars: credit_transactions.amount_microdollars,
        description: credit_transactions.description,
      })
      .from(credit_transactions)
      .where(eq(credit_transactions.description, 'Coding plan renewal: MiniMax Token Plan Max'));

    expect(summary.renewals).toBe(1);
    expect(subscription.plan_id).toBe(MAX_PLAN_ID);
    expect(subscription.cost_microdollars).toBe(MAX_COST_MICRODOLLARS);
    expect(renewalTransaction).toEqual([
      {
        amountMicrodollars: -MAX_COST_MICRODOLLARS,
        description: 'Coding plan renewal: MiniMax Token Plan Max',
      },
    ]);
  });

  it('renews BytePlus for 20 credits while retaining its assigned credential', async () => {
    const { subscriptionId } = await createSubscription(
      COST_MICRODOLLARS * 2,
      false,
      BYTEPLUS_PLAN_ID
    );

    const summary = await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    const renewal = await db
      .select({ description: credit_transactions.description })
      .from(credit_transactions)
      .where(
        eq(
          credit_transactions.description,
          'Coding plan renewal: BytePlus Enterprise Coding Plan Lite'
        )
      );

    expect(summary.renewals).toBe(1);
    expect(subscription).toMatchObject({
      plan_id: BYTEPLUS_PLAN_ID,
      provider_id: 'byteplus-coding',
      cost_microdollars: COST_MICRODOLLARS,
      billing_period_days: 30,
    });
    expect(credential.status).toBe('assigned');
    expect(renewal).toEqual([
      { description: 'Coding plan renewal: BytePlus Enterprise Coding Plan Lite' },
    ]);
  });

  it('renews BytePlus Pro for 100 credits while retaining its assigned credential', async () => {
    const { subscriptionId } = await createSubscription(
      BYTEPLUS_PRO_COST_MICRODOLLARS * 2,
      false,
      BYTEPLUS_PRO_PLAN_ID
    );

    const summary = await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    const renewal = await db
      .select({ description: credit_transactions.description })
      .from(credit_transactions)
      .where(
        eq(
          credit_transactions.description,
          'Coding plan renewal: BytePlus Enterprise Coding Plan Pro'
        )
      );

    expect(summary.renewals).toBe(1);
    expect(subscription).toMatchObject({
      plan_id: BYTEPLUS_PRO_PLAN_ID,
      provider_id: 'byteplus-coding',
      cost_microdollars: BYTEPLUS_PRO_COST_MICRODOLLARS,
      billing_period_days: 30,
    });
    expect(credential.status).toBe('assigned');
    expect(renewal).toEqual([
      { description: 'Coding plan renewal: BytePlus Enterprise Coding Plan Pro' },
    ]);
  });

  it('renews after the subscriber deletes the installed provider BYOK key', async () => {
    const { subscriptionId } = await createSubscription(COST_MICRODOLLARS * 2);
    const [before] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    await db.delete(byok_api_keys).where(eq(byok_api_keys.id, before.installed_byok_key_id!));

    const summary = await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));

    expect(summary.renewals).toBe(1);
    expect(subscription.status).toBe('active');
    expect(subscription.installed_byok_key_id).toBeNull();
  });

  it('ends user-canceled access at period end and queues credential revocation', async () => {
    const { subscriptionId } = await createSubscription(COST_MICRODOLLARS);
    await db
      .update(coding_plan_subscriptions)
      .set({ cancel_at_period_end: true })
      .where(eq(coding_plan_subscriptions.id, subscriptionId));

    const summary = await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(summary.canceled_at_period_end).toBe(1);
    expect(subscription.status).toBe('canceled');
    expect(subscription.cancellation_reason).toBe('user_canceled');
    expect(subscription.installed_byok_key_id).toBeNull();
    expect(credential.status).toBe('revocation_pending');
    expect(credential.upstream_plan_id).toEqual(expect.any(String));
    expect(credential.encrypted_api_key_envelope).toBeNull();
    expect(credential.assigned_to_user_id).toBeNull();
    expect(credential.assigned_at).toBeNull();
    expect(maybePerformAutoTopUp).not.toHaveBeenCalled();
  });

  it('rechecks an extended cancellation deadline after a stale sweep selection', async () => {
    const { subscriptionId } = await createSubscription(COST_MICRODOLLARS);
    const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    await db
      .update(coding_plan_subscriptions)
      .set({
        cancel_at_period_end: true,
        current_period_end: futureEnd,
        credit_renewal_at: futureEnd,
      })
      .where(eq(coding_plan_subscriptions.id, subscriptionId));

    await expect(
      processCodingPlanCancellationAtPeriodEnd(db, subscriptionId, new Date().toISOString())
    ).resolves.toBe(false);

    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    expect(subscription.status).toBe('active');
    expect(subscription.cancel_at_period_end).toBe(true);
    expect(subscription.installed_byok_key_id).not.toBeNull();
    expect(credential.status).toBe('assigned');
    expect(credential.encrypted_api_key_envelope).not.toBeNull();
  });

  it('rechecks an extended renewal deadline after a stale sweep selection', async () => {
    const { user, subscriptionId } = await createSubscription(COST_MICRODOLLARS * 2);
    const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    await db
      .update(coding_plan_subscriptions)
      .set({ current_period_end: futureEnd, credit_renewal_at: futureEnd })
      .where(eq(coding_plan_subscriptions.id, subscriptionId));

    const summary = await runCodingPlanBillingLifecycleCron(db);
    expect(summary.renewals).toBe(0);

    const terms = await db
      .select()
      .from(coding_plan_terms)
      .where(eq(coding_plan_terms.subscription_id, subscriptionId));
    const [savedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(terms.map(term => term.kind)).toEqual(['activation']);
    expect(savedUser.microdollars_used).toBe(COST_MICRODOLLARS);
  });

  it('terminates unfunded renewal immediately when auto-top-up is disabled', async () => {
    const { subscriptionId } = await createSubscription();

    const summary = await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(summary.canceled_insufficient_balance).toBe(1);
    expect(subscription.status).toBe('canceled');
    expect(subscription.cancellation_reason).toBe('insufficient_credits');
    expect(credential.status).toBe('revocation_pending');
    expect(credential.encrypted_api_key_envelope).toBeNull();
    expect(credential.assigned_to_user_id).toBeNull();
    expect(credential.assigned_at).toBeNull();
  });

  it('allows one past-due grace period and one auto-top-up attempt', async () => {
    const { subscriptionId } = await createSubscription(COST_MICRODOLLARS, true);

    const firstSummary = await runCodingPlanBillingLifecycleCron(db);
    await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));

    expect(firstSummary.past_due_started).toBe(1);
    expect(subscription.status).toBe('past_due');
    expect(subscription.payment_grace_expires_at).not.toBeNull();
    expect(maybePerformAutoTopUp).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'reconciles expired principal and funds renewal once (balance read=%s)',
    async readBalance => {
      const { user, subscriptionId } = await createSubscription(COST_MICRODOLLARS * 2, true);
      const expiry = new Date(Date.now() - 60_000).toISOString();
      await db.insert(credit_transactions).values({
        kilo_user_id: user.id,
        amount_microdollars: COST_MICRODOLLARS,
        is_free: false,
        expiry_date: expiry,
        expiration_baseline_microdollars_used: COST_MICRODOLLARS,
        original_baseline_microdollars_used: COST_MICRODOLLARS,
        description: 'Unused principal at renewal',
      });
      const [payer] = await db
        .update(kilocode_users)
        .set({ next_credit_expiration_at: expiry })
        .where(eq(kilocode_users.id, user.id))
        .returning();

      if (readBalance) expect((await getBalanceForUser(payer)).balance).toBe(0);
      expect(maybePerformAutoTopUp).not.toHaveBeenCalled();

      await runCodingPlanBillingLifecycleCron(db);
      await runCodingPlanBillingLifecycleCron(db);
      const [subscription] = await db
        .select()
        .from(coding_plan_subscriptions)
        .where(eq(coding_plan_subscriptions.id, subscriptionId));
      expect(subscription.status).toBe('past_due');
      expect(maybePerformAutoTopUp).toHaveBeenCalledTimes(1);
      expect(maybePerformAutoTopUp).toHaveBeenCalledWith(
        expect.objectContaining({
          id: user.id,
          total_microdollars_acquired: COST_MICRODOLLARS,
          microdollars_used: COST_MICRODOLLARS,
        })
      );
    }
  );

  it('restores active status when credits arrive during grace', async () => {
    const { user, subscriptionId } = await createSubscription(COST_MICRODOLLARS, true);
    await runCodingPlanBillingLifecycleCron(db);
    await db
      .update(kilocode_users)
      .set({ total_microdollars_acquired: COST_MICRODOLLARS * 2 })
      .where(eq(kilocode_users.id, user.id));

    await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));

    expect(subscription.status).toBe('active');
    expect(subscription.payment_grace_expires_at).toBeNull();
  });

  it('terminates access when payment grace expires without funding', async () => {
    const { subscriptionId } = await createSubscription(COST_MICRODOLLARS, true);
    await runCodingPlanBillingLifecycleCron(db);
    await db
      .update(coding_plan_subscriptions)
      .set({ payment_grace_expires_at: dueAt })
      .where(eq(coding_plan_subscriptions.id, subscriptionId));

    await runCodingPlanBillingLifecycleCron(db);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(subscription.status).toBe('canceled');
    expect(subscription.cancellation_reason).toBe('insufficient_credits');
    expect(credential.status).toBe('revocation_pending');
    expect(credential.encrypted_api_key_envelope).toBeNull();
  });

  it('preserves a replacement provider key when scheduled cancellation is processed', async () => {
    const { subscriptionId, user } = await createSubscription(COST_MICRODOLLARS);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    await db
      .update(byok_api_keys)
      .set({ management_source: 'user' })
      .where(eq(byok_api_keys.id, subscription.installed_byok_key_id!));
    await db
      .update(coding_plan_subscriptions)
      .set({ cancel_at_period_end: true, installed_byok_key_id: null })
      .where(eq(coding_plan_subscriptions.id, subscriptionId));

    await runCodingPlanBillingLifecycleCron(db);
    const remainingKeys = await db
      .select()
      .from(byok_api_keys)
      .where(eq(byok_api_keys.kilo_user_id, user.id));

    expect(remainingKeys).toHaveLength(1);
    expect(remainingKeys[0].management_source).toBe('user');
  });

  it('clears stale revocation errors and lifecycle fields when the batch sweep cancels', async () => {
    const { subscriptionId } = await createSubscription(COST_MICRODOLLARS);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    await db
      .update(coding_plan_subscriptions)
      .set({
        cancel_at_period_end: true,
        past_due_started_at: dueAt,
        payment_grace_expires_at: dueAt,
        auto_top_up_attempted_for_due: dueAt,
      })
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    await db
      .update(coding_plan_key_inventory)
      .set({ last_revocation_error: 'stale revocation error' })
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    await runCodingPlanBillingLifecycleCron(db);

    const [canceled] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    expect(canceled).toMatchObject({
      status: 'canceled',
      cancellation_reason: 'user_canceled',
      cancel_at_period_end: false,
      installed_byok_key_id: null,
      past_due_started_at: null,
      payment_grace_expires_at: null,
      auto_top_up_attempted_for_due: null,
    });
    expect(credential.status).toBe('revocation_pending');
    expect(credential.last_revocation_error).toBeNull();
  });

  it('clears a stale revocation error when single-record cancellation runs', async () => {
    const { subscriptionId } = await createSubscription(COST_MICRODOLLARS);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    await db
      .update(coding_plan_subscriptions)
      .set({ cancel_at_period_end: true })
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    await db
      .update(coding_plan_key_inventory)
      .set({ last_revocation_error: 'stale revocation error' })
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    await expect(
      processCodingPlanCancellationAtPeriodEnd(db, subscriptionId, new Date().toISOString())
    ).resolves.toBe(true);

    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    expect(credential.status).toBe('revocation_pending');
    expect(credential.last_revocation_error).toBeNull();
  });

  it('clears a stale revocation error when unfunded renewal terminates access', async () => {
    const { subscriptionId } = await createSubscription();
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    await db
      .update(coding_plan_key_inventory)
      .set({ last_revocation_error: 'stale revocation error' })
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    const summary = await runCodingPlanBillingLifecycleCron(db);

    const [canceled] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId));
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    expect(summary.canceled_insufficient_balance).toBe(1);
    expect(canceled.cancellation_reason).toBe('insufficient_credits');
    expect(credential.status).toBe('revocation_pending');
    expect(credential.last_revocation_error).toBeNull();
  });
});
