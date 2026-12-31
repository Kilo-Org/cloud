import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  LEGACY_KILOCLAW_PRICE_VERSION,
  type KiloClawPriceVersion,
  collapseOrphanPersonalSubscriptionsOnDestroy,
  FundedRowDemotionRefusedError,
  markInstanceDestroyedWithPersonalSubscriptionCollapse,
  PersonalSubscriptionCollapseUQConflictError,
  PersonalSubscriptionDestroyConflictError,
} from '@kilocode/db';
import {
  kiloclaw_instances,
  kiloclaw_subscription_change_log,
  kiloclaw_subscriptions,
  kilocode_users,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';

import {
  listCurrentPersonalSubscriptionRows,
  resolveCurrentPersonalSubscriptionRow,
} from '@/lib/kiloclaw/current-personal-subscription';
import { enrollWithCredits as enrollWithCreditsImpl } from '@/lib/kiloclaw/credit-billing';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { bootstrapProvisionSubscriptionWithDb } from '../../../../../services/kiloclaw-billing/src/provision-bootstrap-shared';

const TEST_ACTOR = {
  actorType: 'system',
  actorId: 'personal-subscription-destroy-collapse-test',
} as const;

const DESTROY_REASON = 'destroy_path_inline_collapse';

type PersonalPlan = 'standard' | 'trial' | 'commit';
type PersonalStatus = 'active' | 'canceled' | 'trialing' | 'past_due';

type ExpectedChangeLogEntry = {
  subscriptionId: string;
  action: 'reassigned' | 'canceled';
  reason: string;
  beforeTransferredTo: string | null;
  afterTransferredTo: string | null;
  beforePlan: PersonalPlan;
  afterPlan?: PersonalPlan;
  beforeStatus: PersonalStatus;
  afterStatus?: PersonalStatus;
  beforeStripeSubscriptionId?: string | null;
  afterStripeSubscriptionId?: string | null;
  beforeStripeScheduleId?: string | null;
  afterStripeScheduleId?: string | null;
};

async function insertPersonalInstance(params: {
  createdAt: string;
  destroyedAt?: string;
  id: string;
  userId: string;
}) {
  await db.insert(kiloclaw_instances).values({
    id: params.id,
    user_id: params.userId,
    sandbox_id: `ki_${params.id.replaceAll('-', '')}`,
    created_at: params.createdAt,
    destroyed_at: params.destroyedAt ?? null,
  });
}

async function insertPersonalSubscription(params: {
  createdAt: string;
  id: string;
  instanceId: string | null;
  plan: PersonalPlan;
  paymentSource?: 'credits' | 'stripe' | null;
  status: PersonalStatus;
  stripeScheduleId?: string | null;
  stripeSubscriptionId?: string | null;
  suspendedAt?: string | null;
  transferredToSubscriptionId?: string | null;
  trialEndsAt?: string | null;
  trialStartedAt?: string | null;
  priceVersion?: KiloClawPriceVersion;
  userId: string;
}) {
  await db.insert(kiloclaw_subscriptions).values({
    id: params.id,
    user_id: params.userId,
    instance_id: params.instanceId,
    plan: params.plan,
    status: params.status,
    payment_source: params.paymentSource ?? (params.plan === 'trial' ? null : 'credits'),
    kiloclaw_price_version: params.priceVersion ?? LEGACY_KILOCLAW_PRICE_VERSION,
    stripe_subscription_id: params.stripeSubscriptionId ?? null,
    stripe_schedule_id: params.stripeScheduleId ?? null,
    suspended_at: params.suspendedAt ?? null,
    trial_started_at: params.trialStartedAt ?? null,
    trial_ends_at: params.trialEndsAt ?? null,
    cancel_at_period_end: false,
    transferred_to_subscription_id: params.transferredToSubscriptionId ?? null,
    created_at: params.createdAt,
    updated_at: params.createdAt,
  });
}

async function listUserSubscriptions(userId: string) {
  return await db
    .select()
    .from(kiloclaw_subscriptions)
    .where(eq(kiloclaw_subscriptions.user_id, userId))
    .orderBy(kiloclaw_subscriptions.created_at, kiloclaw_subscriptions.id);
}

async function listChangeLogsForSubscriptions(subscriptionIds: string[]) {
  if (subscriptionIds.length === 0) {
    return [];
  }

  return await db
    .select()
    .from(kiloclaw_subscription_change_log)
    .where(inArray(kiloclaw_subscription_change_log.subscription_id, subscriptionIds))
    .orderBy(
      kiloclaw_subscription_change_log.created_at,
      kiloclaw_subscription_change_log.subscription_id
    );
}

function expectTransferredToTargets(
  subscriptions: Awaited<ReturnType<typeof listUserSubscriptions>>,
  expectedTargets: Record<string, string | null>
) {
  expect(
    Object.fromEntries(
      subscriptions.map(subscription => [
        subscription.id,
        subscription.transferred_to_subscription_id,
      ])
    )
  ).toEqual(expectedTargets);
}

async function expectCurrentHead(params: { subscriptionId: string; userId: string }) {
  const currentRows = await listCurrentPersonalSubscriptionRows({ userId: params.userId });
  expect(currentRows).toHaveLength(1);
  expect(currentRows[0]?.subscription.id).toBe(params.subscriptionId);
}

async function expectNoChangeLogsForSubscriptions(subscriptionIds: string[]) {
  const logs = await listChangeLogsForSubscriptions(subscriptionIds);
  expect(logs).toHaveLength(0);
}

async function expectChangeLogsForSubscriptions(expectedEntries: ExpectedChangeLogEntry[]) {
  const logs = await listChangeLogsForSubscriptions(
    expectedEntries.map(entry => entry.subscriptionId)
  );

  expect(logs).toHaveLength(expectedEntries.length);

  for (const entry of expectedEntries) {
    const log = logs.find(
      candidate =>
        candidate.subscription_id === entry.subscriptionId &&
        candidate.action === entry.action &&
        candidate.reason === entry.reason
    );

    expect(log).toBeDefined();
    if (!log) {
      continue;
    }

    expect(log).toEqual(
      expect.objectContaining({
        actor_type: TEST_ACTOR.actorType,
        actor_id: TEST_ACTOR.actorId,
        action: entry.action,
        reason: entry.reason,
      })
    );

    const expectedBeforeState = {
      id: entry.subscriptionId,
      transferred_to_subscription_id: entry.beforeTransferredTo,
      plan: entry.beforePlan,
      status: entry.beforeStatus,
      ...(entry.beforeStripeSubscriptionId !== undefined
        ? { stripe_subscription_id: entry.beforeStripeSubscriptionId }
        : {}),
      ...(entry.beforeStripeScheduleId !== undefined
        ? { stripe_schedule_id: entry.beforeStripeScheduleId }
        : {}),
    };

    const expectedAfterState = {
      id: entry.subscriptionId,
      transferred_to_subscription_id: entry.afterTransferredTo,
      plan: entry.afterPlan ?? entry.beforePlan,
      status: entry.afterStatus ?? entry.beforeStatus,
      ...(entry.afterStripeSubscriptionId !== undefined ||
      entry.beforeStripeSubscriptionId !== undefined
        ? {
            stripe_subscription_id:
              entry.afterStripeSubscriptionId ?? entry.beforeStripeSubscriptionId ?? null,
          }
        : {}),
      ...(entry.afterStripeScheduleId !== undefined || entry.beforeStripeScheduleId !== undefined
        ? {
            stripe_schedule_id: entry.afterStripeScheduleId ?? entry.beforeStripeScheduleId ?? null,
          }
        : {}),
    };

    expect(log.before_state).toEqual(expect.objectContaining(expectedBeforeState));
    expect(log.after_state).toEqual(expect.objectContaining(expectedAfterState));
  }
}

function expectCollapseStructuredLog(params: {
  destroyedInstanceId: string;
  headPlan: PersonalPlan;
  headStatus: PersonalStatus;
  headStripeSubscriptionId: string | null;
  headSubscriptionId: string;
  rowCountAlive: number;
  rowCountTotal: number;
  updateCount: number;
  userId: string;
}) {
  expect(console.log).toHaveBeenCalledTimes(1);
  expect(console.log).toHaveBeenCalledWith(
    'personal_subscription_destroy_collapse_applied',
    expect.objectContaining(params)
  );
}

describe('personal subscription destroy collapse', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('collapses older personal rows when last alive instance is destroyed', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const instanceC = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const subscriptionC = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-03-01T00:00:00.000Z',
      destroyedAt: '2026-03-10T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-03-15T00:00:00.000Z',
      destroyedAt: '2026-03-20T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceC,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-03-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-03-15T00:00:00.000Z',
      plan: 'standard',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionC,
      userId: user.id,
      instanceId: instanceC,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceC,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: subscriptionC, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: subscriptionB,
      [subscriptionB]: subscriptionC,
      [subscriptionC]: null,
    });

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: subscriptionA,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionB,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: subscriptionB,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionC,
        beforePlan: 'standard',
        beforeStatus: 'canceled',
      },
    ]);

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: instanceC,
      rowCountTotal: 3,
      rowCountAlive: 0,
      headSubscriptionId: subscriptionC,
      headPlan: 'standard',
      headStatus: 'active',
      headStripeSubscriptionId: null,
      updateCount: 2,
    });
  });

  it('keeps an older funded commit row at the head above destroyed trials', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-commit-head@example.com',
    });

    const commitInstanceId = crypto.randomUUID();
    const commitSubscriptionId = crypto.randomUUID();
    const trialSubscriptions: Array<{ instanceId: string; subscriptionId: string }> = [];

    await insertPersonalInstance({
      id: commitInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: commitSubscriptionId,
      userId: user.id,
      instanceId: commitInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'commit',
      status: 'active',
    });

    for (let index = 0; index < 9; index += 1) {
      const instanceId = crypto.randomUUID();
      const subscriptionId = crypto.randomUUID();
      trialSubscriptions.push({ instanceId, subscriptionId });
      const createdAt = `2026-04-01T00:0${index + 1}:00.000Z`;

      await insertPersonalInstance({
        id: instanceId,
        userId: user.id,
        createdAt,
        destroyedAt: `2026-04-02T00:0${index + 1}:00.000Z`,
      });
      await insertPersonalSubscription({
        id: subscriptionId,
        userId: user.id,
        instanceId,
        createdAt,
        plan: 'trial',
        status: 'canceled',
      });
    }

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: commitInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: commitSubscriptionId, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    const expectedTargets: Record<string, string | null> = {
      [commitSubscriptionId]: null,
    };
    for (const [index, trial] of trialSubscriptions.entries()) {
      expectedTargets[trial.subscriptionId] =
        trialSubscriptions[index + 1]?.subscriptionId ?? commitSubscriptionId;
    }
    expectTransferredToTargets(subscriptions, expectedTargets);

    await expectChangeLogsForSubscriptions(
      trialSubscriptions.map((trial, index) => ({
        subscriptionId: trial.subscriptionId,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: trialSubscriptions[index + 1]?.subscriptionId ?? commitSubscriptionId,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      }))
    );

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: commitInstanceId,
      rowCountTotal: 10,
      rowCountAlive: 0,
      headSubscriptionId: commitSubscriptionId,
      headPlan: 'commit',
      headStatus: 'active',
      headStripeSubscriptionId: null,
      updateCount: 9,
    });
  });

  it('keeps an older Stripe-funded standard row at the head above destroyed trials', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-stripe-head@example.com',
    });

    const standardInstanceId = crypto.randomUUID();
    const standardSubscriptionId = crypto.randomUUID();
    const trialInstanceA = crypto.randomUUID();
    const trialInstanceB = crypto.randomUUID();
    const trialSubscriptionA = crypto.randomUUID();
    const trialSubscriptionB = crypto.randomUUID();

    await insertPersonalInstance({
      id: standardInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: trialInstanceA,
      userId: user.id,
      createdAt: '2026-04-01T00:01:00.000Z',
      destroyedAt: '2026-04-02T00:01:00.000Z',
    });
    await insertPersonalInstance({
      id: trialInstanceB,
      userId: user.id,
      createdAt: '2026-04-01T00:02:00.000Z',
      destroyedAt: '2026-04-02T00:02:00.000Z',
    });

    await insertPersonalSubscription({
      id: standardSubscriptionId,
      userId: user.id,
      instanceId: standardInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
      paymentSource: 'credits',
      stripeSubscriptionId: 'sub_destroy_collapse_standard',
    });
    await insertPersonalSubscription({
      id: trialSubscriptionA,
      userId: user.id,
      instanceId: trialInstanceA,
      createdAt: '2026-04-01T00:01:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: trialSubscriptionB,
      userId: user.id,
      instanceId: trialInstanceB,
      createdAt: '2026-04-01T00:02:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: standardInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: standardSubscriptionId, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [standardSubscriptionId]: null,
      [trialSubscriptionA]: trialSubscriptionB,
      [trialSubscriptionB]: standardSubscriptionId,
    });

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: trialSubscriptionA,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: trialSubscriptionB,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: trialSubscriptionB,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: standardSubscriptionId,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
    ]);

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: standardInstanceId,
      rowCountTotal: 3,
      rowCountAlive: 0,
      headSubscriptionId: standardSubscriptionId,
      headPlan: 'standard',
      headStatus: 'active',
      headStripeSubscriptionId: 'sub_destroy_collapse_standard',
      updateCount: 2,
    });
  });

  it('keeps a Stripe-funded row with a schedule at the head above destroyed trials', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-stripe-schedule-head@example.com',
    });

    const standardInstanceId = crypto.randomUUID();
    const standardSubscriptionId = crypto.randomUUID();
    const trialInstanceA = crypto.randomUUID();
    const trialInstanceB = crypto.randomUUID();
    const trialSubscriptionA = crypto.randomUUID();
    const trialSubscriptionB = crypto.randomUUID();

    await insertPersonalInstance({
      id: standardInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: trialInstanceA,
      userId: user.id,
      createdAt: '2026-04-01T00:01:00.000Z',
      destroyedAt: '2026-04-02T00:01:00.000Z',
    });
    await insertPersonalInstance({
      id: trialInstanceB,
      userId: user.id,
      createdAt: '2026-04-01T00:02:00.000Z',
      destroyedAt: '2026-04-02T00:02:00.000Z',
    });

    await insertPersonalSubscription({
      id: standardSubscriptionId,
      userId: user.id,
      instanceId: standardInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
      paymentSource: 'credits',
      stripeSubscriptionId: 'sub_destroy_collapse_scheduled',
      stripeScheduleId: 'sub_sched_destroy_collapse_scheduled',
    });
    await insertPersonalSubscription({
      id: trialSubscriptionA,
      userId: user.id,
      instanceId: trialInstanceA,
      createdAt: '2026-04-01T00:01:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: trialSubscriptionB,
      userId: user.id,
      instanceId: trialInstanceB,
      createdAt: '2026-04-01T00:02:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: standardInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: standardSubscriptionId, userId: user.id });

    const currentRows = await listCurrentPersonalSubscriptionRows({ userId: user.id });
    expect(currentRows[0]?.subscription.stripe_schedule_id).toBe(
      'sub_sched_destroy_collapse_scheduled'
    );

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [standardSubscriptionId]: null,
      [trialSubscriptionA]: trialSubscriptionB,
      [trialSubscriptionB]: standardSubscriptionId,
    });

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: trialSubscriptionA,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: trialSubscriptionB,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: trialSubscriptionB,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: standardSubscriptionId,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
    ]);

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: standardInstanceId,
      rowCountTotal: 3,
      rowCountAlive: 0,
      headSubscriptionId: standardSubscriptionId,
      headPlan: 'standard',
      headStatus: 'active',
      headStripeSubscriptionId: 'sub_destroy_collapse_scheduled',
      updateCount: 2,
    });
  });

  it('splices existing chain around orphan and is idempotent on rerun', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-splice@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const instanceC = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const subscriptionC = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-03-01T00:00:00.000Z',
      destroyedAt: '2026-03-02T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-03-05T00:00:00.000Z',
      destroyedAt: '2026-03-06T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceC,
      userId: user.id,
      createdAt: '2026-03-10T00:00:00.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionC,
      userId: user.id,
      instanceId: instanceC,
      createdAt: '2026-03-10T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
    });
    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-03-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
      transferredToSubscriptionId: subscriptionC,
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-03-05T00:00:00.000Z',
      plan: 'standard',
      status: 'canceled',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceC,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const afterFirstRun = await listUserSubscriptions(user.id);
    expectTransferredToTargets(afterFirstRun, {
      [subscriptionA]: subscriptionB,
      [subscriptionB]: subscriptionC,
      [subscriptionC]: null,
    });

    const result = await db.transaction(async tx => {
      return await collapseOrphanPersonalSubscriptionsOnDestroy({
        actor: TEST_ACTOR,
        destroyedInstanceId: instanceC,
        executor: tx,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    expect(result.updatedSubscriptionIds).toHaveLength(0);

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: subscriptionA,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: subscriptionC,
        afterTransferredTo: subscriptionB,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: subscriptionB,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionC,
        beforePlan: 'standard',
        beforeStatus: 'canceled',
      },
    ]);
  });

  it('logs and continues when collapse change log write fails outside transaction', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-best-effort@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const instanceC = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const subscriptionC = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-03-01T00:00:00.000Z',
      destroyedAt: '2026-03-10T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-03-15T00:00:00.000Z',
      destroyedAt: '2026-03-20T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceC,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-03-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-03-15T00:00:00.000Z',
      plan: 'standard',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionC,
      userId: user.id,
      instanceId: instanceC,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
    });

    const changeLogFailure = new Error('change-log insert failed');
    const onChangeLogFailure =
      jest.fn<
        (context: {
          error: unknown;
          reason: string;
          subscriptionId: string;
          userId: string;
        }) => void
      >();
    const executor = Object.assign(Object.create(db), {
      insert: ((table: typeof kiloclaw_subscription_change_log) => {
        if (table === kiloclaw_subscription_change_log) {
          return {
            values: async () => {
              throw changeLogFailure;
            },
          };
        }
        return db.insert(table);
      }) as typeof db.insert,
    });

    const destroyed = await markInstanceDestroyedWithPersonalSubscriptionCollapse({
      actor: TEST_ACTOR,
      changeLogFailurePolicy: 'log',
      executor,
      instanceId: instanceC,
      onChangeLogFailure,
      reason: DESTROY_REASON,
      userId: user.id,
    });

    expect(destroyed?.id).toBe(instanceC);
    expect(onChangeLogFailure).toHaveBeenCalledTimes(2);
    expect(onChangeLogFailure).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        error: changeLogFailure,
        reason: DESTROY_REASON,
        subscriptionId: subscriptionA,
        userId: user.id,
      })
    );
    expect(onChangeLogFailure).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        error: changeLogFailure,
        reason: DESTROY_REASON,
        subscriptionId: subscriptionB,
        userId: user.id,
      })
    );

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: subscriptionB,
      [subscriptionB]: subscriptionC,
      [subscriptionC]: null,
    });

    await expectNoChangeLogsForSubscriptions([subscriptionA, subscriptionB, subscriptionC]);
  });

  it('trialing row stays trialing when user destroys their only instance', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-preserve-single-trial@example.com',
    });
    const instanceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();
    const trialEndsAt = '2999-04-08T00:00:00.000Z';

    await insertPersonalInstance({
      id: instanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionId,
      userId: user.id,
      instanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'trialing',
      paymentSource: null,
      trialStartedAt: '2026-04-01T00:00:00.000Z',
      trialEndsAt,
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const [subscription] = await db
      .select()
      .from(kiloclaw_subscriptions)
      .where(eq(kiloclaw_subscriptions.id, subscriptionId));
    const [instance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instanceId));

    expect(subscription).toEqual(
      expect.objectContaining({
        status: 'trialing',
        plan: 'trial',
        trial_ends_at: expect.stringContaining('2999-04-08'),
        transferred_to_subscription_id: null,
      })
    );
    expect(instance?.destroyed_at).not.toBeNull();
    await expectCurrentHead({ subscriptionId, userId: user.id });
    await expectNoChangeLogsForSubscriptions([subscriptionId]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('credit-funded standard active row stays active when user destroys their only instance', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-preserve-single-standard@example.com',
    });
    const instanceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionId,
      userId: user.id,
      instanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
      paymentSource: 'credits',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const [subscription] = await db
      .select()
      .from(kiloclaw_subscriptions)
      .where(eq(kiloclaw_subscriptions.id, subscriptionId));

    expect(subscription).toEqual(
      expect.objectContaining({
        status: 'active',
        plan: 'standard',
        payment_source: 'credits',
        transferred_to_subscription_id: null,
      })
    );
    await expectCurrentHead({ subscriptionId, userId: user.id });
    await expectNoChangeLogsForSubscriptions([subscriptionId]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('credit-funded commit active row stays active when user destroys their only instance', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-preserve-single-commit@example.com',
    });
    const instanceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionId,
      userId: user.id,
      instanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'commit',
      status: 'active',
      paymentSource: 'credits',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const [subscription] = await db
      .select()
      .from(kiloclaw_subscriptions)
      .where(eq(kiloclaw_subscriptions.id, subscriptionId));

    expect(subscription).toEqual(
      expect.objectContaining({
        status: 'active',
        plan: 'commit',
        payment_source: 'credits',
        transferred_to_subscription_id: null,
      })
    );
    await expectCurrentHead({ subscriptionId, userId: user.id });
    await expectNoChangeLogsForSubscriptions([subscriptionId]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('Stripe-funded standard active row stays active when user destroys their only instance', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-preserve-single-stripe@example.com',
    });
    const instanceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionId,
      userId: user.id,
      instanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
      paymentSource: 'stripe',
      stripeSubscriptionId: 'sub_destroy_path_stripe',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const [subscription] = await db
      .select()
      .from(kiloclaw_subscriptions)
      .where(eq(kiloclaw_subscriptions.id, subscriptionId));

    expect(subscription).toEqual(
      expect.objectContaining({
        status: 'active',
        plan: 'standard',
        payment_source: 'stripe',
        stripe_subscription_id: 'sub_destroy_path_stripe',
        transferred_to_subscription_id: null,
      })
    );
    await expectCurrentHead({ subscriptionId, userId: user.id });
    await expectNoChangeLogsForSubscriptions([subscriptionId]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('user can provision a new instance immediately after destroying the old one, and the resulting instance is linked to the original subscription period (trial_ends_at / current_period_end unchanged)', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-reprovision-preserves-period@example.com',
    });
    const oldInstanceId = crypto.randomUUID();
    const newInstanceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: oldInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionId,
      userId: user.id,
      instanceId: oldInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'trialing',
      paymentSource: null,
      trialStartedAt: '2026-04-01T00:00:00.000Z',
      trialEndsAt: '2999-04-08T00:00:00.000Z',
    });
    await db
      .update(kilocode_users)
      .set({ total_microdollars_acquired: 50_000_000 })
      .where(eq(kilocode_users.id, user.id));
    process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID ||=
      'price_legacy_standard_intro';
    process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID ||= 'price_legacy_standard';
    process.env.STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID ||= 'price_legacy_commit';
    process.env.STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID ||= 'price_current_standard';
    process.env.STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID ||= 'price_current_commit';

    await enrollWithCreditsImpl({
      userId: user.id,
      instanceId: oldInstanceId,
      plan: 'standard',
      hadPaidSubscription: false,
      actor: TEST_ACTOR,
    });

    const [paidBefore] = await db
      .select()
      .from(kiloclaw_subscriptions)
      .where(eq(kiloclaw_subscriptions.id, subscriptionId));
    if (
      !paidBefore?.current_period_start ||
      !paidBefore.current_period_end ||
      !paidBefore.credit_renewal_at
    ) {
      throw new Error('Expected credit enrollment to set a paid billing period');
    }

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: oldInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });
    await insertPersonalInstance({
      id: newInstanceId,
      userId: user.id,
      createdAt: '2026-04-02T00:00:00.000Z',
    });

    const successor = await bootstrapProvisionSubscriptionWithDb({
      db,
      input: { userId: user.id, instanceId: newInstanceId, orgId: null },
      actor: TEST_ACTOR,
    });

    expect(successor).toEqual(
      expect.objectContaining({
        instance_id: newInstanceId,
        status: 'active',
        plan: 'standard',
        payment_source: 'credits',
        trial_ends_at: paidBefore.trial_ends_at,
        current_period_start: paidBefore.current_period_start,
        current_period_end: paidBefore.current_period_end,
        credit_renewal_at: paidBefore.credit_renewal_at,
      })
    );

    const subscriptions = await listUserSubscriptions(user.id);
    const predecessor = subscriptions.find(subscription => subscription.id === subscriptionId);
    const successorAfter = subscriptions.find(subscription => subscription.id === successor.id);
    const [newInstance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, newInstanceId));

    expect(newInstance?.destroyed_at).toBeNull();
    expect(predecessor).toEqual(
      expect.objectContaining({
        instance_id: oldInstanceId,
        status: 'canceled',
        transferred_to_subscription_id: successor.id,
      })
    );
    expect(successorAfter).toEqual(
      expect.objectContaining({
        instance_id: newInstanceId,
        status: 'active',
        transferred_to_subscription_id: null,
      })
    );
    await expectCurrentHead({ subscriptionId: successor.id, userId: user.id });
  });

  it('rejects replacement provisioning for an expired trial on a destroyed instance', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-expired-trial-blocks-provision@example.com',
    });
    const oldInstanceId = crypto.randomUUID();
    const newInstanceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: oldInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
      destroyedAt: '2026-04-10T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: newInstanceId,
      userId: user.id,
      createdAt: '2026-04-11T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionId,
      userId: user.id,
      instanceId: oldInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'trialing',
      paymentSource: null,
      trialStartedAt: '2026-04-01T00:00:00.000Z',
      trialEndsAt: '2026-04-08T00:00:00.000Z',
    });

    await expect(
      bootstrapProvisionSubscriptionWithDb({
        db,
        input: { userId: user.id, instanceId: newInstanceId, orgId: null },
        actor: TEST_ACTOR,
      })
    ).rejects.toThrow('A current KiloClaw subscription is required to provision an instance.');
  });

  it('rejects replacement provisioning for a suspended past-due row', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-past-due-suspended-blocks-provision@example.com',
    });
    const oldInstanceId = crypto.randomUUID();
    const newInstanceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: oldInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
      destroyedAt: '2026-04-10T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: newInstanceId,
      userId: user.id,
      createdAt: '2026-04-11T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionId,
      userId: user.id,
      instanceId: oldInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'past_due',
      paymentSource: 'credits',
      suspendedAt: '2026-04-08T00:00:00.000Z',
    });

    await expect(
      bootstrapProvisionSubscriptionWithDb({
        db,
        input: { userId: user.id, instanceId: newInstanceId, orgId: null },
        actor: TEST_ACTOR,
      })
    ).rejects.toThrow('A current KiloClaw subscription is required to provision an instance.');
  });

  it('refuses collapse when multiple alive current funded personal rows exist', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-refuse-multi-alive@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-03-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-03-02T00:00:00.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-03-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-03-02T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
    });

    await expect(
      db.transaction(async tx => {
        await markInstanceDestroyedWithPersonalSubscriptionCollapse({
          actor: TEST_ACTOR,
          executor: tx,
          instanceId: instanceB,
          reason: DESTROY_REASON,
          userId: user.id,
        });
      })
    ).rejects.toThrow(PersonalSubscriptionDestroyConflictError);

    const instances = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.user_id, user.id))
      .orderBy(kiloclaw_instances.created_at);

    expect(instances.every(instance => instance.destroyed_at === null)).toBe(true);

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: null,
      [subscriptionB]: null,
    });

    await expectNoChangeLogsForSubscriptions([subscriptionA, subscriptionB]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('collapses duplicate canceled suspended trial rows for a legacy non-UUID user instead of refusing', async () => {
    const user = await insertTestUser({
      id: 'legacy-google-subject-collapse',
      google_user_email: 'destroy-collapse-duplicate-trials@example.com',
    });

    const instanceIdA = crypto.randomUUID();
    const instanceIdB = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceIdA,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceIdB,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceIdA,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:00.000Z',
      trialEndsAt: '2026-04-08T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceIdB,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:02.000Z',
      trialEndsAt: '2026-04-08T00:00:02.000Z',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceIdA,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const instancesAfterFirstDestroy = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.user_id, user.id));
    expect(
      instancesAfterFirstDestroy.find(instance => instance.id === instanceIdA)?.destroyed_at
    ).not.toBeNull();
    expect(
      instancesAfterFirstDestroy.find(instance => instance.id === instanceIdB)?.destroyed_at
    ).toBeNull();

    const subscriptionsAfterFirstDestroy = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptionsAfterFirstDestroy, {
      [subscriptionA]: null,
      [subscriptionB]: null,
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceIdB,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: subscriptionB, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: subscriptionB,
      [subscriptionB]: null,
    });

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: subscriptionA,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionB,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
    ]);

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: instanceIdB,
      rowCountTotal: 2,
      rowCountAlive: 0,
      headSubscriptionId: subscriptionB,
      headPlan: 'trial',
      headStatus: 'canceled',
      headStripeSubscriptionId: null,
      updateCount: 1,
    });
  });

  it('destroys duplicate canceled suspended trial instances in sequence and collapses them', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-sequential-duplicates@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:02.000Z',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceB,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const subscriptionsAfterFirstDestroy = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptionsAfterFirstDestroy, {
      [subscriptionA]: null,
      [subscriptionB]: null,
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceA,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const instances = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.user_id, user.id));
    expect(instances.every(instance => instance.destroyed_at !== null)).toBe(true);

    await expectCurrentHead({ subscriptionId: subscriptionB, userId: user.id });
    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: subscriptionB,
      [subscriptionB]: null,
    });
  });

  it('still refuses collapse when multiple alive granting trial rows exist', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-refuse-multi-trialing@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'trialing',
      trialEndsAt: '2099-01-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'trialing',
      trialEndsAt: '2099-01-01T00:00:02.000Z',
    });

    await expect(
      db.transaction(async tx => {
        await markInstanceDestroyedWithPersonalSubscriptionCollapse({
          actor: TEST_ACTOR,
          executor: tx,
          instanceId: instanceB,
          reason: DESTROY_REASON,
          userId: user.id,
        });
      })
    ).rejects.toThrow(PersonalSubscriptionDestroyConflictError);

    const instances = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.user_id, user.id));
    expect(instances.every(instance => instance.destroyed_at === null)).toBe(true);

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: null,
      [subscriptionB]: null,
    });
    await expectNoChangeLogsForSubscriptions([subscriptionA, subscriptionB]);
  });

  it('still refuses collapse when multiple alive rows carry Stripe billing authority', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-refuse-multi-stripe-authority@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const instanceC = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const subscriptionC = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
    });
    await insertPersonalInstance({
      id: instanceC,
      userId: user.id,
      createdAt: '2026-04-01T00:00:04.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:00.000Z',
      stripeSubscriptionId: 'sub_destroy_collapse_authority_a',
      paymentSource: 'stripe',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:02.000Z',
      stripeSubscriptionId: 'sub_destroy_collapse_authority_b',
      paymentSource: 'stripe',
    });
    await insertPersonalSubscription({
      id: subscriptionC,
      userId: user.id,
      instanceId: instanceC,
      createdAt: '2026-04-01T00:00:04.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:04.000Z',
    });

    await expect(
      db.transaction(async tx => {
        await markInstanceDestroyedWithPersonalSubscriptionCollapse({
          actor: TEST_ACTOR,
          executor: tx,
          instanceId: instanceB,
          reason: DESTROY_REASON,
          userId: user.id,
        });
      })
    ).rejects.toMatchObject({
      name: 'PersonalSubscriptionDestroyConflictError',
      aliveCount: 2,
    });

    const instances = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.user_id, user.id));
    expect(instances.every(instance => instance.destroyed_at === null)).toBe(true);
    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: null,
      [subscriptionB]: null,
      [subscriptionC]: null,
    });
    await expectNoChangeLogsForSubscriptions([subscriptionA, subscriptionB, subscriptionC]);
  });

  it('keeps an active trial row at the head over a newer canceled row', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-active-trial-head@example.com',
    });

    const grantedInstanceId = crypto.randomUUID();
    const destroyedInstanceId = crypto.randomUUID();
    const grantedSubscriptionId = crypto.randomUUID();
    const canceledSubscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: grantedInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
      destroyedAt: '2026-04-02T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: destroyedInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
    });

    await insertPersonalSubscription({
      id: grantedSubscriptionId,
      userId: user.id,
      instanceId: grantedInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'active',
    });
    await insertPersonalSubscription({
      id: canceledSubscriptionId,
      userId: user.id,
      instanceId: destroyedInstanceId,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'canceled',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: destroyedInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: grantedSubscriptionId, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [grantedSubscriptionId]: null,
      [canceledSubscriptionId]: grantedSubscriptionId,
    });
    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: canceledSubscriptionId,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: grantedSubscriptionId,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
    ]);
  });

  it('keeps an older suspended credit-funded past_due row at the head over a newer canceled row', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-past-due-head@example.com',
    });

    const instanceId = crypto.randomUUID();
    const canceledInstanceId = crypto.randomUUID();
    const pastDueSubscriptionId = crypto.randomUUID();
    const canceledSubscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: canceledInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
      destroyedAt: '2026-04-01T00:06:00.000Z',
    });

    await insertPersonalSubscription({
      id: pastDueSubscriptionId,
      userId: user.id,
      instanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'past_due',
      paymentSource: 'credits',
      suspendedAt: '2026-04-01T00:05:00.000Z',
    });
    await insertPersonalSubscription({
      id: canceledSubscriptionId,
      userId: user.id,
      instanceId: canceledInstanceId,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:02.000Z',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: pastDueSubscriptionId, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [pastDueSubscriptionId]: null,
      [canceledSubscriptionId]: pastDueSubscriptionId,
    });
    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: canceledSubscriptionId,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: pastDueSubscriptionId,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
    ]);
    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: instanceId,
      rowCountTotal: 2,
      rowCountAlive: 0,
      headSubscriptionId: pastDueSubscriptionId,
      headPlan: 'standard',
      headStatus: 'past_due',
      headStripeSubscriptionId: null,
      updateCount: 1,
    });
  });

  it('collapses an expired non-granting trialing row on a destroyed instance without refusing demotion', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-expired-trial-collapse@example.com',
    });

    const expiredInstanceId = crypto.randomUUID();
    const canceledInstanceId = crypto.randomUUID();
    const expiredSubscriptionId = crypto.randomUUID();
    const canceledSubscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: expiredInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
      destroyedAt: '2026-04-02T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: canceledInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
    });

    await insertPersonalSubscription({
      id: expiredSubscriptionId,
      userId: user.id,
      instanceId: expiredInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'trialing',
      trialEndsAt: '2020-01-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: canceledSubscriptionId,
      userId: user.id,
      instanceId: canceledInstanceId,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:02.000Z',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: canceledInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: canceledSubscriptionId, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [expiredSubscriptionId]: canceledSubscriptionId,
      [canceledSubscriptionId]: null,
    });
    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: expiredSubscriptionId,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: canceledSubscriptionId,
        beforePlan: 'trial',
        beforeStatus: 'trialing',
      },
    ]);
    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: canceledInstanceId,
      rowCountTotal: 2,
      rowCountAlive: 0,
      headSubscriptionId: canceledSubscriptionId,
      headPlan: 'trial',
      headStatus: 'canceled',
      headStripeSubscriptionId: null,
      updateCount: 1,
    });
  });

  it('refuses to destroy a protected row instance while another alive personal row exists', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-refuse-protected-while-other-alive@example.com',
    });

    const protectedInstanceId = crypto.randomUUID();
    const unprotectedInstanceId = crypto.randomUUID();
    const protectedSubscriptionId = crypto.randomUUID();
    const unprotectedSubscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: protectedInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: unprotectedInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
    });

    await insertPersonalSubscription({
      id: protectedSubscriptionId,
      userId: user.id,
      instanceId: protectedInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
      paymentSource: 'credits',
    });
    await insertPersonalSubscription({
      id: unprotectedSubscriptionId,
      userId: user.id,
      instanceId: unprotectedInstanceId,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:02.000Z',
    });

    await expect(
      db.transaction(async tx => {
        await markInstanceDestroyedWithPersonalSubscriptionCollapse({
          actor: TEST_ACTOR,
          executor: tx,
          instanceId: protectedInstanceId,
          reason: DESTROY_REASON,
          userId: user.id,
        });
      })
    ).rejects.toThrow(PersonalSubscriptionDestroyConflictError);

    const instances = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.user_id, user.id));
    expect(instances.every(instance => instance.destroyed_at === null)).toBe(true);
    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [protectedSubscriptionId]: null,
      [unprotectedSubscriptionId]: null,
    });
    await expectNoChangeLogsForSubscriptions([protectedSubscriptionId, unprotectedSubscriptionId]);
  });

  it('destroys an unprotected row instance while a protected row stays alive and resolves the protected head', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-unprotected-while-protected-alive@example.com',
    });

    const protectedInstanceId = crypto.randomUUID();
    const unprotectedInstanceId = crypto.randomUUID();
    const protectedSubscriptionId = crypto.randomUUID();
    const unprotectedSubscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: protectedInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: unprotectedInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:02.000Z',
    });

    await insertPersonalSubscription({
      id: protectedSubscriptionId,
      userId: user.id,
      instanceId: protectedInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
      paymentSource: 'credits',
    });
    await insertPersonalSubscription({
      id: unprotectedSubscriptionId,
      userId: user.id,
      instanceId: unprotectedInstanceId,
      createdAt: '2026-04-01T00:00:02.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:02.000Z',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: unprotectedInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const instances = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.user_id, user.id));
    const destroyedProtected = instances.find(instance => instance.id === protectedInstanceId);
    const destroyedUnprotected = instances.find(instance => instance.id === unprotectedInstanceId);
    expect(destroyedProtected?.destroyed_at).toBeNull();
    expect(destroyedUnprotected?.destroyed_at).not.toBeNull();

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [protectedSubscriptionId]: null,
      [unprotectedSubscriptionId]: null,
    });
    await expectNoChangeLogsForSubscriptions([protectedSubscriptionId, unprotectedSubscriptionId]);

    const resolved = await resolveCurrentPersonalSubscriptionRow({ userId: user.id });
    expect(resolved?.subscription.id).toBe(protectedSubscriptionId);
    expect(resolved?.subscription.status).toBe('active');
  });

  it('keeps empty and single-row destroy cases unchanged', async () => {
    const emptyUser = await insertTestUser({
      google_user_email: 'destroy-collapse-empty-rows@example.com',
    });
    const singleUser = await insertTestUser({
      google_user_email: 'destroy-collapse-single-row@example.com',
    });

    const emptyInstanceId = crypto.randomUUID();
    await insertPersonalInstance({
      id: emptyInstanceId,
      userId: emptyUser.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: emptyInstanceId,
        reason: DESTROY_REASON,
        userId: emptyUser.id,
      });
    });

    const [destroyedEmptyInstance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, emptyInstanceId));
    expect(destroyedEmptyInstance?.destroyed_at).not.toBeNull();

    const singleInstanceId = crypto.randomUUID();
    const singleSubscriptionId = crypto.randomUUID();
    await insertPersonalInstance({
      id: singleInstanceId,
      userId: singleUser.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: singleSubscriptionId,
      userId: singleUser.id,
      instanceId: singleInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
      suspendedAt: '2026-04-01T00:05:00.000Z',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: singleInstanceId,
        reason: DESTROY_REASON,
        userId: singleUser.id,
      });
    });

    const [destroyedSingleInstance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, singleInstanceId));
    expect(destroyedSingleInstance?.destroyed_at).not.toBeNull();

    const singleSubscriptions = await listUserSubscriptions(singleUser.id);
    expect(singleSubscriptions).toHaveLength(1);
    expect(singleSubscriptions[0]?.transferred_to_subscription_id).toBeNull();
    await expectNoChangeLogsForSubscriptions([singleSubscriptionId]);
  });

  it('keeps the newest canceled trial at the head when all rows are destroyed trials', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-all-trials@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const instanceC = crypto.randomUUID();
    const instanceD = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const subscriptionC = crypto.randomUUID();
    const subscriptionD = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
      destroyedAt: '2026-04-02T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-04-01T00:01:00.000Z',
      destroyedAt: '2026-04-02T00:01:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceC,
      userId: user.id,
      createdAt: '2026-04-01T00:02:00.000Z',
      destroyedAt: '2026-04-02T00:02:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceD,
      userId: user.id,
      createdAt: '2026-04-01T00:03:00.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-04-01T00:01:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionC,
      userId: user.id,
      instanceId: instanceC,
      createdAt: '2026-04-01T00:02:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionD,
      userId: user.id,
      instanceId: instanceD,
      createdAt: '2026-04-01T00:03:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceD,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: subscriptionD, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: subscriptionB,
      [subscriptionB]: subscriptionC,
      [subscriptionC]: subscriptionD,
      [subscriptionD]: null,
    });

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: subscriptionA,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionB,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: subscriptionB,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionC,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: subscriptionC,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionD,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
    ]);

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: instanceD,
      rowCountTotal: 4,
      rowCountAlive: 0,
      headSubscriptionId: subscriptionD,
      headPlan: 'trial',
      headStatus: 'canceled',
      headStripeSubscriptionId: null,
      updateCount: 3,
    });
  });

  it('includes detached personal predecessors in collapse planning', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-detached-predecessor@example.com',
    });

    const instanceB = crypto.randomUUID();
    const instanceC = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const subscriptionC = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-04-02T00:00:00.000Z',
      destroyedAt: '2026-04-03T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceC,
      userId: user.id,
      createdAt: '2026-04-04T00:00:00.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-04-02T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: null,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
      transferredToSubscriptionId: subscriptionB,
    });
    await insertPersonalSubscription({
      id: subscriptionC,
      userId: user.id,
      instanceId: instanceC,
      createdAt: '2026-04-04T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceC,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: subscriptionC, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: subscriptionB,
      [subscriptionB]: subscriptionC,
      [subscriptionC]: null,
    });

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: subscriptionB,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionC,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
    ]);

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: instanceC,
      rowCountTotal: 3,
      rowCountAlive: 0,
      headSubscriptionId: subscriptionC,
      headPlan: 'trial',
      headStatus: 'canceled',
      headStripeSubscriptionId: null,
      updateCount: 1,
    });
  });

  it('does not select detached access-granting rows as the collapse head', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-detached-not-head@example.com',
    });

    const instanceB = crypto.randomUUID();
    const instanceC = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const subscriptionC = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
      destroyedAt: '2026-04-02T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceC,
      userId: user.id,
      createdAt: '2026-04-02T00:00:00.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionC,
      userId: user.id,
      instanceId: instanceC,
      createdAt: '2026-04-02T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: null,
      createdAt: '2026-04-03T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceC,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: subscriptionC, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionB]: subscriptionA,
      [subscriptionC]: null,
      [subscriptionA]: subscriptionC,
    });

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: subscriptionB,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionA,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: subscriptionA,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: subscriptionC,
        beforePlan: 'standard',
        beforeStatus: 'active',
      },
    ]);

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: instanceC,
      rowCountTotal: 3,
      rowCountAlive: 0,
      headSubscriptionId: subscriptionC,
      headPlan: 'trial',
      headStatus: 'canceled',
      headStripeSubscriptionId: null,
      updateCount: 2,
    });
  });

  it('throws a typed UQ conflict for invisible target occupants outside the personal planner', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-uq-conflict@example.com',
    });
    const otherUser = await insertTestUser({
      google_user_email: 'destroy-collapse-uq-conflict-other@example.com',
    });

    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const otherUserInstance = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const conflictingSubscription = crypto.randomUUID();

    await insertPersonalInstance({
      id: instanceA,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
      destroyedAt: '2026-04-02T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: instanceB,
      userId: user.id,
      createdAt: '2026-04-03T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: otherUserInstance,
      userId: otherUser.id,
      createdAt: '2026-04-04T00:00:00.000Z',
    });

    await insertPersonalSubscription({
      id: subscriptionA,
      userId: user.id,
      instanceId: instanceA,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: subscriptionB,
      userId: user.id,
      instanceId: instanceB,
      createdAt: '2026-04-03T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: conflictingSubscription,
      userId: user.id,
      instanceId: otherUserInstance,
      createdAt: '2026-04-04T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
      transferredToSubscriptionId: subscriptionB,
    });

    const destroyPromise = db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: instanceB,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expect(destroyPromise).rejects.toBeInstanceOf(
      PersonalSubscriptionCollapseUQConflictError
    );
    await expect(destroyPromise).rejects.toMatchObject({
      userId: user.id,
      selfSubscriptionId: subscriptionA,
      targetSubscriptionId: subscriptionB,
      conflictingOccupantId: conflictingSubscription,
    });

    const [destroyedInstance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instanceB));
    expect(destroyedInstance?.destroyed_at).toBeNull();

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [subscriptionA]: null,
      [subscriptionB]: null,
      [conflictingSubscription]: subscriptionB,
    });

    await expectNoChangeLogsForSubscriptions([
      subscriptionA,
      subscriptionB,
      conflictingSubscription,
    ]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('clears a detached occupant before chaining to the paid head', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-detached-reporter-shape@example.com',
    });

    const trialInstance1 = crypto.randomUUID();
    const paidInstance = crypto.randomUUID();
    const trialInstance2 = crypto.randomUUID();
    const trialSubscription1 = crypto.randomUUID();
    const detachedSubscription = crypto.randomUUID();
    const paidSubscription = crypto.randomUUID();
    const trialSubscription2 = crypto.randomUUID();

    await insertPersonalInstance({
      id: trialInstance1,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
      destroyedAt: '2026-04-02T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: paidInstance,
      userId: user.id,
      createdAt: '2026-04-03T00:00:00.000Z',
      destroyedAt: '2026-04-04T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: trialInstance2,
      userId: user.id,
      createdAt: '2026-04-05T00:00:00.000Z',
    });

    await insertPersonalSubscription({
      id: trialSubscription1,
      userId: user.id,
      instanceId: trialInstance1,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: paidSubscription,
      userId: user.id,
      instanceId: paidInstance,
      createdAt: '2026-04-03T00:00:00.000Z',
      plan: 'standard',
      status: 'active',
      stripeSubscriptionId: 'sub_destroy_collapse_reporter_shape',
    });
    await insertPersonalSubscription({
      id: detachedSubscription,
      userId: user.id,
      instanceId: null,
      createdAt: '2026-04-02T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
      transferredToSubscriptionId: paidSubscription,
    });
    await insertPersonalSubscription({
      id: trialSubscription2,
      userId: user.id,
      instanceId: trialInstance2,
      createdAt: '2026-04-05T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        executor: tx,
        instanceId: trialInstance2,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expectCurrentHead({ subscriptionId: paidSubscription, userId: user.id });

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [trialSubscription1]: detachedSubscription,
      [detachedSubscription]: trialSubscription2,
      [paidSubscription]: null,
      [trialSubscription2]: paidSubscription,
    });

    const paidRow = subscriptions.find(subscription => subscription.id === paidSubscription);
    expect(paidRow).toEqual(
      expect.objectContaining({
        plan: 'standard',
        status: 'active',
        transferred_to_subscription_id: null,
      })
    );

    await expectChangeLogsForSubscriptions([
      {
        subscriptionId: trialSubscription1,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: detachedSubscription,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: detachedSubscription,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: paidSubscription,
        afterTransferredTo: trialSubscription2,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
      {
        subscriptionId: trialSubscription2,
        action: 'reassigned',
        reason: DESTROY_REASON,
        beforeTransferredTo: null,
        afterTransferredTo: paidSubscription,
        beforePlan: 'trial',
        beforeStatus: 'canceled',
      },
    ]);

    expectCollapseStructuredLog({
      userId: user.id,
      destroyedInstanceId: trialInstance2,
      rowCountTotal: 4,
      rowCountAlive: 0,
      headSubscriptionId: paidSubscription,
      headPlan: 'standard',
      headStatus: 'active',
      headStripeSubscriptionId: 'sub_destroy_collapse_reporter_shape',
      updateCount: 3,
    });
  });

  it('refuses to demote a funded row when a bad transfer plan is injected', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-refuse-funded-demotion@example.com',
    });

    const fundedInstanceId = crypto.randomUUID();
    const trialInstanceId = crypto.randomUUID();
    const fundedSubscriptionId = crypto.randomUUID();
    const trialSubscriptionId = crypto.randomUUID();

    await insertPersonalInstance({
      id: fundedInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: trialInstanceId,
      userId: user.id,
      createdAt: '2026-04-01T00:01:00.000Z',
      destroyedAt: '2026-04-02T00:01:00.000Z',
    });

    await insertPersonalSubscription({
      id: fundedSubscriptionId,
      userId: user.id,
      instanceId: fundedInstanceId,
      createdAt: '2026-04-01T00:00:00.000Z',
      plan: 'commit',
      status: 'active',
    });
    await insertPersonalSubscription({
      id: trialSubscriptionId,
      userId: user.id,
      instanceId: trialInstanceId,
      createdAt: '2026-04-01T00:01:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });

    const destroyPromise = db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        buildTransferUpdatesOverride: ({ rows }) => {
          const fundedRow = rows.find(row => row.subscription.id === fundedSubscriptionId);
          const trialRow = rows.find(row => row.subscription.id === trialSubscriptionId);

          expect(fundedRow).toBeDefined();
          expect(trialRow).toBeDefined();
          if (!fundedRow || !trialRow) {
            return [];
          }

          return [
            {
              before: fundedRow.subscription,
              transferredToSubscriptionId: trialRow.subscription.id,
            },
          ];
        },
        executor: tx,
        instanceId: fundedInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    await expect(destroyPromise).rejects.toBeInstanceOf(FundedRowDemotionRefusedError);
    await expect(destroyPromise).rejects.toMatchObject({
      userId: user.id,
      destroyedInstanceId: fundedInstanceId,
      demotionCandidateSubscriptionId: fundedSubscriptionId,
    });

    const [instance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, fundedInstanceId));
    expect(instance?.destroyed_at).toBeNull();

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [fundedSubscriptionId]: null,
      [trialSubscriptionId]: null,
    });

    await expectNoChangeLogsForSubscriptions([fundedSubscriptionId, trialSubscriptionId]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('re-chains an already-transferred protected predecessor without refusing demotion', async () => {
    const user = await insertTestUser({
      google_user_email: 'destroy-collapse-rechain-transferred-protected@example.com',
    });
    const olderProtectedInstanceId = crypto.randomUUID();
    const middleCanceledInstanceId = crypto.randomUUID();
    const newestCanceledInstanceId = crypto.randomUUID();
    const olderProtectedSubId = crypto.randomUUID();
    const middleCanceledSubId = crypto.randomUUID();
    const newestCanceledSubId = crypto.randomUUID();

    await insertPersonalInstance({
      id: olderProtectedInstanceId,
      userId: user.id,
      createdAt: '2026-05-01T00:00:00.000Z',
      destroyedAt: '2026-06-01T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: middleCanceledInstanceId,
      userId: user.id,
      createdAt: '2026-05-10T00:00:00.000Z',
      destroyedAt: '2026-06-02T00:00:00.000Z',
    });
    await insertPersonalInstance({
      id: newestCanceledInstanceId,
      userId: user.id,
      createdAt: '2026-05-20T00:00:00.000Z',
      destroyedAt: null,
    });

    await insertPersonalSubscription({
      id: olderProtectedSubId,
      userId: user.id,
      instanceId: olderProtectedInstanceId,
      createdAt: '2026-05-01T00:00:00.000Z',
      plan: 'standard',
      status: 'past_due',
      suspendedAt: '2026-05-15T00:00:00.000Z',
    });
    await insertPersonalSubscription({
      id: middleCanceledSubId,
      userId: user.id,
      instanceId: middleCanceledInstanceId,
      createdAt: '2026-05-10T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });
    await insertPersonalSubscription({
      id: newestCanceledSubId,
      userId: user.id,
      instanceId: newestCanceledInstanceId,
      createdAt: '2026-05-20T00:00:00.000Z',
      plan: 'trial',
      status: 'canceled',
    });

    // Older protected row was already transferred directly to newestCanceledSubId (skipping middleCanceledSubId).
    await db
      .update(kiloclaw_subscriptions)
      .set({ transferred_to_subscription_id: newestCanceledSubId })
      .where(eq(kiloclaw_subscriptions.id, olderProtectedSubId));

    await db.transaction(async tx => {
      await markInstanceDestroyedWithPersonalSubscriptionCollapse({
        actor: TEST_ACTOR,
        destroyedAt: '2026-06-03T00:00:00.000Z',
        executor: tx,
        instanceId: newestCanceledInstanceId,
        reason: DESTROY_REASON,
        userId: user.id,
      });
    });

    const [destroyed] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, newestCanceledInstanceId));
    expect(destroyed?.destroyed_at).not.toBeNull();

    const subscriptions = await listUserSubscriptions(user.id);
    expectTransferredToTargets(subscriptions, {
      [olderProtectedSubId]: middleCanceledSubId,
      [middleCanceledSubId]: newestCanceledSubId,
      [newestCanceledSubId]: null,
    });
  });
});
