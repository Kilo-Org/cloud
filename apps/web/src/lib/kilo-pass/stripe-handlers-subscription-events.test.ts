import { afterEach, beforeEach, describe, expect, test, jest } from '@jest/globals';

import { db, pool, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  kilo_pass_audit_log,
  kilo_pass_pause_events,
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
} from '@kilocode/db/schema';
import {
  KiloPassAuditLogResult,
  KiloPassScheduledChangeStatus,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassAuditLogAction } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq, sql } from 'drizzle-orm';
import crypto from 'crypto';
import type Stripe from 'stripe';
import {
  ensureKiloPassStripePriceIdEnv,
  kiloPassMetadata,
  makeStripeSubscription,
} from '@/lib/kilo-pass/stripe-test-helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockStripeSubscriptionsRetrieve = jest.fn<any>();
jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    subscriptions: {
      retrieve: (...args: unknown[]) => mockStripeSubscriptionsRetrieve(...args),
    },
  };
  return { getStripeClient: async () => client };
});

function toIso(value: string | null | undefined): string | null {
  if (!value) return null;
  return new Date(value).toISOString();
}

beforeEach(async () => {
  ensureKiloPassStripePriceIdEnv();
  await cleanupDbForTest();
  // Default: no pause_collection
  mockStripeSubscriptionsRetrieve.mockResolvedValue({ pause_collection: null });
});

afterEach(() => {
  jest.useRealTimers();
  mockStripeSubscriptionsRetrieve.mockReset();
});

