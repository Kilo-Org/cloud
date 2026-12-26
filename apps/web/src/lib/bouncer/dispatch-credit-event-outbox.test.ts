/**
 * Integration tests for the Bouncer credit-event outbox cron drainer: the drainer runs against the
 * real test database and only the HTTP transport is stubbed, so the assertions observe the actual
 * row transitions (never a mocked-enqueue passthrough).
 */
import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';

import {
  deliverBouncerCreditEventNow,
  dispatchQueuedBouncerCreditEvents,
} from '@/lib/bouncer/dispatch-credit-event-outbox';
import {
  bouncerAccountId,
  deliverCreditEventWireBody,
} from '@kilocode/web-shared/lib/bouncer/client';
import {
  BOUNCER_ADMISSION_WAIT,
  BOUNCER_CREDIT_EVENT_OUTBOX_WAIT,
  primeBouncerAuth,
} from '@kilocode/web-shared/lib/bouncer/sts-auth';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { bouncer_credit_event_outbox, kilocode_users } from '@kilocode/db/schema';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';

jest.mock('@kilocode/web-shared/lib/bouncer/client', () => {
  const actual = jest.requireActual<{
    bouncerAccountId: (userId: string, organizationId?: string | null) => string;
  }>('@kilocode/web-shared/lib/bouncer/client');
  return {
    __esModule: true,
    ...actual,
    bouncerAccountId: jest.fn(actual.bouncerAccountId),
    deliverCreditEventWireBody: jest.fn(),
  };
});

jest.mock('@kilocode/web-shared/lib/bouncer/sts-auth', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/bouncer/sts-auth');
  return {
    __esModule: true,
    ...actual,
    primeBouncerAuth: jest.fn(),
  };
});

jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

const mockDeliver = jest.mocked(deliverCreditEventWireBody);
const mockBouncerAccountId = jest.mocked(bouncerAccountId);
const mockPrimeBouncerAuth = jest.mocked(primeBouncerAuth);

beforeEach(() => {
  mockBouncerAccountId.mockClear();
  mockPrimeBouncerAuth.mockClear();
});

type CapturedQuery = { text: string; params: unknown[] };

function capturePoolQueries() {
  const queries: CapturedQuery[] = [];
  const original = pool.query.bind(pool);
  const spy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
    const [config, values] = args;
    let text = '';
    let params: unknown[] = [];
    if (typeof config === 'string') {
      text = config;
      if (Array.isArray(values)) params = values;
    } else {
      const queryConfig = config as { text?: string; values?: unknown[] } | undefined;
      text = queryConfig?.text ?? '';
      params = Array.isArray(values) ? values : (queryConfig?.values ?? []);
    }
    queries.push({ text, params });
    return (original as unknown as (...a: unknown[]) => unknown)(...args);
  }) as unknown as typeof pool.query);
  return { queries, restore: () => spy.mockRestore() };
}

async function insertPending(
  overrides: Partial<typeof bouncer_credit_event_outbox.$inferInsert> = {}
) {
  const [row] = await db
    .insert(bouncer_credit_event_outbox)
    .values({
      event_id: randomUUID(),
      event_type: 'charge.failed',
      user_id: 'user-1',
      payload: { type: 'charge.failed', eventId: 'evt-1', userId: 'user-1' },
      ...overrides,
    })
    .returning();
  if (!row) throw new Error('Outbox fixture insert failed');
  return row;
}

