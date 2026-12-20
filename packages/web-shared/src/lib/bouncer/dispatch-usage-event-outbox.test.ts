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
import {
  dispatchDurableOutboxRow,
  type DurableOutboxConfig,
} from '@kilocode/web-shared/lib/bouncer/outbox-dispatch';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { bouncer_usage_event_outbox } from '@kilocode/db/schema';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';

jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  __esModule: true,
  deliverUsageEventWireBody: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

const mockDeliver = jest.mocked(deliverUsageEventWireBody);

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

  it('batches owner blocked-state lookups across a claimed batch', async () => {
    for (let index = 0; index < 10; index += 1) {
      await insertPending(`owner-batch-${index}`, `req-owner-batch-${index}`);
    }
    mockDeliver.mockResolvedValue({ delivered: true, status: 204 });

    const capture = capturePoolQueries();
    let summary: Awaited<ReturnType<typeof dispatchQueuedBouncerUsageEvents>>;
    try {
      summary = await dispatchQueuedBouncerUsageEvents({ limit: 10 });
    } finally {
      capture.restore();
    }

    expect(summary.delivered).toBe(10);
    const ownerQueries = capture.queries.filter(query =>
      query.text.includes('from "kilocode_users"')
    );
    expect(ownerQueries).toHaveLength(1);
    expect(ownerQueries[0]?.text).toContain(' in (');
    expect(ownerQueries[0]?.params).toHaveLength(10);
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

  it('skips the owner prefetch when the budget is exhausted before dispatching a claimed batch', async () => {
    for (let index = 0; index < 3; index += 1) {
      await insertPending(`owner-budget-${index}`, `req-owner-budget-${index}`);
    }
    mockDeliver.mockResolvedValue({ delivered: true, status: 204 });

    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const queries: CapturedQuery[] = [];
    const original = pool.query.bind(pool);
    const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
      const result = (original as unknown as (...a: unknown[]) => unknown)(...args);
      const config = args[0];
      const text =
        typeof config === 'string' ? config : ((config as { text?: string })?.text ?? '');
      queries.push({ text, params: [] });
      if (text.includes('"next_attempt_at"') && text.includes("'pending'")) now += 1_000;
      return result;
    }) as unknown as typeof pool.query);
    try {
      const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10, budgetMs: 50 });

      expect(summary.claimed).toBe(3);
      expect(summary.delivered).toBe(0);
      expect(mockDeliver).not.toHaveBeenCalled();
      expect(queries.filter(query => query.text.includes('from "kilocode_users"'))).toHaveLength(0);
    } finally {
      querySpy.mockRestore();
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
