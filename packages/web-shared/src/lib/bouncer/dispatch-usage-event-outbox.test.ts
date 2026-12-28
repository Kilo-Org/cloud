/**
 * Integration tests for the Bouncer usage-event outbox delivery: it runs against the real test
 * database and only the HTTP transport is stubbed, so the assertions observe real row transitions.
 */
import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';

import {
  deliverBouncerUsageEventNow,
  dispatchQueuedBouncerUsageEvents,
} from '@kilocode/web-shared/lib/bouncer/dispatch-usage-event-outbox';
import { deliverUsageEventWireBody } from '@kilocode/web-shared/lib/bouncer/client';
import { primeBouncerAuth } from '@kilocode/web-shared/lib/bouncer/sts-auth';
import {
  dispatchDurableOutboxRow,
  type DurableOutboxConfig,
} from '@kilocode/web-shared/lib/bouncer/outbox-dispatch';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { bouncer_usage_event_outbox, kilocode_users } from '@kilocode/db/schema';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';

jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  __esModule: true,
  deliverUsageEventWireBody: jest.fn(),
}));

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

const mockDeliver = jest.mocked(deliverUsageEventWireBody);
const mockPrimeBouncerAuth = jest.mocked(primeBouncerAuth);

type CapturedQuery = { text: string; params: unknown[] };

function captureQueries(onQuery?: (text: string) => void) {
  const queries: CapturedQuery[] = [];
  const original = pool.query.bind(pool);
  const spy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
    const result = (original as unknown as (...a: unknown[]) => unknown)(...args);
    const config = args[0];
    const text = typeof config === 'string' ? config : ((config as { text?: string })?.text ?? '');
    queries.push({ text, params: [] });
    onQuery?.(text);
    return result;
  }) as unknown as typeof pool.query);
  return { queries, restore: () => spy.mockRestore() };
}

async function insertPending(userId: string, requestId: string = randomUUID()) {
  await db.insert(bouncer_usage_event_outbox).values({
    request_id: requestId,
    user_id: userId,
    payload: { requestId, accountId: `user:${userId}`, inputTokens: 1, outputTokens: 1 },
  });
  return requestId;
}

async function rowFor(requestId: string) {
  const [row] = await db
    .select()
    .from(bouncer_usage_event_outbox)
    .where(eq(bouncer_usage_event_outbox.request_id, requestId));
  return row;
}

