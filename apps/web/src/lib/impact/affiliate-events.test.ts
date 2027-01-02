import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  kilocode_users,
  pending_impact_sale_reversals,
  user_affiliate_attributions,
  user_affiliate_events,
} from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';

const originalFetch = global.fetch;
const mockInfoLogger = jest.fn();
const mockWarningLogger = jest.fn();
const mockErrorLogger = jest.fn();
const mockWarnExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: (_scope: string, level: string) => {
    if (level === 'error') return mockErrorLogger;
    if (level === 'warning') return mockWarningLogger;
    return mockInfoLogger;
  },
  warnExceptInTest: (...args: unknown[]) => mockWarnExceptInTest(...args),
}));

describe('affiliate-events', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
    process.env.IMPACT_ACCOUNT_SID = 'impact-account-sid';
    process.env.IMPACT_AUTH_TOKEN = 'impact-auth-token';
    process.env.IMPACT_CAMPAIGN_ID = '50754';
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    await db.delete(pending_impact_sale_reversals).where(sql`true`);
    await db.delete(user_affiliate_events).where(sql`true`);
    await db.delete(user_affiliate_attributions).where(sql`true`);
    await db.delete(kilocode_users).where(sql`true`);
  });

  async function markParentDelivered(parentEventId: string) {
    await db
      .update(user_affiliate_events)
      .set({
        delivery_state: 'delivered',
        claimed_at: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
        next_retry_at: null,
      })
      .where(eq(user_affiliate_events.id, parentEventId));
  }

  async function getUserAffiliateEvents(userId: string) {
    return await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, userId));
  }

  function createCountingDatabase() {
    const queryCounts = {
      select: 0,
      update: 0,
      insert: 0,
      delete: 0,
      execute: 0,
    };
    const database = new Proxy(db, {
      get(target, property, receiver) {
        if (typeof property === 'string' && property in queryCounts) {
          const method = Reflect.get(target, property, receiver) as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            queryCounts[property as keyof typeof queryCounts] += 1;
            return method.apply(target, args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }) as typeof db;
    return { database, queryCounts };
  }

  async function createQueuedSaleEvent(params?: { stripeChargeId?: string }) {
    const user = await insertTestUser();
    const stripeChargeId = params?.stripeChargeId ?? 'ch_sale_test_123';
    const {
      buildAffiliateEventDedupeKey,
      enqueueAffiliateEventForUser,
      recordAffiliateAttributionAndQueueParentEvent,
    } = await import('@/lib/impact/affiliate-events');

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(parentEvent).not.toBeNull();
    await markParentDelivered(parentEvent!.id);

    await enqueueAffiliateEventForUser({
      userId: user.id,
      provider: 'impact',
      eventType: 'sale',
      dedupeKey: buildAffiliateEventDedupeKey({
        provider: 'impact',
        eventType: 'sale',
        entityId: `invoice-${stripeChargeId}`,
      }),
      eventDate: new Date('2026-04-09T10:05:00.000Z'),
      orderId: `invoice-${stripeChargeId}`,
      amount: 29,
      currencyCode: 'usd',
      itemCategory: 'kiloclaw-standard',
      itemName: 'KiloClaw Standard Plan',
      itemSku: 'price_standard',
      stripeChargeId,
    });

    const saleEvent = (await getUserAffiliateEvents(user.id)).find(
      row => row.event_type === 'sale'
    );
    expect(saleEvent).toBeDefined();

    return {
      user,
      saleEvent: saleEvent!,
    };
  }

  async function createDeliveredSaleEvent(params?: {
    stripeChargeId?: string;
    saleResponse?: 'immediate' | 'queued';
  }) {
    const stripeChargeId = params?.stripeChargeId ?? 'ch_sale_test_123';
    const { user } = await createQueuedSaleEvent({ stripeChargeId });
    const { dispatchQueuedAffiliateEvents } = await import('@/lib/impact/affiliate-events');

    global.fetch = jest.fn().mockResolvedValue(
      params?.saleResponse === 'queued'
        ? new Response(
            JSON.stringify({
              Status: 'QUEUED',
              QueuedUri: '/Advertisers/impact-account-sid/APISubmissions/A-sale-queued',
            }),
            { status: 200 }
          )
        : new Response(
            JSON.stringify({
              ActionId: '1000.2000.3000',
              ActionUri: '/Advertisers/impact-account-sid/Actions/1000.2000.3000',
            }),
            { status: 200 }
          )
    ) as jest.MockedFunction<typeof fetch>;

    const summary = await dispatchQueuedAffiliateEvents();
    const saleEvent = (await getUserAffiliateEvents(user.id)).find(
      row => row.event_type === 'sale'
    );
    expect(saleEvent).toBeDefined();

    return {
      user,
      saleEvent: saleEvent!,
      summary,
    };
  }

  it('dispatches claimed affiliate events through a bounded-concurrency worker pool', async () => {
    const { dispatchQueuedAffiliateEvents, recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');
    const maxConcurrency = 10;
    const totalEvents = maxConcurrency + 2;

    for (let index = 0; index < totalEvents; index += 1) {
      const user = await insertTestUser();
      await recordAffiliateAttributionAndQueueParentEvent({
        userId: user.id,
        provider: 'impact',
        trackingId: `impact-click-concurrent-${index}`,
        customerEmail: user.google_user_email,
        eventDate: new Date('2026-04-09T10:00:00.000Z'),
      });
    }

    let inFlight = 0;
    let maxInFlight = 0;
    let releaseGate = () => {};
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    let resolveConcurrencyReached = () => {};
    const concurrencyReached = new Promise<void>(resolve => {
      resolveConcurrencyReached = resolve;
    });
    const successResponse = () =>
      new Response(
        JSON.stringify({
          ActionId: '1000.2000.3000',
          ActionUri: '/Advertisers/impact-account-sid/Actions/1000.2000.3000',
        }),
        { status: 200 }
      );

    const fetchMock: typeof fetch = jest.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight >= 2) {
        resolveConcurrencyReached();
      }
      await gate;
      inFlight -= 1;
      return successResponse();
    });
    global.fetch = fetchMock;

    const dispatchPromise = dispatchQueuedAffiliateEvents({ limit: totalEvents });
    await concurrencyReached;
    // Let every available worker reach fetch before sampling the peak.
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    const observedMaxInFlight = maxInFlight;
    releaseGate();

    const summary = await dispatchPromise;
    expect(observedMaxInFlight).toBeGreaterThan(1);
    expect(observedMaxInFlight).toBeLessThanOrEqual(maxConcurrency);
    expect(summary.claimed).toBe(totalEvents);
    expect(summary.delivered).toBe(totalEvents);
  });

  it('reconciles a pending sale-reversal batch with one query per operation', async () => {
    const { dispatchQueuedAffiliateEvents } = await import('@/lib/impact/affiliate-events');
    const user = await insertTestUser();
    const pendingCount = 4;

    await db.insert(user_affiliate_events).values(
      Array.from({ length: pendingCount }, (_, index) => {
        const stripeChargeId = `ch_bulk_pending_${index}`;
        return {
          user_id: user.id,
          provider: 'impact' as const,
          event_type: 'sale' as const,
          dedupe_key: `affiliate:impact:sale:${stripeChargeId}`,
          delivery_state: 'delivered' as const,
          payload_json: {
            trackingId: 'impact-click-bulk',
            customerId: user.id,
            customerEmailHash: 'hashed-email',
            orderId: `invoice-${stripeChargeId}`,
            eventDate: '2026-04-09T10:05:00.000Z',
            stripeChargeId,
            impactActionId: '1000.2000.3000',
          },
          stripe_charge_id: stripeChargeId,
          impact_action_id: '1000.2000.3000',
        };
      })
    );
    await db.insert(pending_impact_sale_reversals).values(
      Array.from({ length: pendingCount }, (_, index) => {
        const stripeChargeId = `ch_bulk_pending_${index}`;
        return {
          stripe_charge_id: stripeChargeId,
          dispute_id: `dp_bulk_pending_${index}`,
          amount: 29,
          currency: 'usd',
          event_date: new Date('2026-04-10T10:00:00.000Z').toISOString(),
        };
      })
    );

    const queryCounts = {
      select: 0,
      update: 0,
      insert: 0,
      delete: 0,
      execute: 0,
    };
    const countingDatabase = new Proxy(db, {
      get(target, property, receiver) {
        if (typeof property === 'string' && property in queryCounts) {
          const method = Reflect.get(target, property, receiver) as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            queryCounts[property as keyof typeof queryCounts] += 1;
            return method.apply(target, args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }) as typeof db;

    const summary = await dispatchQueuedAffiliateEvents({
      database: countingDatabase,
      limit: 0,
    });

    expect(queryCounts).toEqual({
      select: 2,
      update: 1,
      insert: 1,
      delete: 2,
      execute: 3,
    });
    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
      unblocked: 0,
    });

    const remainingPending = await db.select().from(pending_impact_sale_reversals);
    expect(remainingPending).toHaveLength(0);
    const reversalEvents = (await getUserAffiliateEvents(user.id)).filter(
      row => row.event_type === 'sale_reversal'
    );
    expect(reversalEvents).toHaveLength(pendingCount);
  });

  it('dedupe keys prevent duplicate parent and child rows', async () => {
    const user = await insertTestUser();
    const {
      buildAffiliateEventDedupeKey,
      enqueueAffiliateEventForUser,
      recordAffiliateAttributionAndQueueParentEvent,
    } = await import('@/lib/impact/affiliate-events');

    await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });
    await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    const childDedupeKey = buildAffiliateEventDedupeKey({
      provider: 'impact',
      eventType: 'trial_start',
      entityId: 'trial-subscription-1',
    });
    await enqueueAffiliateEventForUser({
      userId: user.id,
      provider: 'impact',
      eventType: 'trial_start',
      dedupeKey: childDedupeKey,
      eventDate: new Date('2026-04-09T10:05:00.000Z'),
      orderId: 'IR_AN_64_TS',
    });
    await enqueueAffiliateEventForUser({
      userId: user.id,
      provider: 'impact',
      eventType: 'trial_start',
      dedupeKey: childDedupeKey,
      eventDate: new Date('2026-04-09T10:05:00.000Z'),
      orderId: 'IR_AN_64_TS',
    });

    const rows = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));

    expect(rows).toHaveLength(2);
    expect(rows.filter(row => row.event_type === 'signup')).toHaveLength(1);
    expect(rows.filter(row => row.event_type === 'trial_start')).toHaveLength(1);
    expect(rows.find(row => row.event_type === 'trial_start')?.delivery_state).toBe('blocked');
  });

  it('records affiliate attribution and queues the parent event in one database statement', async () => {
    const user = await insertTestUser();
    const { recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');
    const { database, queryCounts } = createCountingDatabase();

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      database,
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-single-statement',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(queryCounts).toEqual({
      select: 0,
      update: 0,
      insert: 0,
      delete: 0,
      execute: 1,
    });
    expect(parentEvent).not.toBeNull();
    expect(parentEvent).toMatchObject({
      user_id: user.id,
      provider: 'impact',
      event_type: 'signup',
      dedupe_key: `affiliate:impact:signup:${user.id}`,
      delivery_state: 'queued',
    });
    expect(parentEvent?.payload_json).toMatchObject({
      trackingId: 'impact-click-single-statement',
      customerId: user.id,
      orderId: 'IR_AN_64_TS',
    });

    const attributions = await db
      .select()
      .from(user_affiliate_attributions)
      .where(eq(user_affiliate_attributions.user_id, user.id));
    expect(attributions).toHaveLength(1);
    expect(attributions[0]).toMatchObject({
      provider: 'impact',
      tracking_id: 'impact-click-single-statement',
    });

    const events = await getUserAffiliateEvents(user.id);
    expect(events).toHaveLength(1);
    expect(events[0].id).toBe(parentEvent?.id);
  });

  it('returns the existing parent event for an existing attribution with one statement and no rewrite', async () => {
    const user = await insertTestUser();
    const { recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');

    const firstParentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-first',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });
    expect(firstParentEvent).not.toBeNull();

    const { database, queryCounts } = createCountingDatabase();
    const repeatedParentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      database,
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-second',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T11:00:00.000Z'),
    });

    expect(queryCounts).toEqual({
      select: 0,
      update: 0,
      insert: 0,
      delete: 0,
      execute: 1,
    });
    expect(repeatedParentEvent?.id).toBe(firstParentEvent?.id);

    const attributions = await db
      .select()
      .from(user_affiliate_attributions)
      .where(eq(user_affiliate_attributions.user_id, user.id));
    expect(attributions).toHaveLength(1);
    expect(attributions[0].tracking_id).toBe('impact-click-first');

    const events = await getUserAffiliateEvents(user.id);
    expect(events).toHaveLength(1);
    expect(events[0].payload_json.trackingId).toBe('impact-click-first');
  });

  it('returns null without creating a parent event when attribution exists without one', async () => {
    const user = await insertTestUser();
    await db.insert(user_affiliate_attributions).values({
      user_id: user.id,
      provider: 'impact',
      tracking_id: 'impact-click-existing',
    });
    const { recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');
    const { database, queryCounts } = createCountingDatabase();

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      database,
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-different',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(parentEvent).toBeNull();
    expect(queryCounts).toEqual({
      select: 1,
      update: 0,
      insert: 0,
      delete: 0,
      execute: 1,
    });
    expect(await getUserAffiliateEvents(user.id)).toHaveLength(0);

    const attributions = await db
      .select()
      .from(user_affiliate_attributions)
      .where(eq(user_affiliate_attributions.user_id, user.id));
    expect(attributions).toHaveLength(1);
    expect(attributions[0].tracking_id).toBe('impact-click-existing');
  });

  it('returns the concurrently committed parent event after waiting on an attribution conflict', async () => {
    const user = await insertTestUser();
    const { recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');
    const dedupeKey = `affiliate:impact:signup:${user.id}`;
    const blockerReady = Promise.withResolvers<void>();
    const blockerGate = Promise.withResolvers<void>();
    let blockerTx: Promise<string> | undefined;
    let recordPromise: ReturnType<typeof recordAffiliateAttributionAndQueueParentEvent> | undefined;

    try {
      let blockerPid = 0;
      blockerTx = db.transaction(async tx => {
        const pidResult = await tx.execute<{ pid: number | string }>(
          sql`SELECT pg_backend_pid() AS pid`
        );
        blockerPid = Number(pidResult.rows[0]?.pid);
        await tx.insert(user_affiliate_attributions).values({
          user_id: user.id,
          provider: 'impact',
          tracking_id: 'impact-click-concurrent-first',
        });
        const [event] = await tx
          .insert(user_affiliate_events)
          .values({
            user_id: user.id,
            provider: 'impact',
            event_type: 'signup',
            dedupe_key: dedupeKey,
            delivery_state: 'queued',
            payload_json: {
              trackingId: 'impact-click-concurrent-first',
              customerId: user.id,
              customerEmailHash: 'hash',
              orderId: 'IR_AN_64_TS',
              eventDate: '2026-04-09T09:00:00.000Z',
            },
          })
          .returning();
        blockerReady.resolve();
        await blockerGate.promise;
        return event.id;
      });

      await blockerReady.promise;
      let settled = false;
      recordPromise = recordAffiliateAttributionAndQueueParentEvent({
        userId: user.id,
        provider: 'impact',
        trackingId: 'impact-click-concurrent-second',
        customerEmail: user.google_user_email,
        eventDate: new Date('2026-04-09T10:00:00.000Z'),
      }).finally(() => {
        settled = true;
      });

      const deadline = Date.now() + 5_000;
      let blockedByBlocker = false;
      while (!settled && !blockedByBlocker && Date.now() < deadline) {
        const waiters = await db.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE ${blockerPid} = ANY(pg_blocking_pids(pid))`
        );
        blockedByBlocker = waiters.rows.length > 0;
        if (!blockedByBlocker && !settled) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      expect(blockedByBlocker).toBe(true);
      expect(settled).toBe(false);

      blockerGate.resolve();
      const existingEventId = await blockerTx;
      blockerTx = undefined;

      const parentEvent = await recordPromise;
      expect(parentEvent?.id).toBe(existingEventId);
      expect(parentEvent?.payload_json.trackingId).toBe('impact-click-concurrent-first');

      const events = await getUserAffiliateEvents(user.id);
      expect(events).toHaveLength(1);
      expect(events[0].id).toBe(existingEventId);

      const attributions = await db
        .select()
        .from(user_affiliate_attributions)
        .where(eq(user_affiliate_attributions.user_id, user.id));
      expect(attributions).toHaveLength(1);
      expect(attributions[0].tracking_id).toBe('impact-click-concurrent-first');
    } finally {
      blockerGate.resolve();
      await blockerTx?.catch(() => undefined);
      await recordPromise?.catch(() => undefined);
    }
  });

  it('reuses a pre-existing parent event when inserting a new attribution in one statement', async () => {
    const user = await insertTestUser();
    const dedupeKey = `affiliate:impact:signup:${user.id}`;
    const [existingParentEvent] = await db
      .insert(user_affiliate_events)
      .values({
        user_id: user.id,
        provider: 'impact',
        event_type: 'signup',
        dedupe_key: dedupeKey,
        delivery_state: 'queued',
        payload_json: {
          trackingId: 'impact-click-original-parent',
          customerId: user.id,
          customerEmailHash: 'hash',
          orderId: 'IR_AN_64_TS',
          eventDate: '2026-04-09T09:00:00.000Z',
        },
      })
      .returning();
    const { recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');
    const { database, queryCounts } = createCountingDatabase();

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      database,
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-new-attribution',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(queryCounts).toEqual({
      select: 0,
      update: 0,
      insert: 0,
      delete: 0,
      execute: 1,
    });
    expect(parentEvent?.id).toBe(existingParentEvent.id);

    const attributions = await db
      .select()
      .from(user_affiliate_attributions)
      .where(eq(user_affiliate_attributions.user_id, user.id));
    expect(attributions).toHaveLength(1);
    expect(attributions[0].tracking_id).toBe('impact-click-new-attribution');

    const events = await getUserAffiliateEvents(user.id);
    expect(events).toHaveLength(1);
    expect(events[0].payload_json.trackingId).toBe('impact-click-original-parent');
  });

  it('short-circuits empty tracking IDs without touching the database', async () => {
    const user = await insertTestUser();
    const { recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');
    const { database, queryCounts } = createCountingDatabase();

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      database,
      userId: user.id,
      provider: 'impact',
      trackingId: '   ',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(parentEvent).toBeNull();
    expect(queryCounts).toEqual({
      select: 0,
      update: 0,
      insert: 0,
      delete: 0,
      execute: 0,
    });
  });

  it('delivers a parent event before its blocked child and leaves the child queued until the processing gap passes', async () => {
    const user = await insertTestUser();
    const {
      buildAffiliateEventDedupeKey,
      dispatchQueuedAffiliateEvents,
      enqueueAffiliateEventForUser,
      recordAffiliateAttributionAndQueueParentEvent,
    } = await import('@/lib/impact/affiliate-events');

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    if (!parentEvent) {
      throw new Error('Expected affiliate parent event');
    }

    await enqueueAffiliateEventForUser({
      userId: user.id,
      provider: 'impact',
      eventType: 'trial_start',
      dedupeKey: buildAffiliateEventDedupeKey({
        provider: 'impact',
        eventType: 'trial_start',
        entityId: 'trial-subscription-2',
      }),
      eventDate: new Date('2026-04-09T10:05:00.000Z'),
      orderId: 'IR_AN_64_TS',
    });

    const fetchMock: typeof fetch = jest.fn(async () => {
      // Move claim time back mid-request; successful delivery must restart parent delay clock.
      await db
        .update(user_affiliate_events)
        .set({ claimed_at: new Date(Date.now() - 6 * 60 * 1000).toISOString() })
        .where(eq(user_affiliate_events.id, parentEvent.id));
      return new Response('', { status: 200 });
    });
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const rows = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));

    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
      unblocked: 1,
    });
    expect(rows.map(row => row.delivery_state).sort()).toEqual(['delivered', 'queued']);
    expect(rows.find(row => row.event_type === 'signup')?.claimed_at).not.toBeNull();
    expect(rows.find(row => row.event_type === 'trial_start')?.claimed_at).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a child blocked when the parent was delivered without a claimed_at timestamp', async () => {
    const user = await insertTestUser();
    const {
      buildAffiliateEventDedupeKey,
      dispatchQueuedAffiliateEvents,
      enqueueAffiliateEventForUser,
      recordAffiliateAttributionAndQueueParentEvent,
    } = await import('@/lib/impact/affiliate-events');

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(parentEvent).not.toBeNull();

    // Simulate unconfigured delivery: parent is locally completed with claimed_at cleared.
    await db
      .update(user_affiliate_events)
      .set({
        delivery_state: 'delivered',
        claimed_at: null,
        next_retry_at: null,
      })
      .where(eq(user_affiliate_events.id, parentEvent!.id));

    await enqueueAffiliateEventForUser({
      userId: user.id,
      provider: 'impact',
      eventType: 'trial_start',
      dedupeKey: buildAffiliateEventDedupeKey({
        provider: 'impact',
        eventType: 'trial_start',
        entityId: 'trial-subscription-unconfigured',
      }),
      eventDate: new Date('2026-04-09T10:05:00.000Z'),
      orderId: 'IR_AN_64_TS',
    });

    const fetchMock: typeof fetch = jest.fn(async () => new Response('', { status: 200 }));
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const rows = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));

    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
      unblocked: 0,
    });
    expect(rows.map(row => row.delivery_state).sort()).toEqual(['blocked', 'delivered']);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('does not unblock a child when signup delivery is skipped because Impact is unconfigured', async () => {
    const user = await insertTestUser();
    const {
      buildAffiliateEventDedupeKey,
      enqueueAffiliateEventForUser,
      recordAffiliateAttributionAndQueueParentEvent,
    } = await import('@/lib/impact/affiliate-events');

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(parentEvent).not.toBeNull();

    await enqueueAffiliateEventForUser({
      userId: user.id,
      provider: 'impact',
      eventType: 'trial_start',
      dedupeKey: buildAffiliateEventDedupeKey({
        provider: 'impact',
        eventType: 'trial_start',
        entityId: 'trial-subscription-unconfigured-dispatch',
      }),
      eventDate: new Date('2026-04-09T10:05:00.000Z'),
      orderId: 'IR_AN_64_TS',
    });

    delete process.env.IMPACT_ACCOUNT_SID;
    delete process.env.IMPACT_AUTH_TOKEN;
    delete process.env.IMPACT_CAMPAIGN_ID;
    jest.resetModules();
    const { dispatchQueuedAffiliateEvents } = await import('@/lib/impact/affiliate-events');
    const fetchMock: typeof fetch = jest.fn(async () => new Response('', { status: 200 }));
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const rows = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));

    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
      unblocked: 0,
    });
    expect(rows.find(row => row.event_type === 'signup')).toMatchObject({
      delivery_state: 'delivered',
      claimed_at: null,
    });
    expect(rows.find(row => row.event_type === 'trial_start')).toMatchObject({
      delivery_state: 'blocked',
      claimed_at: null,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('delivers a queued child after the parent processing gap passes', async () => {
    const user = await insertTestUser();
    const {
      buildAffiliateEventDedupeKey,
      dispatchQueuedAffiliateEvents,
      enqueueAffiliateEventForUser,
      recordAffiliateAttributionAndQueueParentEvent,
    } = await import('@/lib/impact/affiliate-events');

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(parentEvent).not.toBeNull();

    await db
      .update(user_affiliate_events)
      .set({
        delivery_state: 'delivered',
        claimed_at: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
        next_retry_at: null,
      })
      .where(eq(user_affiliate_events.id, parentEvent!.id));

    await enqueueAffiliateEventForUser({
      userId: user.id,
      provider: 'impact',
      eventType: 'trial_start',
      dedupeKey: buildAffiliateEventDedupeKey({
        provider: 'impact',
        eventType: 'trial_start',
        entityId: 'trial-subscription-older-parent',
      }),
      eventDate: new Date('2026-04-09T10:05:00.000Z'),
      orderId: 'IR_AN_64_TS',
    });

    const fetchMock: typeof fetch = jest.fn(async () => new Response('', { status: 200 }));
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const rows = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));

    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
      unblocked: 0,
    });
    expect(rows.map(row => row.delivery_state).sort()).toEqual(['delivered', 'delivered']);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('requeues 5xx failures with backoff', async () => {
    const user = await insertTestUser();
    const { dispatchQueuedAffiliateEvents, recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');

    await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    const fetchMock: typeof fetch = jest.fn(
      async () => new Response('upstream unavailable', { status: 503 })
    );
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const [row] = await db
      .select()
      .from(user_affiliate_events)
      .where(
        and(
          eq(user_affiliate_events.user_id, user.id),
          eq(user_affiliate_events.event_type, 'signup')
        )
      );

    expect(summary.retried).toBe(1);
    expect(row?.delivery_state).toBe('queued');
    expect(row?.attempt_count).toBe(1);
    expect(row?.claimed_at).toBeNull();
    expect(row?.next_retry_at).not.toBeNull();
  });

  it('marks 4xx failures as failed', async () => {
    const user = await insertTestUser();
    const { dispatchQueuedAffiliateEvents, recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');

    await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    const sensitiveProviderBody = 'ClickId=impact-click-123 buyer@example.com auth=secret';
    const fetchMock: typeof fetch = jest.fn(
      async () => new Response(sensitiveProviderBody, { status: 400 })
    );
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const [row] = await db
      .select()
      .from(user_affiliate_events)
      .where(
        and(
          eq(user_affiliate_events.user_id, user.id),
          eq(user_affiliate_events.event_type, 'signup')
        )
      );

    expect(summary.failed).toBe(1);
    expect(row?.delivery_state).toBe('failed');
    expect(row?.attempt_count).toBe(1);
    expect(row?.claimed_at).toBeNull();
    expect(mockErrorLogger).toHaveBeenCalledWith(
      'Affiliate event delivery failed permanently',
      expect.objectContaining({
        failure_kind: 'http_4xx',
        status_code: 400,
        error: undefined,
      })
    );
    expect(JSON.stringify(mockErrorLogger.mock.calls)).not.toContain(sensitiveProviderBody);
  });

  it('reclaims stale sending rows before dispatching', async () => {
    const user = await insertTestUser();
    const { dispatchQueuedAffiliateEvents, recordAffiliateAttributionAndQueueParentEvent } =
      await import('@/lib/impact/affiliate-events');

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(parentEvent).not.toBeNull();

    await db
      .update(user_affiliate_events)
      .set({
        delivery_state: 'sending',
        claimed_at: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
      })
      .where(eq(user_affiliate_events.id, parentEvent!.id));

    const fetchMock: typeof fetch = jest.fn(async () => new Response('', { status: 200 }));
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const [row] = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.id, parentEvent!.id));

    expect(summary.reclaimed).toBe(1);
    expect(summary.delivered).toBe(1);
    expect(row?.delivery_state).toBe('delivered');
  });

  it('reconciles blocked children whose parent was already delivered but does not claim them until the processing gap passes', async () => {
    const user = await insertTestUser();
    const {
      buildAffiliateEventDedupeKey,
      dispatchQueuedAffiliateEvents,
      enqueueAffiliateEventForUser,
      recordAffiliateAttributionAndQueueParentEvent,
    } = await import('@/lib/impact/affiliate-events');

    const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
      userId: user.id,
      provider: 'impact',
      trackingId: 'impact-click-123',
      customerEmail: user.google_user_email,
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
    });

    expect(parentEvent).not.toBeNull();

    await enqueueAffiliateEventForUser({
      userId: user.id,
      provider: 'impact',
      eventType: 'trial_start',
      dedupeKey: buildAffiliateEventDedupeKey({
        provider: 'impact',
        eventType: 'trial_start',
        entityId: 'trial-subscription-3',
      }),
      eventDate: new Date('2026-04-09T10:05:00.000Z'),
      orderId: 'IR_AN_64_TS',
    });

    await db
      .update(user_affiliate_events)
      .set({
        delivery_state: 'delivered',
        claimed_at: new Date().toISOString(),
        next_retry_at: null,
      })
      .where(eq(user_affiliate_events.id, parentEvent!.id));

    const fetchMock: typeof fetch = jest.fn(async () => new Response('', { status: 200 }));
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const rows = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));

    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
      unblocked: 1,
    });
    expect(rows.map(row => row.delivery_state).sort()).toEqual(['delivered', 'queued']);
    expect(rows.find(row => row.event_type === 'trial_start')?.claimed_at).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('persists impact_action_id after sale dispatch succeeds immediately', async () => {
    const { saleEvent, summary } = await createDeliveredSaleEvent({ saleResponse: 'immediate' });

    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
      unblocked: 0,
    });
    expect(saleEvent.delivery_state).toBe('delivered');
    expect(saleEvent.impact_action_id).toBe('1000.2000.3000');
    expect(saleEvent.impact_submission_uri).toBeNull();
    expect(saleEvent.stripe_charge_id).toBe('ch_sale_test_123');
  });

  it('persists impact_submission_uri after queued sale dispatch', async () => {
    const { saleEvent, summary } = await createDeliveredSaleEvent({ saleResponse: 'queued' });

    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
      unblocked: 0,
    });
    expect(saleEvent.delivery_state).toBe('delivered');
    expect(saleEvent.impact_action_id).toBeNull();
    expect(saleEvent.impact_submission_uri).toBe(
      '/Advertisers/impact-account-sid/APISubmissions/A-sale-queued'
    );
  });

  it('blocks sale reversal until parent sale is delivered', async () => {
    const { user, saleEvent } = await createQueuedSaleEvent();
    const { enqueueImpactSaleReversalForCharge } = await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_123',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    const rows = await getUserAffiliateEvents(user.id);
    const reversalEvent = rows.find(row => row.event_type === 'sale_reversal');

    expect(reversalEvent).toMatchObject({
      delivery_state: 'blocked',
      parent_event_id: saleEvent.id,
      stripe_charge_id: 'ch_sale_test_123',
    });
  });

  it('resolves queued sale submission to action id before reversal dispatch', async () => {
    const { user, saleEvent } = await createDeliveredSaleEvent({ saleResponse: 'queued' });
    const { dispatchQueuedAffiliateEvents, enqueueImpactSaleReversalForCharge } =
      await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_queued_resolution',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ActionId: '1000.2000.3000',
            ActionUri: '/Advertisers/impact-account-sid/Actions/1000.2000.3000',
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            Status: 'QUEUED',
            QueuedUri: '/Advertisers/impact-account-sid/APISubmissions/A-reversal-queued',
          }),
          { status: 200 }
        )
      ) as jest.MockedFunction<typeof fetch>;

    const summary = await dispatchQueuedAffiliateEvents();
    const rows = await getUserAffiliateEvents(user.id);
    const refreshedSaleEvent = rows.find(row => row.id === saleEvent.id);
    const reversalEvent = rows.find(row => row.event_type === 'sale_reversal');

    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
      unblocked: 0,
    });
    expect(refreshedSaleEvent?.impact_action_id).toBe('1000.2000.3000');
    expect(reversalEvent?.delivery_state).toBe('delivered');
    expect(reversalEvent?.impact_action_id).toBe('1000.2000.3000');
    expect(reversalEvent?.impact_submission_uri).toBe(
      '/Advertisers/impact-account-sid/APISubmissions/A-reversal-queued'
    );
  });

  it('queues reversal when delivered sale identity remains recoverable from payload', async () => {
    const { user, saleEvent } = await createDeliveredSaleEvent({ saleResponse: 'immediate' });
    const { enqueueImpactSaleReversalForCharge } = await import('@/lib/impact/affiliate-events');

    await db
      .update(user_affiliate_events)
      .set({
        impact_action_id: null,
        impact_submission_uri: null,
      })
      .where(eq(user_affiliate_events.id, saleEvent.id));

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_payload_mapping',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    const reversalEvents = (await getUserAffiliateEvents(user.id)).filter(
      row => row.event_type === 'sale_reversal'
    );

    expect(reversalEvents).toHaveLength(1);
    expect(reversalEvents[0]).toMatchObject({
      delivery_state: 'queued',
      impact_action_id: '1000.2000.3000',
      stripe_charge_id: 'ch_sale_test_123',
    });
  });

  it('keeps unrecoverable delivered sale identity observable without speculative reversal', async () => {
    const { user, saleEvent } = await createQueuedSaleEvent({
      stripeChargeId: 'ch_unrecoverable_sale_mapping',
    });
    const { enqueueImpactSaleReversalForCharge } = await import('@/lib/impact/affiliate-events');

    await db
      .update(user_affiliate_events)
      .set({
        delivery_state: 'delivered',
        claimed_at: new Date('2026-04-09T10:10:00.000Z').toISOString(),
        next_retry_at: null,
      })
      .where(eq(user_affiliate_events.id, saleEvent.id));

    const reversal = await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_unrecoverable_sale_mapping',
      disputeId: 'dp_unrecoverable_sale_mapping',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    const reversalEvents = (await getUserAffiliateEvents(user.id)).filter(
      row => row.event_type === 'sale_reversal'
    );

    expect(reversal).toBeNull();
    expect(reversalEvents).toHaveLength(0);
    expect(mockWarningLogger).toHaveBeenCalledWith(
      'Impact sale reversal requires manual follow-up because delivered sale mapping is missing',
      expect.objectContaining({
        affiliate_event_type: 'sale_reversal',
        stripe_charge_id: 'ch_unrecoverable_sale_mapping',
        dispute_id: 'dp_unrecoverable_sale_mapping',
      })
    );
  });

  it('dispatches a full Impact action rejection for a partial sale dispute', async () => {
    const { user } = await createDeliveredSaleEvent({ saleResponse: 'immediate' });
    const { dispatchQueuedAffiliateEvents, enqueueImpactSaleReversalForCharge } =
      await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_partial_dispute',
      amount: 9,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    const fetchMock = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          Status: 'QUEUED',
          QueuedUri: '/Advertisers/impact-account-sid/APISubmissions/A-partial-reversal',
        }),
        { status: 200 }
      )
    ) as jest.MockedFunction<typeof fetch>;
    global.fetch = fetchMock;

    const summary = await dispatchQueuedAffiliateEvents();
    const reversalEvent = (await getUserAffiliateEvents(user.id)).find(
      row => row.event_type === 'sale_reversal'
    );

    expect(summary.delivered).toBe(1);
    expect(reversalEvent?.delivery_state).toBe('delivered');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'DELETE' });
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain('ActionId=1000.2000.3000');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain('DispositionCode=REJECTED');
    expect(fetchMock.mock.calls[0]?.[1]?.body).not.toContain('Amount');
  });

  it('keeps queued sale reversal retryable when submission resolution is unconfigured', async () => {
    const { user } = await createDeliveredSaleEvent({ saleResponse: 'queued' });

    delete process.env.IMPACT_ACCOUNT_SID;
    delete process.env.IMPACT_AUTH_TOKEN;
    delete process.env.IMPACT_CAMPAIGN_ID;
    jest.resetModules();

    const { dispatchQueuedAffiliateEvents, enqueueImpactSaleReversalForCharge } =
      await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_unconfigured_resolution',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    const summary = await dispatchQueuedAffiliateEvents();
    const reversalEvent = (await getUserAffiliateEvents(user.id)).find(
      row => row.event_type === 'sale_reversal'
    );

    expect(summary.failed).toBe(0);
    expect(summary.retried).toBe(1);
    expect(reversalEvent?.delivery_state).toBe('queued');
    expect(reversalEvent?.attempt_count).toBe(1);
    expect(reversalEvent?.next_retry_at).not.toBeNull();
  });

  it('omits provider response bodies from permanent queued-sale reversal resolution logs', async () => {
    const { user } = await createDeliveredSaleEvent({ saleResponse: 'queued' });
    const { dispatchQueuedAffiliateEvents, enqueueImpactSaleReversalForCharge } =
      await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_resolution_fail',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    const sensitiveProviderBody = 'ClickId=queued-sale-click buyer@example.com auth=secret';
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        new Response(sensitiveProviderBody, { status: 400 })
      ) as jest.MockedFunction<typeof fetch>;

    const summary = await dispatchQueuedAffiliateEvents();
    const reversalEvent = (await getUserAffiliateEvents(user.id)).find(
      row => row.event_type === 'sale_reversal'
    );

    expect(summary.failed).toBe(1);
    expect(reversalEvent?.delivery_state).toBe('failed');
    expect(reversalEvent?.attempt_count).toBe(1);
    expect(mockErrorLogger).toHaveBeenCalledWith(
      'Affiliate event delivery failed permanently',
      expect.objectContaining({
        failure_kind: 'submission_failed',
        status_code: 400,
        error: undefined,
      })
    );
    expect(JSON.stringify(mockErrorLogger.mock.calls)).not.toContain(sensitiveProviderBody);
  });

  it('retries sale reversal on retryable upstream failure', async () => {
    const { user } = await createDeliveredSaleEvent({ saleResponse: 'immediate' });
    const { dispatchQueuedAffiliateEvents, enqueueImpactSaleReversalForCharge } =
      await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_retry',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response('retry later', { status: 503 })) as jest.MockedFunction<
      typeof fetch
    >;

    const summary = await dispatchQueuedAffiliateEvents();
    const reversalEvent = (await getUserAffiliateEvents(user.id)).find(
      row => row.event_type === 'sale_reversal'
    );

    expect(summary.retried).toBe(1);
    expect(reversalEvent?.delivery_state).toBe('queued');
    expect(reversalEvent?.attempt_count).toBe(1);
    expect(reversalEvent?.next_retry_at).not.toBeNull();
  });

  it('fails sale reversal permanently on client failure', async () => {
    const { user } = await createDeliveredSaleEvent({ saleResponse: 'immediate' });
    const { dispatchQueuedAffiliateEvents, enqueueImpactSaleReversalForCharge } =
      await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_fail',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    const sensitiveProviderBody = 'ClickId=reversal-click buyer@example.com auth=secret';
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        new Response(sensitiveProviderBody, { status: 400 })
      ) as jest.MockedFunction<typeof fetch>;

    const summary = await dispatchQueuedAffiliateEvents();
    const reversalEvent = (await getUserAffiliateEvents(user.id)).find(
      row => row.event_type === 'sale_reversal'
    );

    expect(summary.failed).toBe(1);
    expect(reversalEvent?.delivery_state).toBe('failed');
    expect(reversalEvent?.attempt_count).toBe(1);
    expect(mockErrorLogger).toHaveBeenCalledWith(
      'Affiliate event delivery failed permanently',
      expect.objectContaining({
        failure_kind: 'http_4xx',
        status_code: 400,
        error: undefined,
      })
    );
    expect(JSON.stringify(mockErrorLogger.mock.calls)).not.toContain(sensitiveProviderBody);
  });

  it('fails blocked sale reversal when parent sale fails permanently', async () => {
    const { user, saleEvent } = await createQueuedSaleEvent();
    const { dispatchQueuedAffiliateEvents, enqueueImpactSaleReversalForCharge } =
      await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_parent_failed',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });

    await db
      .update(user_affiliate_events)
      .set({
        delivery_state: 'failed',
      })
      .where(eq(user_affiliate_events.id, saleEvent.id));

    const summary = await dispatchQueuedAffiliateEvents();
    const reversalEvent = (await getUserAffiliateEvents(user.id)).find(
      row => row.event_type === 'sale_reversal'
    );

    expect(summary.failed).toBe(1);
    expect(reversalEvent?.delivery_state).toBe('failed');
    expect(reversalEvent?.attempt_count).toBe(1);
  });

  it('dedupes duplicate disputes for same stripe charge', async () => {
    const { user } = await createDeliveredSaleEvent({ saleResponse: 'immediate' });
    const { enqueueImpactSaleReversalForCharge } = await import('@/lib/impact/affiliate-events');

    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_first',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });
    await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_second',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:01:00.000Z'),
    });

    const reversalEvents = (await getUserAffiliateEvents(user.id)).filter(
      row => row.event_type === 'sale_reversal'
    );

    expect(reversalEvents).toHaveLength(1);
    expect(reversalEvents[0]?.dedupe_key).toBe('affiliate:impact:sale_reversal:ch_sale_test_123');
  });

  it('persists dispute when sale row is missing and materializes reversal once sale appears', async () => {
    const { enqueueImpactSaleReversalForCharge, dispatchQueuedAffiliateEvents } =
      await import('@/lib/impact/affiliate-events');

    // Dispute arrives before invoice.paid has recorded the sale row.
    const deferredResult = await enqueueImpactSaleReversalForCharge({
      stripeChargeId: 'ch_sale_test_123',
      disputeId: 'dp_before_sale',
      amount: 29,
      currency: 'usd',
      eventDate: new Date('2026-04-10T10:00:00.000Z'),
    });
    expect(deferredResult).toBeNull();

    const pendingBefore = await db.select().from(pending_impact_sale_reversals);
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0]).toMatchObject({
      stripe_charge_id: 'ch_sale_test_123',
      dispute_id: 'dp_before_sale',
    });

    // Sale row arrives after the dispute was persisted.
    const { user } = await createDeliveredSaleEvent({ saleResponse: 'immediate' });

    // Reconciler on next dispatch materializes the pending dispute into a sale_reversal event
    // attached to the now-existing sale row, and removes the pending placeholder.
    await dispatchQueuedAffiliateEvents();

    const pendingAfter = await db.select().from(pending_impact_sale_reversals);
    expect(pendingAfter).toHaveLength(0);

    const reversalEvents = (await getUserAffiliateEvents(user.id)).filter(
      row => row.event_type === 'sale_reversal'
    );
    expect(reversalEvents).toHaveLength(1);
    expect(reversalEvents[0]).toMatchObject({
      stripe_charge_id: 'ch_sale_test_123',
      payload_json: expect.objectContaining({ disputeId: 'dp_before_sale' }),
    });
  });

  it('prunes pending sale reversals older than the reconciliation TTL', async () => {
    const { dispatchQueuedAffiliateEvents } = await import('@/lib/impact/affiliate-events');

    await db.insert(pending_impact_sale_reversals).values({
      stripe_charge_id: 'ch_expired_pending',
      dispute_id: 'dp_expired_pending',
      amount: 29,
      currency: 'usd',
      event_date: new Date('2026-01-01T10:00:00.000Z').toISOString(),
      created_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    await dispatchQueuedAffiliateEvents();

    const pendingAfter = await db.select().from(pending_impact_sale_reversals);
    expect(pendingAfter).toHaveLength(0);
  });

  it('gates pending sale reversal retries by exponential backoff while attempting fresh rows', async () => {
    const { dispatchQueuedAffiliateEvents } = await import('@/lib/impact/affiliate-events');
    const recentAttemptAt = new Date(Date.now() - 10 * 1000).toISOString();

    await db.insert(pending_impact_sale_reversals).values([
      {
        stripe_charge_id: 'ch_recent_attempt',
        dispute_id: 'dp_recent_attempt',
        amount: 29,
        currency: 'usd',
        event_date: new Date('2026-04-10T10:00:00.000Z').toISOString(),
        attempt_count: 2,
        last_attempt_at: recentAttemptAt,
      },
      {
        stripe_charge_id: 'ch_fresh_pending',
        dispute_id: 'dp_fresh_pending',
        amount: 29,
        currency: 'usd',
        event_date: new Date('2026-04-10T10:00:00.000Z').toISOString(),
      },
      {
        stripe_charge_id: 'ch_backoff_elapsed',
        dispute_id: 'dp_backoff_elapsed',
        amount: 29,
        currency: 'usd',
        event_date: new Date('2026-04-10T10:00:01.000Z').toISOString(),
        attempt_count: 1,
        last_attempt_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      },
    ]);

    await dispatchQueuedAffiliateEvents();

    const pendingAfter = await db.select().from(pending_impact_sale_reversals);
    const byChargeId = new Map(pendingAfter.map(row => [row.stripe_charge_id, row]));

    const recentAttempt = byChargeId.get('ch_recent_attempt');
    expect(recentAttempt?.attempt_count).toBe(2);
    expect(Date.parse(recentAttempt?.last_attempt_at ?? '')).toBe(Date.parse(recentAttemptAt));
    expect(byChargeId.get('ch_fresh_pending')?.attempt_count).toBe(1);
    expect(byChargeId.get('ch_backoff_elapsed')?.attempt_count).toBe(2);

    const warnedChargeIds = mockWarnExceptInTest.mock.calls.map(
      ([, fields]) => (fields as { stripe_charge_id?: string } | undefined)?.stripe_charge_id
    );
    expect(warnedChargeIds).toEqual(
      expect.arrayContaining(['ch_fresh_pending', 'ch_backoff_elapsed'])
    );
    expect(warnedChargeIds).not.toContain('ch_recent_attempt');
    expect(mockWarningLogger).not.toHaveBeenCalledWith(
      'Pending Impact sale reversal still waiting for sale row',
      expect.anything()
    );
  });

  it('deletes pending placeholder when parent sale exists but reversal requires manual follow-up', async () => {
    const { user, saleEvent } = await createQueuedSaleEvent({
      stripeChargeId: 'ch_terminal_pending_mapping',
    });
    const { dispatchQueuedAffiliateEvents } = await import('@/lib/impact/affiliate-events');

    await db
      .update(user_affiliate_events)
      .set({
        delivery_state: 'delivered',
        claimed_at: new Date('2026-04-09T10:10:00.000Z').toISOString(),
        next_retry_at: null,
      })
      .where(eq(user_affiliate_events.id, saleEvent.id));

    await db.insert(pending_impact_sale_reversals).values({
      stripe_charge_id: 'ch_terminal_pending_mapping',
      dispute_id: 'dp_terminal_pending_mapping',
      amount: 29,
      currency: 'usd',
      event_date: new Date('2026-04-10T10:00:00.000Z').toISOString(),
    });

    await dispatchQueuedAffiliateEvents();

    const pendingAfter = await db.select().from(pending_impact_sale_reversals);
    expect(pendingAfter).toHaveLength(0);
    const reversalEvents = (await getUserAffiliateEvents(user.id)).filter(
      row => row.event_type === 'sale_reversal'
    );
    expect(reversalEvents).toHaveLength(0);
    expect(mockWarningLogger).toHaveBeenCalledWith(
      'Impact sale reversal requires manual follow-up because delivered sale mapping is missing',
      expect.objectContaining({
        stripe_charge_id: 'ch_terminal_pending_mapping',
        dispute_id: 'dp_terminal_pending_mapping',
      })
    );
  });
});