describe('handleKiloPassSubscriptionEvent', () => {
  test('throws KiloPassError when subscription does not look like Kilo Pass (no DB side effects)', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const subscription = makeStripeSubscription({
      id: `sub_non_kilo_${Math.random()}`,
      start_date_seconds: 1_735_689_600,
      status: 'active',
      metadata: {},
    });

    await expect(
      handleKiloPassSubscriptionEvent({
        eventId: 'evt_test_non_kilo',
        eventType: 'customer.subscription.updated',
        subscription,
      })
    ).rejects.toThrow('Kilo Pass subscription event missing required metadata fields');

    const subs = await db.select({ id: kilo_pass_subscriptions.id }).from(kilo_pass_subscriptions);
    expect(subs).toHaveLength(0);

    const audit = await db.select({ id: kilo_pass_audit_log.id }).from(kilo_pass_audit_log);
    expect(audit).toHaveLength(0);
  });

  test('active subscription: inserts/updates subscription row and writes webhook audit log', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_${Math.random()}`;
    const eventId = `evt_${Math.random()}`;
    const eventType = 'customer.subscription.created';
    const startDateSeconds = 1_767_225_600; // 2026-01-01T00:00:00Z

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: startDateSeconds,
      status: 'active',
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    await handleKiloPassSubscriptionEvent({ eventId, eventType, subscription });

    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(subRow).toBeTruthy();
    expect(subRow?.kilo_user_id).toBe(user.id);
    expect(subRow?.tier).toBe(KiloPassTier.Tier49);
    expect(subRow?.cadence).toBe(KiloPassCadence.Monthly);
    expect(subRow?.status).toBe('active');
    expect(subRow?.cancel_at_period_end).toBe(false);
    expect(toIso(subRow?.started_at)).toBe(new Date(startDateSeconds * 1000).toISOString());
    expect(subRow?.ended_at).toBeNull();

    const auditRow = await db.query.kilo_pass_audit_log.findFirst({
      where: and(
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StripeWebhookReceived),
        eq(kilo_pass_audit_log.stripe_event_id, eventId)
      ),
    });

    expect(auditRow).toBeTruthy();
    expect(auditRow?.result).toBe(KiloPassAuditLogResult.Success);
    expect(auditRow?.kilo_user_id).toBe(user.id);
    expect(auditRow?.stripe_subscription_id).toBe(stripeSubId);
    expect(auditRow?.payload_json).toMatchObject({
      type: eventType,
      reconciliation: 'stripe_current_state',
      eventStatus: 'active',
      appliedStatus: 'active',
      resourceMissing: false,
      staleDelivery: false,
    });

    const [versionBeforeReplay] = await db
      .select({ version: sql<string>`xmin::text` })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId));
    await handleKiloPassSubscriptionEvent({ eventId, eventType, subscription });
    const replayed = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(toIso(replayed?.started_at)).toBe(new Date(startDateSeconds * 1000).toISOString());
    const [versionAfterReplay] = await db
      .select({ version: sql<string>`xmin::text` })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId));
    expect(versionAfterReplay?.version).toBe(versionBeforeReplay?.version);
  });

  test('active subscription with cancel_at_period_end=true stores cancel_at_period_end flag', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_${Math.random()}`;

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'active',
      cancel_at_period_end: true,
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription,
    });

    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(subRow?.status).toBe('active');
    expect(subRow?.cancel_at_period_end).toBe(true);
    expect(subRow?.ended_at).toBeNull();
  });

  test('ended subscription: sets ended_at from ended_at when present and resets streak when transitioning to ended', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_${Math.random()}`;

    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      ended_at: null,
      current_streak_months: 7,
    });

    const endedAtSeconds = 1_767_311_000;
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'canceled',
      ended_at_seconds: endedAtSeconds,
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription,
    });

    const updated = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });

    expect(updated?.status).toBe('canceled');
    expect(toIso(updated?.ended_at)).toBe(new Date(endedAtSeconds * 1000).toISOString());
    expect(updated?.current_streak_months).toBe(0);
  });

  test('ended subscription soft-deletes any active scheduled change', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_ended_schedule_${Math.random()}`;
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      ended_at: null,
      current_streak_months: 7,
    });
    const scheduledChangeId = crypto.randomUUID();
    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier49,
      from_cadence: KiloPassCadence.Monthly,
      to_tier: KiloPassTier.Tier199,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: `sched_ended_${Math.random()}`,
      effective_at: '2099-02-01T00:00:00.000Z',
      status: KiloPassScheduledChangeStatus.Active,
    });

    const activeSubscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'active',
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });
    await handleKiloPassSubscriptionEvent({
      eventId: `evt_active_schedule_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription: activeSubscription,
    });

    const beforeEnd = await db.query.kilo_pass_scheduled_changes.findFirst({
      where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
    });
    expect(beforeEnd?.status).toBe(KiloPassScheduledChangeStatus.Active);
    expect(beforeEnd?.deleted_at).toBeNull();

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_ended_schedule_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription: makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        status: 'canceled',
        ended_at_seconds: 1_767_311_000,
        metadata: kiloPassMetadata({
          kiloUserId: user.id,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
        }),
      }),
    });

    const afterEnd = await db.query.kilo_pass_scheduled_changes.findFirst({
      where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
    });
    expect(afterEnd?.status).toBe(KiloPassScheduledChangeStatus.Canceled);
    expect(afterEnd?.deleted_at).not.toBeNull();
  });

  test('ended subscription: falls back to canceled_at and, when missing, uses current time', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubIdCanceledAt = `sub_canceled_at_${Math.random()}`;
    const canceledAtSeconds = 1_735_689_600;

    const subWithCanceledAt = makeStripeSubscription({
      id: stripeSubIdCanceledAt,
      start_date_seconds: 1_735_689_600,
      status: 'canceled',
      ended_at_seconds: null,
      canceled_at_seconds: canceledAtSeconds,
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Yearly,
      }),
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription: subWithCanceledAt,
    });

    const updatedWithCanceledAt = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubIdCanceledAt),
    });
    expect(updatedWithCanceledAt?.status).toBe('canceled');
    expect(toIso(updatedWithCanceledAt?.ended_at)).toBe(
      new Date(canceledAtSeconds * 1000).toISOString()
    );

    const stripeSubIdNow = `sub_now_${Math.random()}`;
    const subMissingTimestamps = makeStripeSubscription({
      id: stripeSubIdNow,
      start_date_seconds: 1_735_689_600,
      status: 'unpaid',
      ended_at_seconds: null,
      canceled_at_seconds: null,
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    const beforeSeconds = Math.floor(Date.now() / 1000);

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription: subMissingTimestamps,
    });

    const afterSeconds = Math.floor(Date.now() / 1000);

    const updatedWithNow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubIdNow),
    });
    expect(updatedWithNow?.status).toBe('unpaid');
    const endedAtSeconds = updatedWithNow?.ended_at
      ? Math.floor(new Date(updatedWithNow.ended_at).getTime() / 1000)
      : null;
    expect(endedAtSeconds).not.toBeNull();
    if (endedAtSeconds === null) throw new Error('Expected ended_at to be set');
    expect(endedAtSeconds).toBeGreaterThanOrEqual(beforeSeconds);
    expect(endedAtSeconds).toBeLessThanOrEqual(afterSeconds + 1);
  });

  test('already-ended subscription with a stale streak normalizes it to 0 once', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_ended_stale_${Math.random()}`;
    const endedAtSeconds = 1_767_311_000;
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      status: 'canceled',
      cancel_at_period_end: false,
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: new Date(endedAtSeconds * 1000).toISOString(),
      current_streak_months: 5,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'canceled',
      ended_at_seconds: endedAtSeconds,
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_ended_stale_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription,
    });

    const normalized = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(normalized?.current_streak_months).toBe(0);

    const [versionBeforeReplay] = await db
      .select({ version: sql<string>`xmin::text` })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId));
    await handleKiloPassSubscriptionEvent({
      eventId: `evt_ended_stale_replay_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription,
    });
    const [versionAfterReplay] = await db
      .select({ version: sql<string>`xmin::text` })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId));
    expect(versionAfterReplay?.version).toBe(versionBeforeReplay?.version);
  });

  test('ended subscription replay does not advance the subscription row version', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_ended_replay_${Math.random()}`;
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'canceled',
      ended_at_seconds: 1_767_311_000,
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_ended_first_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription,
    });

    const [versionBeforeReplay] = await db
      .select({ version: sql<string>`xmin::text` })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId));

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_ended_replay_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription,
    });

    const [versionAfterReplay] = await db
      .select({ version: sql<string>`xmin::text` })
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId));
    expect(versionAfterReplay?.version).toBe(versionBeforeReplay?.version);
  });

  test.each(['2026-10-08T23:59:59.000Z', '2026-10-09T00:00:00.000Z'])(
    'tier/cadence updates and replay preserve start %s and streak',
    async startedAt => {
      const { handleKiloPassSubscriptionEvent } =
        await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

      const user = await insertTestUser();
      const stripeSubId = `sub_${Math.random()}`;

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 7,
      });

      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: new Date(startedAt).valueOf() / 1000,
        status: 'active',
        cancel_at_period_end: true,
        metadata: kiloPassMetadata({
          kiloUserId: user.id,
          tier: KiloPassTier.Tier199,
          cadence: KiloPassCadence.Yearly,
        }),
      });

      await handleKiloPassSubscriptionEvent({
        eventId: `evt_${Math.random()}`,
        eventType: 'customer.subscription.updated',
        subscription,
      });

      const updated = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
      });
      expect(updated?.status).toBe('active');
      expect(updated?.cancel_at_period_end).toBe(true);
      expect(updated?.current_streak_months).toBe(7);
      expect(toIso(updated?.started_at)).toBe(startedAt);
      expect(updated?.tier).toBe(KiloPassTier.Tier199);
      expect(updated?.cadence).toBe(KiloPassCadence.Yearly);

      await handleKiloPassSubscriptionEvent({
        eventId: `evt_${Math.random()}`,
        eventType: 'customer.subscription.updated',
        subscription,
      });
      const replayed = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
      });
      expect(toIso(replayed?.started_at)).toBe(startedAt);
    }
  );

  test('creates pause event when subscription has pause_collection set', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_pause_${Math.random()}`;
    const resumesAtSeconds = 1_767_311_000;

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'paused',
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    mockStripeSubscriptionsRetrieve.mockResolvedValue({
      pause_collection: { behavior: 'void', resumes_at: resumesAtSeconds },
    });

    const beforeCall = new Date();

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription,
    });

    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(subRow).toBeTruthy();

    const pauseEvents = await db
      .select()
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, subRow!.id));

    expect(pauseEvents).toHaveLength(1);
    const pauseEvent = pauseEvents[0]!;
    expect(pauseEvent.resumed_at).toBeNull();
    expect(new Date(pauseEvent.paused_at).getTime()).toBeGreaterThanOrEqual(beforeCall.getTime());
    expect(toIso(pauseEvent.resumes_at)).toBe(new Date(resumesAtSeconds * 1000).toISOString());
  });

  test('preserves Stripe status in DB when pause_collection is set but status is active', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_pause_active_${Math.random()}`;
    const resumesAtSeconds = 1_767_311_000;

    // Stripe keeps status 'active' when pause_collection is first set (pauses at period end)
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'active',
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    mockStripeSubscriptionsRetrieve.mockResolvedValue({
      pause_collection: { behavior: 'void', resumes_at: resumesAtSeconds },
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription,
    });

    // DB stores Stripe's reported status (active), not 'paused'.
    // The state query derives paused from the open pause event.
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(subRow).toBeTruthy();
    expect(subRow!.status).toBe('active');

    const pauseEvents = await db
      .select()
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, subRow!.id));
    expect(pauseEvents).toHaveLength(1);
    expect(pauseEvents[0]!.resumed_at).toBeNull();
  });

  test('canceled subscription with pause_collection still set closes the open pause event', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_canceled_paused_${Math.random()}`;
    const [subRow] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        started_at: '2026-01-01T00:00:00.000Z',
      })
      .returning({ id: kilo_pass_subscriptions.id });
    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: subRow!.id,
      paused_at: '2026-02-01T00:00:00.000Z',
      resumes_at: null,
    });

    mockStripeSubscriptionsRetrieve.mockResolvedValue({
      status: 'canceled',
      ended_at: 1_772_323_200,
      pause_collection: { behavior: 'void', resumes_at: null },
    });

    const deletedEvent = {
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription: makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        status: 'canceled',
        metadata: kiloPassMetadata({
          kiloUserId: user.id,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
        }),
      }),
    };
    await handleKiloPassSubscriptionEvent(deletedEvent);
    await handleKiloPassSubscriptionEvent(deletedEvent);

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, subRow!.id),
    });
    expect(row?.status).toBe('canceled');

    const pauseEvents = await db
      .select()
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, subRow!.id));
    expect(pauseEvents).toHaveLength(1);
    expect(pauseEvents[0]!.resumed_at).not.toBeNull();
  });

  test('canceled subscription with pause_collection set does not create a pause event', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_canceled_unpaused_${Math.random()}`;
    mockStripeSubscriptionsRetrieve.mockResolvedValue({
      status: 'canceled',
      ended_at: 1_772_323_200,
      pause_collection: { behavior: 'void', resumes_at: null },
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription: makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        status: 'canceled',
        metadata: kiloPassMetadata({
          kiloUserId: user.id,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
        }),
      }),
    });

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(row?.status).toBe('canceled');
    const pauseEvents = await db
      .select({ id: kilo_pass_pause_events.id })
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, row!.id));
    expect(pauseEvents).toHaveLength(0);
  });

  test('stale active delivery persists current canceled Stripe state', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');
    const user = await insertTestUser();
    const stripeSubId = `sub_stale_${Math.random()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const staleActive = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'active',
      metadata,
    });
    mockStripeSubscriptionsRetrieve.mockResolvedValue(
      makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        status: 'canceled',
        canceled_at_seconds: 1_767_311_000,
        metadata,
      })
    );

    await handleKiloPassSubscriptionEvent({
      eventId: 'evt_stale_created',
      eventType: 'customer.subscription.created',
      subscription: staleActive,
    });

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(row?.status).toBe('canceled');
    const audit = await db.query.kilo_pass_audit_log.findFirst({
      where: eq(kilo_pass_audit_log.stripe_event_id, 'evt_stale_created'),
    });
    expect(audit?.payload_json).toMatchObject({
      eventStatus: 'active',
      appliedStatus: 'canceled',
      staleDelivery: true,
    });
  });

  test('stale delivery reports reconciled current Stripe metadata', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');
    const staleUser = await insertTestUser();
    const currentUser = await insertTestUser();
    const stripeSubId = `sub_stale_metadata_${Math.random()}`;
    const staleMetadata = kiloPassMetadata({
      kiloUserId: staleUser.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const currentMetadata = kiloPassMetadata({
      kiloUserId: currentUser.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    mockStripeSubscriptionsRetrieve.mockResolvedValue(
      makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        status: 'active',
        metadata: currentMetadata,
      })
    );

    await handleKiloPassSubscriptionEvent({
      eventId: 'evt_stale_metadata',
      eventType: 'customer.subscription.updated',
      subscription: makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        status: 'past_due',
        metadata: staleMetadata,
      }),
    });

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(row?.kilo_user_id).toBe(currentUser.id);
    expect(row?.tier).toBe(KiloPassTier.Tier49);
  });

  test('temporary Stripe retrieval failure leaves local state unchanged and throws', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');
    const user = await insertTestUser();
    const stripeSubId = `sub_retrieve_failure_${Math.random()}`;
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'canceled',
    });
    mockStripeSubscriptionsRetrieve.mockRejectedValue(new Error('Stripe unavailable'));

    await expect(
      handleKiloPassSubscriptionEvent({
        eventId: 'evt_retrieve_failure',
        eventType: 'customer.subscription.updated',
        subscription: makeStripeSubscription({
          id: stripeSubId,
          start_date_seconds: 1_767_225_600,
          status: 'active',
          metadata: kiloPassMetadata({
            kiloUserId: user.id,
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
          }),
        }),
      })
    ).rejects.toThrow('Stripe unavailable');

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(row?.status).toBe('canceled');
    expect(
      await db.query.kilo_pass_audit_log.findFirst({
        where: eq(kilo_pass_audit_log.stripe_event_id, 'evt_retrieve_failure'),
      })
    ).toBeUndefined();
  });

  test('Stripe resource_missing persists terminal canceled state', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');
    const user = await insertTestUser();
    const stripeSubId = `sub_missing_${Math.random()}`;
    mockStripeSubscriptionsRetrieve.mockRejectedValue({ code: 'resource_missing' });

    await handleKiloPassSubscriptionEvent({
      eventId: 'evt_resource_missing',
      eventType: 'customer.subscription.updated',
      subscription: makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        status: 'active',
        metadata: kiloPassMetadata({
          kiloUserId: user.id,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        }),
      }),
    });

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(row?.status).toBe('canceled');
  });

  test('Stripe resource_missing preserves existing ended_at when event has no terminal timestamp', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');
    const user = await insertTestUser();
    const stripeSubId = `sub_missing_preserve_${Math.random()}`;
    const endedAt = '2026-01-02T03:04:05.000Z';
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'canceled',
      ended_at: endedAt,
    });
    mockStripeSubscriptionsRetrieve.mockRejectedValue({ code: 'resource_missing' });

    await handleKiloPassSubscriptionEvent({
      eventId: 'evt_resource_missing_preserve',
      eventType: 'customer.subscription.updated',
      subscription: makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        status: 'active',
        metadata: kiloPassMetadata({
          kiloUserId: user.id,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
        }),
      }),
    });

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(row?.status).toBe('canceled');
    expect(toIso(row?.ended_at)).toBe(endedAt);
  });

  test('closes pause event when pause_collection is cleared', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_resume_${Math.random()}`;
    const resumesAtSeconds = 1_767_311_000;

    // First call: subscription is paused
    const pausedSubscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'paused',
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    mockStripeSubscriptionsRetrieve.mockResolvedValue({
      pause_collection: { behavior: 'void', resumes_at: resumesAtSeconds },
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription: pausedSubscription,
    });

    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(subRow).toBeTruthy();

    // Verify pause event was created
    const pauseEventsAfterPause = await db
      .select()
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, subRow!.id));
    expect(pauseEventsAfterPause).toHaveLength(1);
    expect(pauseEventsAfterPause[0]!.resumed_at).toBeNull();

    const beforeResume = new Date();

    // Second call: subscription is active, no pause_collection
    mockStripeSubscriptionsRetrieve.mockResolvedValue({ pause_collection: null });
    const resumedSubscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'active',
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription: resumedSubscription,
    });

    // Verify pause event was closed
    const pauseEventsAfterResume = await db
      .select()
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, subRow!.id));
    expect(pauseEventsAfterResume).toHaveLength(1);
    const closedEvent = pauseEventsAfterResume[0]!;
    expect(closedEvent.resumed_at).not.toBeNull();
    expect(new Date(closedEvent.resumed_at!).getTime()).toBeGreaterThanOrEqual(
      beforeResume.getTime()
    );
  });

  test('blocks the transactional version check on an uncommitted non-advisory-locked writer', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');
    const user = await insertTestUser();
    const stripeSubId = `sub_uncommitted_writer_${Math.random()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      ended_at: null,
    });

    const activeSubscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'active',
      metadata,
    });
    const canceledSubscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'canceled',
      canceled_at_seconds: 1_767_311_000,
      metadata,
    });

    const retrieveStarted = Promise.withResolvers<void>();
    const releaseStaleRetrieve = Promise.withResolvers<void>();
    let retrieveCalls = 0;
    mockStripeSubscriptionsRetrieve.mockImplementation(async () => {
      retrieveCalls++;
      if (retrieveCalls === 1) {
        retrieveStarted.resolve();
        await releaseStaleRetrieve.promise;
        return { ...activeSubscription, pause_collection: null };
      }
      return { ...canceledSubscription, pause_collection: null };
    });

    const handler = handleKiloPassSubscriptionEvent({
      eventId: `evt_uncommitted_writer_${Math.random()}`,
      eventType: 'customer.subscription.updated',
      subscription: activeSubscription,
    });
    await retrieveStarted.promise;

    const updateDone = Promise.withResolvers<void>();
    const releaseUpdate = Promise.withResolvers<void>();
    const concurrentWrite = db.transaction(async tx => {
      await tx
        .update(kilo_pass_subscriptions)
        .set({
          status: 'canceled',
          ended_at: new Date(1_767_311_000_000).toISOString(),
        })
        .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId));
      updateDone.resolve();
      await releaseUpdate.promise;
    });
    await updateDone.promise;

    releaseStaleRetrieve.resolve();
    let blockedForUpdateRead = false;
    const pollDeadline = Date.now() + 2_000;
    while (Date.now() < pollDeadline) {
      const result = await pool.query<{ present: number }>(
        `SELECT 1 AS present
           FROM pg_stat_activity
          WHERE pid <> pg_backend_pid()
            AND wait_event_type = 'Lock'
            AND query ILIKE '%kilo_pass_subscriptions%'
            AND query ILIKE '%for update%'
          LIMIT 1`
      );
      if ((result.rowCount ?? 0) > 0) {
        blockedForUpdateRead = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(blockedForUpdateRead).toBe(true);
    expect(retrieveCalls).toBe(1);

    releaseUpdate.resolve();
    await concurrentWrite;
    await handler;

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(row?.status).toBe('canceled');
    expect(row?.ended_at).not.toBeNull();
    expect(retrieveCalls).toBe(2);
  });

  test('re-fetches Stripe state when a concurrent reconciliation commits before the lock', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');
    const user = await insertTestUser();
    const stripeSubId = `sub_concurrent_${Math.random()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const staleEventSubscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'active',
      metadata,
    });
    const canceledSubscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'canceled',
      canceled_at_seconds: 1_767_311_000,
      metadata,
    });

    const firstRetrieveStarted = Promise.withResolvers<void>();
    const releaseStaleRetrieve = Promise.withResolvers<Stripe.Subscription>();
    let retrieveCalls = 0;
    mockStripeSubscriptionsRetrieve.mockImplementation(async () => {
      retrieveCalls++;
      if (retrieveCalls === 1) {
        firstRetrieveStarted.resolve();
        return await releaseStaleRetrieve.promise;
      }
      return { ...canceledSubscription, pause_collection: null };
    });

    const staleEventId = `evt_concurrent_stale_${Math.random()}`;
    const staleHandler = handleKiloPassSubscriptionEvent({
      eventId: staleEventId,
      eventType: 'customer.subscription.updated',
      subscription: staleEventSubscription,
    });
    await firstRetrieveStarted.promise;

    await handleKiloPassSubscriptionEvent({
      eventId: `evt_concurrent_newer_${Math.random()}`,
      eventType: 'customer.subscription.deleted',
      subscription: canceledSubscription,
    });

    releaseStaleRetrieve.resolve({ ...staleEventSubscription, pause_collection: null });
    await staleHandler;

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(row?.status).toBe('canceled');
    expect(retrieveCalls).toBe(3);
    const staleAudit = await db.query.kilo_pass_audit_log.findFirst({
      where: eq(kilo_pass_audit_log.stripe_event_id, staleEventId),
    });
    expect(staleAudit?.payload_json).toMatchObject({
      eventStatus: 'active',
      appliedStatus: 'canceled',
      staleDelivery: true,
    });
  });

  test('retrieves the Stripe subscription before opening the reconciliation transaction', async () => {
    const { handleKiloPassSubscriptionEvent } =
      await import('@/lib/kilo-pass/stripe-handlers-subscription-events');

    const user = await insertTestUser();
    const stripeSubId = `sub_outside_tx_${Math.random()}`;
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      status: 'active',
      metadata: kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      }),
    });

    let transactionActive = false;
    let sawTransaction = false;
    let retrieveSawTransaction = true;
    const originalTransaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const wrappedTransaction = async (...args: unknown[]) => {
      transactionActive = true;
      sawTransaction = true;
      try {
        return await originalTransaction(...args);
      } finally {
        transactionActive = false;
      }
    };
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockImplementation(wrappedTransaction as never);

    mockStripeSubscriptionsRetrieve.mockImplementation(async () => {
      retrieveSawTransaction = transactionActive;
      return { ...subscription, pause_collection: null };
    });

    try {
      await handleKiloPassSubscriptionEvent({
        eventId: `evt_outside_tx_${Math.random()}`,
        eventType: 'customer.subscription.updated',
        subscription,
      });
    } finally {
      transactionSpy.mockRestore();
    }

    expect(sawTransaction).toBe(true);
    expect(retrieveSawTransaction).toBe(false);
  });
});