describe('bouncer usage-event outbox delivery', () => {
  beforeEach(async () => {
    await db.delete(bouncer_usage_event_outbox).where(sql`true`);
    mockDeliver.mockReset();
    mockPrimeBouncerAuth.mockReset();
  });

  afterAll(async () => {
    await db.delete(bouncer_usage_event_outbox).where(sql`true`);
  });

  it('delivers the enqueued row immediately and reports it as queued', async () => {
    const user = await insertTestUser();
    const requestId = await insertPending(user.id);
    mockDeliver.mockResolvedValue({ delivered: true, status: 204 });

    await expect(deliverBouncerUsageEventNow(requestId)).resolves.toBe(true);

    expect((await rowFor(requestId))?.status).toBe('delivered');
    expect(mockDeliver).toHaveBeenCalledWith(expect.objectContaining({ requestId }));
  });

  it('primes bouncer:usage.write once before delivering on a cron pass', async () => {
    const user = await insertTestUser();
    await insertPending(user.id, 'req-prime-before-deliver');
    const order: string[] = [];
    mockPrimeBouncerAuth.mockImplementation(() => {
      order.push('prime');
    });
    mockDeliver.mockImplementation(async () => {
      order.push('deliver');
      return { delivered: true, status: 204 };
    });

    const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10 });

    expect(summary.delivered).toBe(1);
    expect(mockPrimeBouncerAuth).toHaveBeenCalledTimes(1);
    expect(mockPrimeBouncerAuth).toHaveBeenCalledWith('bouncer:usage.write');
    expect(order).toEqual(['prime', 'deliver']);
  });

  it('reports no row so the caller falls back to the best-effort send', async () => {
    await expect(deliverBouncerUsageEventNow('req-never-enqueued')).resolves.toBe(false);
    expect(mockDeliver).not.toHaveBeenCalled();
  });

  it('reports a failed row as not deliverable so the caller falls back', async () => {
    const user = await insertTestUser();
    const requestId = await insertPending(user.id);
    await db
      .update(bouncer_usage_event_outbox)
      .set({ status: 'failed' })
      .where(eq(bouncer_usage_event_outbox.request_id, requestId));

    await expect(deliverBouncerUsageEventNow(requestId)).resolves.toBe(false);
    expect(mockDeliver).not.toHaveBeenCalled();
  });

  it('reports a row the drainer holds as owned by the outbox', async () => {
    const user = await insertTestUser();
    const requestId = await insertPending(user.id);
    await db
      .update(bouncer_usage_event_outbox)
      .set({ status: 'sending', claimed_at: new Date().toISOString() })
      .where(eq(bouncer_usage_event_outbox.request_id, requestId));

    await expect(deliverBouncerUsageEventNow(requestId)).resolves.toBe(true);
    expect(mockDeliver).not.toHaveBeenCalled();
  });

  it('leaves a failed immediate delivery to the cron drainer, which retries it', async () => {
    const user = await insertTestUser();
    const requestId = await insertPending(user.id);
    mockDeliver.mockResolvedValueOnce({
      delivered: false,
      permanent: false,
      status: 503,
      error: 'http_503',
    });

    await expect(deliverBouncerUsageEventNow(requestId)).resolves.toBe(true);
    const retried = await rowFor(requestId);
    expect(retried?.status).toBe('pending');
    expect(retried?.attempts).toBe(1);

    // Make the backoff due, as the next cron pass after the delay would see it.
    await db
      .update(bouncer_usage_event_outbox)
      .set({ next_attempt_at: null })
      .where(eq(bouncer_usage_event_outbox.request_id, requestId));
    mockDeliver.mockResolvedValueOnce({ delivered: true, status: 204 });

    const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10 });

    expect(summary.delivered).toBe(1);
    expect((await rowFor(requestId))?.status).toBe('delivered');
  });

  it('rechecks a deferred row owner before dispatch so a mid-pass soft delete suppresses the send', async () => {
    const firstUser = await insertTestUser();
    const laterUser = await insertTestUser();
    await insertPending(firstUser.id, 'req-fresh-owner-first');
    await insertPending(laterUser.id, 'req-fresh-owner-later');

    mockDeliver
      .mockImplementationOnce(async body => {
        const otherUser = body.requestId === 'req-fresh-owner-first' ? laterUser : firstUser;
        await db
          .update(kilocode_users)
          .set({ blocked_reason: createSoftDeletedBlockedReason() })
          .where(eq(kilocode_users.id, otherUser.id));
        return { delivered: true, status: 204 };
      })
      .mockResolvedValue({ delivered: true, status: 204 });

    // One worker defers the second lane, so only the first row can use the owner snapshot.
    const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10, concurrency: 1 });

    expect(summary.delivered).toBe(1);
    expect(summary.failed).toBe(1);
    expect(mockDeliver).toHaveBeenCalledTimes(1);
    const remaining = (
      await Promise.all([rowFor('req-fresh-owner-first'), rowFor('req-fresh-owner-later')])
    ).filter(row => row !== undefined);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.status).toBe('delivered');
  });

  it('drops soft-deleted owners while delivering active and absent owners', async () => {
    const deletedUser = await insertTestUser({ blocked_reason: createSoftDeletedBlockedReason() });
    const activeUser = await insertTestUser();
    const absentUserId = randomUUID();
    const deletedRequest = await insertPending(deletedUser.id, 'req-deleted-owner');
    await insertPending(activeUser.id, 'req-active-owner');
    await insertPending(absentUserId, 'req-absent-owner');
    mockDeliver.mockResolvedValue({ delivered: true, status: 204 });

    const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10 });

    expect(summary.delivered).toBe(2);
    expect(summary.failed).toBe(1);
    expect(mockDeliver).toHaveBeenCalledTimes(2);
    expect(await rowFor(deletedRequest)).toBeUndefined();
    expect((await rowFor('req-active-owner'))?.status).toBe('delivered');
    expect((await rowFor('req-absent-owner'))?.status).toBe('delivered');
  });

  it.each([undefined, Number.POSITIVE_INFINITY, 0])(
    'prefetches owners once and dispatches concurrently with concurrency=%p',
    async concurrency => {
      const users = await Promise.all([insertTestUser(), insertTestUser(), insertTestUser()]);
      for (const [index, user] of users.entries()) {
        await insertPending(user.id, `req-concurrent-${index}`);
      }
      let active = 0;
      let maxActive = 0;
      mockDeliver.mockImplementation(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setImmediate(resolve));
        active -= 1;
        return { delivered: true, status: 204 };
      });

      const { queries, restore } = captureQueries();
      try {
        const summary = await dispatchQueuedBouncerUsageEvents({
          limit: 10,
          ...(concurrency === undefined ? {} : { concurrency }),
        });

        expect(summary.delivered).toBe(3);
        expect(maxActive).toBe(3);
        expect(queries.filter(query => query.text.includes('from "kilocode_users"'))).toHaveLength(
          1
        );
      } finally {
        restore();
      }
    }
  );

  it('skips owner lookups when the budget is exhausted before dispatching a claimed batch', async () => {
    for (let index = 0; index < 3; index += 1) {
      await insertPending(`owner-budget-${index}`, `req-owner-budget-${index}`);
    }
    mockDeliver.mockResolvedValue({ delivered: true, status: 204 });

    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const { queries, restore } = captureQueries(text => {
      if (text.includes('"next_attempt_at"') && text.includes("'pending'")) now += 1_000;
    });
    try {
      const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10, budgetMs: 50 });

      expect(summary.claimed).toBe(3);
      expect(summary.delivered).toBe(0);
      expect(mockDeliver).not.toHaveBeenCalled();
      expect(queries.filter(query => query.text.includes('from "kilocode_users"'))).toHaveLength(0);
    } finally {
      restore();
      nowSpy.mockRestore();
    }
  });
});