describe('dispatchQueuedBouncerCreditEvents', () => {
  beforeEach(async () => {
    await db.delete(bouncer_credit_event_outbox).where(sql`true`);
    mockDeliver.mockReset();
  });

  afterAll(async () => {
    await db.delete(bouncer_credit_event_outbox).where(sql`true`);
  });

  it('marks a row delivered only on a real HTTP success', async () => {
    const row = await insertPending();
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.delivered).toBe(1);
    const [after] = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, row.id));
    expect(after?.status).toBe('delivered');
    expect(after?.delivered_at).not.toBeNull();
    expect(mockDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'charge.failed' }),
      undefined,
      BOUNCER_CREDIT_EVENT_OUTBOX_WAIT
    );
    expect(mockDeliver.mock.calls[0]?.[2]).toBe(BOUNCER_CREDIT_EVENT_OUTBOX_WAIT);
  });

  it('primes bouncer:usage.write before delivering on a cron pass', async () => {
    await insertPending();
    const order: string[] = [];
    mockPrimeBouncerAuth.mockImplementation(() => {
      order.push('prime');
    });
    mockDeliver.mockImplementation(async () => {
      order.push('deliver');
      return { delivered: true, status: 200 };
    });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.delivered).toBe(1);
    expect(mockPrimeBouncerAuth).toHaveBeenCalledWith('bouncer:usage.write');
    expect(order).toEqual(['prime', 'deliver']);
  });

  it('never marks a row delivered when the transport reports failure', async () => {
    const row = await insertPending();
    mockDeliver.mockResolvedValue({
      delivered: false,
      permanent: false,
      status: 503,
      error: 'http_503',
    });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.retried).toBe(1);
    const [after] = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, row.id));
    expect(after?.status).toBe('pending');
    expect(after?.attempts).toBe(1);
    expect(after?.next_attempt_at).not.toBeNull();
    expect(after?.last_error).toContain('http_503');
  });

  it('fails a row terminally on a permanent transport failure', async () => {
    const row = await insertPending();
    mockDeliver.mockResolvedValue({
      delivered: false,
      permanent: true,
      status: null,
      error: 'bouncer_not_configured',
    });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.failed).toBe(1);
    const [after] = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, row.id));
    expect(after?.status).toBe('failed');
    expect(after?.last_error).toBe('bouncer_not_configured');
  });

  it('drops a claimed row whose owner became soft-deleted, without delivering', async () => {
    const user = await insertTestUser({ blocked_reason: createSoftDeletedBlockedReason() });
    const row = await insertPending({
      user_id: user.id,
      payload: { type: 'charge.failed', eventId: 'evt-deleted-owner', userId: user.id },
    });
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.failed).toBe(1);
    expect(mockDeliver).not.toHaveBeenCalled();
    const rows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, row.id));
    expect(rows).toHaveLength(0);
  });

  it('fails a row with an unvalidatable payload without calling the transport', async () => {
    const row = await insertPending({ payload: { not: 'a credit event' } });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.failed).toBe(1);
    expect(mockDeliver).not.toHaveBeenCalled();
    const [after] = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, row.id));
    expect(after?.status).toBe('failed');
    expect(after?.last_error).toBe('invalid_payload');
  });

  it('reclaims a stale sending claim before draining', async () => {
    const row = await insertPending({
      status: 'sending',
      claimed_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    });
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.reclaimed).toBe(1);
    const [after] = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, row.id));
    expect(after?.status).toBe('delivered');
  });

  it('respects the claim limit', async () => {
    await insertPending();
    await insertPending();
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 1 });

    expect(summary.claimed).toBe(1);
    const pending = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.status, 'pending'));
    expect(pending).toHaveLength(1);
  });

  it('dispatches distinct payers concurrently up to the default bound', async () => {
    for (let index = 0; index < 7; index += 1) {
      const userId = `payer-${index}`;
      await insertPending({
        event_id: `concurrent-${index}`,
        user_id: userId,
        payload: { type: 'charge.failed', eventId: `concurrent-${index}`, userId },
      });
    }

    let active = 0;
    let peak = 0;
    let released = false;
    const waiters: Array<() => void> = [];
    let resolveReached!: () => void;
    const reached = new Promise<void>(resolve => {
      resolveReached = resolve;
    });
    mockDeliver.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      if (peak >= 5) resolveReached();
      if (!released) {
        await new Promise<void>(resolve => waiters.push(resolve));
      }
      active -= 1;
      return { delivered: true, status: 200 };
    });
    const release = () => {
      released = true;
      while (waiters.length > 0) waiters.shift()?.();
    };

    const dispatch = dispatchQueuedBouncerCreditEvents({ limit: 10 });
    let timer: NodeJS.Timeout | undefined;
    let reachedError: unknown;
    try {
      await Promise.race([
        reached,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('expected concurrent deliveries')), 2000);
        }),
      ]);
    } catch (error) {
      reachedError = error;
    } finally {
      if (timer) clearTimeout(timer);
      release();
    }

    // Always drain before asserting so a serial mutation cannot leave writes running for later
    // tests after the timeout rejects.
    const summary = await dispatch;
    if (reachedError) throw reachedError;
    expect(peak).toBe(5);
    expect(summary.delivered).toBe(7);
  });

  it('keeps each payer lane sequential and oldest-first while dispatching lanes concurrently', async () => {
    await insertPending({
      event_id: 'user-old',
      user_id: 'payer-user',
      created_at: '2024-01-01T00:00:00.000Z',
      payload: { type: 'charge.failed', eventId: 'user-old', userId: 'payer-user' },
    });
    await insertPending({
      event_id: 'user-new',
      user_id: 'payer-user',
      created_at: '2024-01-02T00:00:00.000Z',
      payload: { type: 'charge.failed', eventId: 'user-new', userId: 'payer-user' },
    });
    await insertPending({
      event_id: 'org-old',
      user_id: 'org-member-1',
      created_at: '2024-01-01T00:00:03.000Z',
      payload: {
        type: 'charge.failed',
        eventId: 'org-old',
        userId: 'org-member-1',
        orgId: 'org-shared',
      },
    });
    await insertPending({
      event_id: 'org-new',
      user_id: 'org-member-2',
      created_at: '2024-01-04T00:00:00.000Z',
      payload: {
        type: 'charge.failed',
        eventId: 'org-new',
        userId: 'org-member-2',
        orgId: 'org-shared',
      },
    });

    const orderByPayer = new Map<string, string[]>();
    const activeByPayer = new Map<string, number>();
    const peakByPayer = new Map<string, number>();
    mockDeliver.mockImplementation(async rawBody => {
      const body = rawBody as { eventId?: string; userId?: string; orgId?: string };
      const payer = bouncerAccountId(body.userId ?? '', body.orgId);
      const order = orderByPayer.get(payer) ?? [];
      order.push(String(body.eventId));
      orderByPayer.set(payer, order);
      const active = (activeByPayer.get(payer) ?? 0) + 1;
      activeByPayer.set(payer, active);
      peakByPayer.set(payer, Math.max(peakByPayer.get(payer) ?? 0, active));
      await new Promise(resolve => setTimeout(resolve, 10));
      activeByPayer.set(payer, active - 1);
      return { delivered: true, status: 200 };
    });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.delivered).toBe(4);
    expect(orderByPayer.get('user:payer-user')).toEqual(['user-old', 'user-new']);
    expect(orderByPayer.get('org:org-shared')).toEqual(['org-old', 'org-new']);
    expect(peakByPayer.get('user:payer-user')).toBe(1);
    expect(peakByPayer.get('org:org-shared')).toBe(1);
  });

  it('derives payer lanes through the shared bouncerAccountId helper', async () => {
    await insertPending({
      event_id: 'helper-user',
      user_id: 'payer-user',
      payload: { type: 'charge.failed', eventId: 'helper-user', userId: 'payer-user' },
    });
    await insertPending({
      event_id: 'helper-org',
      user_id: 'payer-member',
      payload: {
        type: 'charge.failed',
        eventId: 'helper-org',
        userId: 'payer-member',
        orgId: 'org-shared',
      },
    });
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.delivered).toBe(2);
    expect(mockBouncerAccountId).toHaveBeenCalledWith('payer-user', undefined);
    expect(mockBouncerAccountId).toHaveBeenCalledWith('payer-member', 'org-shared');
  });

  it('orders sub-millisecond same-payer rows by full timestamp precision before the ID tie-breaker', async () => {
    await insertPending({
      id: '00000000-0000-4000-8000-000000000002',
      event_id: 'micros-old',
      user_id: 'payer-micros',
      created_at: '2024-01-01T00:00:00.000100Z',
      payload: { type: 'charge.failed', eventId: 'micros-old', userId: 'payer-micros' },
    });
    await insertPending({
      id: '00000000-0000-4000-8000-000000000001',
      event_id: 'micros-new',
      user_id: 'payer-micros',
      created_at: '2024-01-01T00:00:00.000900Z',
      payload: { type: 'charge.failed', eventId: 'micros-new', userId: 'payer-micros' },
    });

    const delivered: string[] = [];
    mockDeliver.mockImplementation(async rawBody => {
      const body = rawBody as { eventId?: string };
      delivered.push(String(body.eventId));
      return { delivered: true, status: 200 };
    });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.delivered).toBe(2);
    expect(delivered).toEqual(['micros-old', 'micros-new']);
  });

  it('filters soft-deleted owners across a claimed batch without dropping active owners', async () => {
    const deletedUser = await insertTestUser({ blocked_reason: createSoftDeletedBlockedReason() });
    const activeUser = await insertTestUser();
    const deletedRow = await insertPending({
      event_id: 'batch-deleted',
      user_id: deletedUser.id,
      payload: { type: 'charge.failed', eventId: 'batch-deleted', userId: deletedUser.id },
    });
    await insertPending({
      event_id: 'batch-active',
      user_id: activeUser.id,
      payload: { type: 'charge.failed', eventId: 'batch-active', userId: activeUser.id },
    });
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });

    expect(summary.delivered).toBe(1);
    expect(summary.failed).toBe(1);
    expect(mockDeliver).toHaveBeenCalledTimes(1);
    expect(mockDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: 'batch-active' }),
      undefined,
      BOUNCER_CREDIT_EVENT_OUTBOX_WAIT
    );
    const deletedRows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, deletedRow.id));
    expect(deletedRows).toHaveLength(0);
  });

  it('prefetches only first-wave owners and rechecks deferred lanes individually', async () => {
    for (let index = 0; index < 10; index += 1) {
      const userId = `owner-batch-${index}`;
      await insertPending({
        event_id: `owner-batch-${index}`,
        user_id: userId,
        payload: { type: 'charge.failed', eventId: `owner-batch-${index}`, userId },
      });
    }
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    const capture = capturePoolQueries();
    let summary: Awaited<ReturnType<typeof dispatchQueuedBouncerCreditEvents>>;
    try {
      summary = await dispatchQueuedBouncerCreditEvents({ limit: 10 });
    } finally {
      capture.restore();
    }

    expect(summary.delivered).toBe(10);
    const ownerQueries = capture.queries.filter(query =>
      query.text.includes('from "kilocode_users"')
    );
    const batchedLookups = ownerQueries.filter(query => query.text.includes(' in ('));
    const freshnessRechecks = ownerQueries.filter(query => query.text.includes(' = '));
    // One coalesced snapshot lookup for the 5 first-wave owners, plus 5 per-row freshness rechecks
    // for the lanes that waited for a worker.
    expect(batchedLookups).toHaveLength(1);
    expect(batchedLookups[0]?.params).toHaveLength(5);
    expect(freshnessRechecks).toHaveLength(5);
    expect(ownerQueries).toHaveLength(6);
  });

  it('stops starting rows once the wall-clock budget is exhausted', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const first = await insertPending({
        event_id: 'budget-1',
        user_id: 'budget-payer',
        payload: { type: 'charge.failed', eventId: 'budget-1', userId: 'budget-payer' },
      });
      const second = await insertPending({
        event_id: 'budget-2',
        user_id: 'budget-payer',
        payload: { type: 'charge.failed', eventId: 'budget-2', userId: 'budget-payer' },
      });
      mockDeliver.mockImplementation(async () => {
        now += 100;
        return { delivered: true, status: 200 };
      });

      const summary = await dispatchQueuedBouncerCreditEvents({ limit: 10, budgetMs: 50 });

      expect(summary.claimed).toBe(2);
      expect(summary.delivered).toBe(1);
      expect(mockDeliver).toHaveBeenCalledTimes(1);
      const [firstAfter] = await db
        .select()
        .from(bouncer_credit_event_outbox)
        .where(eq(bouncer_credit_event_outbox.id, first.id));
      const [secondAfter] = await db
        .select()
        .from(bouncer_credit_event_outbox)
        .where(eq(bouncer_credit_event_outbox.id, second.id));
      expect(firstAfter?.status).toBe('delivered');
      expect(secondAfter?.status).toBe('sending');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rechecks the owner before sending a deferred row in the same payer lane', async () => {
    const user = await insertTestUser();
    const firstRow = await insertPending({
      event_id: 'fresh-old',
      user_id: user.id,
      created_at: '2024-01-01T00:00:00.000Z',
      payload: { type: 'charge.failed', eventId: 'fresh-old', userId: user.id },
    });
    const secondRow = await insertPending({
      event_id: 'fresh-new',
      user_id: user.id,
      created_at: '2024-01-02T00:00:00.000Z',
      payload: { type: 'charge.failed', eventId: 'fresh-new', userId: user.id },
    });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    mockDeliver.mockImplementation(async rawBody => {
      const body = rawBody as { eventId?: string };
      if (body.eventId === 'fresh-old') {
        markStarted();
        await firstGate;
      }
      return { delivered: true, status: 200 };
    });

    const dispatch = dispatchQueuedBouncerCreditEvents({ limit: 10 });
    await started;
    await db
      .update(kilocode_users)
      .set({ blocked_reason: createSoftDeletedBlockedReason() })
      .where(eq(kilocode_users.id, user.id));
    releaseFirst();

    const summary = await dispatch;

    expect(mockDeliver).toHaveBeenCalledTimes(1);
    expect(mockDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: 'fresh-old' }),
      undefined,
      BOUNCER_CREDIT_EVENT_OUTBOX_WAIT
    );
    expect(summary.delivered).toBe(1);
    expect(summary.failed).toBe(1);
    const [firstAfter] = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, firstRow.id));
    expect(firstAfter?.status).toBe('delivered');
    const secondRows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, secondRow.id));
    expect(secondRows).toHaveLength(0);
  });

  it('rechecks the owner of a payer lane that waited for a worker', async () => {
    const firstUser = await insertTestUser();
    const waitingUser = await insertTestUser();
    await insertPending({
      event_id: 'lane-first',
      user_id: firstUser.id,
      created_at: '2024-01-01T00:00:00.000Z',
      payload: { type: 'charge.failed', eventId: 'lane-first', userId: firstUser.id },
    });
    const waitingRow = await insertPending({
      event_id: 'lane-waiting',
      user_id: waitingUser.id,
      created_at: '2024-01-02T00:00:00.000Z',
      payload: { type: 'charge.failed', eventId: 'lane-waiting', userId: waitingUser.id },
    });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    mockDeliver.mockImplementation(async rawBody => {
      const body = rawBody as { eventId?: string };
      if (body.eventId === 'lane-first') {
        markStarted();
        await firstGate;
      }
      return { delivered: true, status: 200 };
    });

    const dispatch = dispatchQueuedBouncerCreditEvents({ limit: 10, concurrency: 1 });
    await started;
    await db
      .update(kilocode_users)
      .set({ blocked_reason: createSoftDeletedBlockedReason() })
      .where(eq(kilocode_users.id, waitingUser.id));
    releaseFirst();

    const summary = await dispatch;

    expect(mockDeliver).toHaveBeenCalledTimes(1);
    expect(mockDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: 'lane-first' }),
      undefined,
      BOUNCER_CREDIT_EVENT_OUTBOX_WAIT
    );
    expect(summary.delivered).toBe(1);
    expect(summary.failed).toBe(1);
    const waitingRows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.id, waitingRow.id));
    expect(waitingRows).toHaveLength(0);
  });

  it('keeps a payer stopped across claim batches after an unexpected dispatch error', async () => {
    const stoppedUser = await insertTestUser();
    const unrelatedUser = await insertTestUser();
    await insertPending({
      event_id: 'purge-delivered',
      status: 'delivered',
      delivered_at: '2020-01-01T00:00:00.000Z',
    });
    await insertPending({
      event_id: 'purge-failed',
      status: 'failed',
      created_at: '2020-01-01T00:00:00.000Z',
    });
    await insertPending({
      event_id: 'unrelated',
      user_id: unrelatedUser.id,
      created_at: '2023-12-31T23:59:59.000Z',
      payload: { type: 'charge.failed', eventId: 'unrelated', userId: unrelatedUser.id },
    });
    for (let index = 1; index <= 11; index += 1) {
      const eventId = `stopped-${index}`;
      await insertPending({
        event_id: eventId,
        user_id: stoppedUser.id,
        created_at: `2024-01-${String(index).padStart(2, '0')}T00:00:00.000Z`,
        payload: { type: 'charge.failed', eventId, userId: stoppedUser.id },
      });
    }

    mockDeliver.mockImplementation(async rawBody => {
      const body = rawBody as { eventId?: string };
      if (body.eventId?.startsWith('stopped-')) {
        throw new Error('transport exploded');
      }
      return { delivered: true, status: 200 };
    });

    const summary = await dispatchQueuedBouncerCreditEvents({ limit: 12 });

    expect(summary.claimed).toBe(12);
    expect(summary.delivered).toBe(1);
    expect(summary.deliveredPurged).toBe(1);
    expect(summary.failedPurged).toBe(1);
    expect(mockDeliver).toHaveBeenCalledTimes(2);
    expect(mockDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: 'unrelated' }),
      undefined,
      BOUNCER_CREDIT_EVENT_OUTBOX_WAIT
    );
    const stoppedRows = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.user_id, stoppedUser.id));
    expect(stoppedRows).toHaveLength(11);
    expect(stoppedRows.every(row => row.status === 'sending')).toBe(true);
  });

  it('falls back to a valid worker count when concurrency is not finite', async () => {
    await insertPending({ event_id: 'nan-1' });
    await insertPending({ event_id: 'nan-2' });
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    const summary = await dispatchQueuedBouncerCreditEvents({
      limit: 10,
      concurrency: Number.NaN,
    });

    expect(summary.delivered).toBe(2);
    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.status === 'delivered')).toBe(true);
  });
});

describe('deliverBouncerCreditEventNow', () => {
  beforeEach(async () => {
    await db.delete(bouncer_credit_event_outbox).where(sql`true`);
    mockDeliver.mockReset();
  });

  afterAll(async () => {
    await db.delete(bouncer_credit_event_outbox).where(sql`true`);
  });

  async function rowFor(eventId: string) {
    const [row] = await db
      .select()
      .from(bouncer_credit_event_outbox)
      .where(eq(bouncer_credit_event_outbox.event_id, eventId));
    return row;
  }

  it('claims and delivers the row for the event id', async () => {
    await insertPending({ event_id: 'charge:ch_immediate' });
    mockDeliver.mockResolvedValue({ delivered: true, status: 200 });

    await expect(deliverBouncerCreditEventNow('charge:ch_immediate')).resolves.toBe(true);

    expect(mockDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'charge.failed' }),
      undefined,
      BOUNCER_ADMISSION_WAIT
    );
    expect((await rowFor('charge:ch_immediate'))?.status).toBe('delivered');
  });

  it('leaves a failed delivery to the cron drainer', async () => {
    await insertPending({ event_id: 'charge:ch_retry' });
    mockDeliver.mockResolvedValue({
      delivered: false,
      permanent: false,
      status: 503,
      error: 'http_503',
    });

    await expect(deliverBouncerCreditEventNow('charge:ch_retry')).resolves.toBe(false);

    const row = await rowFor('charge:ch_retry');
    expect(row?.status).toBe('pending');
    expect(row?.attempts).toBe(1);
  });

  it('reports no delivery for a row the cron drainer holds', async () => {
    await insertPending({
      event_id: 'charge:ch_claimed',
      status: 'sending',
      claimed_at: new Date().toISOString(),
    });

    await expect(deliverBouncerCreditEventNow('charge:ch_claimed')).resolves.toBe(false);
    expect(mockDeliver).not.toHaveBeenCalled();
  });
});