describe('shared durable outbox dispatch', () => {
  it('fails a claimed row terminally on a permanent transport failure without retrying it', async () => {
    const row = {
      id: '00000000-0000-4000-8000-000000000001',
      user_id: 'user-1',
      status: 'sending',
      attempts: 0,
      claimed_at: '2026-01-01T00:00:00.000Z',
      payload: { requestId: 'req-1' },
    };
    const failedInputs: Array<{ id: string; claimedAt: string; error?: string | null }> = [];
    let retryCalls = 0;
    let deliveredCalls = 0;
    const markFailed = async (
      _database: unknown,
      input: { id: string; claimedAt: string; error?: string | null }
    ) => {
      failedInputs.push(input);
      return { ...row, status: 'failed' };
    };
    const markRetry = async () => {
      retryCalls += 1;
      return null;
    };
    const markDelivered = async () => {
      deliveredCalls += 1;
      return null;
    };
    const config: DurableOutboxConfig<typeof row, typeof row.payload> = {
      operations: {
        reclaimStale: async () => [],
        claimDue: async () => [],
        markDelivered,
        markFailed,
        markRetry,
        deleteClaimed: async () => false,
        purgeExpired: async () => ({ deliveredPurged: 0, failedPurged: 0 }),
      },
      parsePayload: () => row.payload,
      deliver: async () => ({
        delivered: false,
        permanent: true,
        status: null,
        error: 'bouncer_not_configured',
      }),
      eventName: 'usage-event',
      logFields: () => ({}),
      logWarning: () => {},
      logError: () => {},
      logRetryFailure: () => {},
    };

    const outcome = await dispatchDurableOutboxRow(row, 'cron', config, new Map());

    expect(outcome).toBe('failed');
    expect(failedInputs).toEqual([
      { id: row.id, claimedAt: row.claimed_at, error: 'bouncer_not_configured' },
    ]);
    expect(retryCalls).toBe(0);
    expect(deliveredCalls).toBe(0);
  });
});
