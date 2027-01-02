const mockRevokeSubject = jest.fn();

jest.mock('./client', () => ({
  InternalReadProxyDeadlineExceededError: class InternalReadProxyDeadlineExceededError extends Error {
    constructor() {
      super('Deadline exceeded before completing internal-read-proxy request');
      this.name = 'InternalReadProxyDeadlineExceededError';
    }
  },
  revokeInternalReadProxySubject: (...args: unknown[]) => mockRevokeSubject(...args),
}));

type PendingRow = {
  id: string;
  user_id: string;
  target_generation: number;
  reason: string;
  attempt_count: number;
  created_at: string;
};

const mockPendingRows: PendingRow[] = [];
const mockUpdateSets: Array<Record<string, unknown>> = [];
const mockFailDeliveredUpdate = { value: false };
const mockStalledCount = { value: 0 };
const mockStalledQueries = { value: 0 };
const mockFailStalledQuery = { value: false };
const mockHoldUpdates: { value: Promise<void> | null } = { value: null };
const mockDeleteConditions: unknown[] = [];
const mockDeleteRowCount = { value: 0 as number | null };
const mockDeleteError = { value: null as Error | null };

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => mockPendingRows,
          }),
          then: (
            onFulfilled: ((value: Array<{ value: number }>) => unknown) | null | undefined,
            onRejected?: ((reason: unknown) => unknown) | null | undefined
          ): Promise<unknown> => {
            mockStalledQueries.value += 1;
            const stalledResult = mockFailStalledQuery.value
              ? Promise.reject(new Error('stalled count down'))
              : Promise.resolve([{ value: mockStalledCount.value }]);
            return stalledResult.then(onFulfilled ?? undefined, onRejected ?? undefined);
          },
        }),
      }),
    }),
    delete: () => ({
      where: async (condition: unknown) => {
        mockDeleteConditions.push(condition);
        if (mockDeleteError.value !== null) {
          throw mockDeleteError.value;
        }
        return { rowCount: mockDeleteRowCount.value };
      },
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        mockUpdateSets.push(values);
        return {
          where: async () => {
            if (mockHoldUpdates.value !== null) {
              await mockHoldUpdates.value;
            }
            if (mockFailDeliveredUpdate.value && 'delivered_at' in values) {
              throw new Error('db down');
            }
            return [];
          },
        };
      },
    }),
  },
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  DELIVERED_REVOCATION_PURGE_LIMIT,
  DELIVERED_REVOCATION_RETENTION_DAYS,
  STALLED_REVOCATION_ATTEMPTS,
  deliverReadProxyRevocationRow,
  drainPendingReadProxyRevocations,
  purgeDeliveredReadProxyRevocations,
} from './revocation-outbox';
import { InternalReadProxyDeadlineExceededError } from './client';

function lastDeleteQuery() {
  const condition = mockDeleteConditions.at(-1);
  if (condition === undefined) {
    throw new Error('expected a delete condition');
  }
  return new PgDialect().sqlToQuery(condition as SQL);
}

function row(id: string, userId: string, overrides: Partial<PendingRow> = {}): PendingRow {
  return {
    id,
    user_id: userId,
    target_generation: 3,
    reason: 'permission_revoked',
    attempt_count: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('drainPendingReadProxyRevocations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPendingRows.length = 0;
    mockUpdateSets.length = 0;
    mockFailDeliveredUpdate.value = false;
    mockStalledCount.value = 0;
    mockStalledQueries.value = 0;
    mockFailStalledQuery.value = false;
    mockHoldUpdates.value = null;
    mockDeleteConditions.length = 0;
    mockDeleteRowCount.value = 0;
    mockDeleteError.value = null;
    mockRevokeSubject.mockResolvedValue({ status: 'revoked' });
  });

  it('returns immediately when nothing is pending', async () => {
    await expect(drainPendingReadProxyRevocations()).resolves.toEqual({
      attempted: 0,
      delivered: 0,
      failed: 0,
      stalled: 0,
      purged: 0,
      selectMs: expect.any(Number),
      deliverMs: 0,
      totalMs: expect.any(Number),
    });
    expect(mockRevokeSubject).not.toHaveBeenCalled();
    expect(mockUpdateSets).toEqual([]);
    // An empty batch is below any positive limit, so stalled comes from memory alone.
    expect(mockStalledQueries.value).toBe(0);
    // Retention cleanup still runs on an empty drain tick.
    expect(mockDeleteConditions).toHaveLength(1);
  });

  it('reports stalled rows from the pending batch in memory, with no stalled DB query, while continuing to retry pending rows', async () => {
    // A DB `COUNT(*)` would report 3, but a below-limit batch holds every undelivered row,
    // so the in-memory count (1) is authoritative and no stalled query runs.
    mockStalledCount.value = 3;
    mockPendingRows.push(
      row('old1', 'user-old', { attempt_count: STALLED_REVOCATION_ATTEMPTS }),
      row('fresh1', 'user-fresh')
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(drainPendingReadProxyRevocations()).resolves.toMatchObject({
        attempted: 2,
        delivered: 2,
        failed: 0,
        stalled: 1,
      });
    } finally {
      warn.mockRestore();
    }
    expect(STALLED_REVOCATION_ATTEMPTS).toBe(50);
    expect(mockRevokeSubject).toHaveBeenCalledTimes(2);
    expect(mockStalledQueries.value).toBe(0);
  });

  it('runs the fail-soft stalled COUNT query only when the pending batch fills the limit', async () => {
    mockStalledCount.value = 3;
    mockPendingRows.push(
      row('old1', 'user-old', { attempt_count: STALLED_REVOCATION_ATTEMPTS }),
      row('b1', 'user-b')
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(drainPendingReadProxyRevocations(2)).resolves.toMatchObject({
        attempted: 2,
        delivered: 2,
        failed: 0,
        // The batch is full, so rows beyond it may also be stalled: the DB count wins.
        stalled: 3,
      });
    } finally {
      warn.mockRestore();
    }
    expect(mockStalledQueries.value).toBe(1);
  });

  it('reports zero stalled when the full-batch stalled COUNT query fails', async () => {
    mockFailStalledQuery.value = true;
    mockStalledCount.value = 3;
    mockPendingRows.push(
      row('old1', 'user-old', { attempt_count: STALLED_REVOCATION_ATTEMPTS }),
      row('b1', 'user-b')
    );
    await expect(drainPendingReadProxyRevocations(2)).resolves.toMatchObject({
      attempted: 2,
      delivered: 2,
      failed: 0,
      stalled: 0,
    });
    expect(mockStalledQueries.value).toBe(1);
  });

  it('delivers distinct subjects concurrently, keeps per-subject order, and persists one batched delivered_at update', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'), row('a2', 'user-a'));
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    mockRevokeSubject.mockImplementation(async (input: { operationId: string }) => {
      events.push(`start:${input.operationId}`);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Yield microtasks (no timers) so a concurrent subject queue can start
      // its row while this one is still in flight.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;
      events.push(`end:${input.operationId}`);
      return { status: 'revoked' };
    });

    await expect(drainPendingReadProxyRevocations(20)).resolves.toEqual({
      attempted: 3,
      delivered: 3,
      failed: 0,
      stalled: 0,
      purged: 0,
      selectMs: expect.any(Number),
      deliverMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
    expect(mockDeleteConditions).toHaveLength(1);

    expect(mockRevokeSubject).toHaveBeenCalledTimes(3);
    // Distinct subjects overlapped; subject A's second row waited for its first.
    expect(maxInFlight).toBeGreaterThan(1);
    expect(events.indexOf('start:a2')).toBeGreaterThan(events.indexOf('end:a1'));
    // One batched delivered_at UPDATE for the whole batch, no per-row updates.
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toMatchObject({ last_error: null });
    expect(typeof mockUpdateSets[0]?.delivered_at).toBe('string');
    expect(mockUpdateSets[0]).toHaveProperty('attempt_count');
  });

  it('counts proxy-confirmed rows as failed when the batched delivered_at update throws', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'));
    mockFailDeliveredUpdate.value = true;

    await expect(drainPendingReadProxyRevocations(20)).resolves.toEqual({
      attempted: 2,
      delivered: 0,
      failed: 2,
      stalled: 0,
      purged: 0,
      selectMs: expect.any(Number),
      deliverMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
    // Only the batched update was attempted; no per-row fallback record is made.
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toHaveProperty('delivered_at');
  });

  it('starts the delivered batch and every distinct-error failed batch concurrently', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'), row('c1', 'user-c'));
    mockRevokeSubject
      .mockResolvedValueOnce({ status: 'revoked' })
      .mockRejectedValueOnce(new Error('sts down'))
      .mockRejectedValueOnce(new Error('proxy unavailable'));
    const hold = Promise.withResolvers<void>();
    const releaseUpdates = hold.resolve;
    mockHoldUpdates.value = hold.promise;
    const drainPromise = drainPendingReadProxyRevocations(20);
    // Flush every pending microtask while all DB writes are held: sequential persistence
    // would have started only the delivered batch, concurrency starts all three.
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      expect(mockUpdateSets).toHaveLength(3);
    } finally {
      releaseUpdates();
      mockHoldUpdates.value = null;
    }
    await expect(drainPromise).resolves.toMatchObject({
      attempted: 3,
      delivered: 1,
      failed: 2,
      stalled: 0,
    });
    expect(mockUpdateSets.filter(set => 'delivered_at' in set)).toHaveLength(1);
    expect(
      mockUpdateSets
        .filter(set => !('delivered_at' in set))
        .map(set => set.last_error)
        .sort()
    ).toEqual(['proxy unavailable', 'sts down']);
  });

  it('records a failed proxy delivery via recordAttempt and batches only the confirmed rows', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'));
    mockRevokeSubject
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValueOnce({ status: 'revoked' });

    await expect(drainPendingReadProxyRevocations(20)).resolves.toEqual({
      attempted: 2,
      delivered: 1,
      failed: 1,
      stalled: 0,
      purged: 0,
      selectMs: expect.any(Number),
      deliverMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
    const failureUpdates = mockUpdateSets.filter(set => !('delivered_at' in set));
    const deliveredUpdates = mockUpdateSets.filter(set => 'delivered_at' in set);
    expect(failureUpdates).toHaveLength(1);
    expect(failureUpdates[0]).toMatchObject({ last_error: 'unavailable' });
    expect(failureUpdates[0]).toHaveProperty('attempt_count');
    expect(deliveredUpdates).toHaveLength(1);
  });

  it('records delivery exceptions as one batched failed update per shared error', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'));
    mockRevokeSubject.mockRejectedValue(new Error('sts down'));

    await expect(drainPendingReadProxyRevocations(20)).resolves.toMatchObject({
      attempted: 2,
      delivered: 0,
      failed: 2,
      stalled: 0,
    });
    // Both rows share the error, so one batched UPDATE records both attempts.
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toMatchObject({ last_error: 'sts down' });
    expect(mockUpdateSets[0]).not.toHaveProperty('delivered_at');
    expect(mockUpdateSets[0]).toHaveProperty('attempt_count');
  });

  it('groups failed updates by error message instead of updating per row', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'), row('c1', 'user-c'));
    mockRevokeSubject
      .mockRejectedValueOnce(new Error('sts down'))
      .mockRejectedValueOnce(new Error('proxy unavailable'))
      .mockRejectedValueOnce(new Error('sts down'));

    await expect(drainPendingReadProxyRevocations(20)).resolves.toMatchObject({
      attempted: 3,
      delivered: 0,
      failed: 3,
    });
    expect(mockUpdateSets).toHaveLength(2);
    expect(mockUpdateSets.map(set => set.last_error).sort()).toEqual([
      'proxy unavailable',
      'sts down',
    ]);
  });

  it('leaves rows untouched when delivery throws deadline-exceeded', async () => {
    mockPendingRows.push(row('a1', 'user-a'));
    mockRevokeSubject.mockRejectedValue(new InternalReadProxyDeadlineExceededError());

    await expect(
      drainPendingReadProxyRevocations(20, { deadlineMs: Date.now() + 1_000 })
    ).resolves.toMatchObject({ attempted: 0, delivered: 0, failed: 0, stalled: 0 });
    expect(mockUpdateSets).toEqual([]);
  });

  it('starts no row once the deadline has already passed', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'));
    const deadlineMs = Date.now() + 60_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(deadlineMs + 1);
    try {
      await expect(drainPendingReadProxyRevocations(20, { deadlineMs })).resolves.toMatchObject({
        attempted: 0,
        delivered: 0,
        failed: 0,
        stalled: 0,
      });
    } finally {
      nowSpy.mockRestore();
    }
    expect(mockRevokeSubject).not.toHaveBeenCalled();
    expect(mockUpdateSets).toEqual([]);
    expect(mockDeleteConditions).toEqual([]);
  });

  it('skips retention cleanup when the deadline has already elapsed even with pending rows', async () => {
    mockPendingRows.push(row('a1', 'user-a'));
    const deadlineMs = Date.now() + 60_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(deadlineMs + 1);
    try {
      await expect(drainPendingReadProxyRevocations(20, { deadlineMs })).resolves.toMatchObject({
        attempted: 0,
        purged: 0,
      });
    } finally {
      nowSpy.mockRestore();
    }
    expect(mockRevokeSubject).not.toHaveBeenCalled();
    expect(mockDeleteConditions).toEqual([]);
  });

  it('returns the purged count and propagates purge failures', async () => {
    mockDeleteRowCount.value = 4;
    await expect(drainPendingReadProxyRevocations()).resolves.toMatchObject({ purged: 4 });

    mockDeleteConditions.length = 0;
    mockDeleteError.value = new Error('purge failed');
    await expect(drainPendingReadProxyRevocations()).rejects.toThrow('purge failed');
  });

  it('never logs user identifiers or delivery errors when reporting stalled rows', async () => {
    const canary = 'canary-user-7f3a9c2e';
    const errorCanary = 'canary-error-4b8d1e6f';
    mockPendingRows.push(
      row('a1', canary, {
        attempt_count: STALLED_REVOCATION_ATTEMPTS,
        reason: 'permission_revoked',
      })
    );
    mockRevokeSubject.mockRejectedValue(new Error(`delivery failed for ${errorCanary}`));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(drainPendingReadProxyRevocations()).resolves.toMatchObject({
        attempted: 1,
        failed: 1,
        stalled: 1,
      });
      const logged = warn.mock.calls.map(args => args.map(String).join(' ')).join('\n');
      expect(logged).toContain('internal_read_proxy.revocation_drain_stalled');
      expect(logged).not.toContain(canary);
      expect(logged).not.toContain(errorCanary);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('purgeDeliveredReadProxyRevocations', () => {
  beforeEach(() => {
    mockDeleteConditions.length = 0;
    mockDeleteRowCount.value = 0;
    mockDeleteError.value = null;
  });

  it('deletes only delivered rows past the retention window, oldest first, bounded by default params', async () => {
    mockDeleteRowCount.value = 7;
    await expect(purgeDeliveredReadProxyRevocations()).resolves.toBe(7);

    const { sql: compiled, params } = lastDeleteQuery();
    expect(compiled).toContain('internal_read_proxy_revocations');
    const deliveredNotNull = compiled.match(
      /"internal_read_proxy_revocations"\."delivered_at" IS NOT NULL/g
    );
    expect(deliveredNotNull).toHaveLength(2);
    expect(compiled).toContain('make_interval(days => $1)');
    expect(compiled).toContain('ORDER BY "internal_read_proxy_revocations"."delivered_at" ASC');
    expect(compiled).toContain('LIMIT $2');
    expect(params).toEqual([DELIVERED_REVOCATION_RETENTION_DAYS, DELIVERED_REVOCATION_PURGE_LIMIT]);
    expect(params).toEqual([30, 5000]);
  });

  it('clamps limit and retentionDays and defaults non-finite values', async () => {
    const cases: Array<{
      args: [number?, number?];
      expected: [number, number];
    }> = [
      { args: [Number.NaN, Number.NaN], expected: [30, 5000] },
      { args: [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], expected: [30, 5000] },
      { args: [0, 0], expected: [1, 1] },
      { args: [-5, -3], expected: [1, 1] },
      { args: [999999, 365], expected: [365, 5000] },
      { args: [1.5, 1.5], expected: [1, 1] },
      { args: [10.9, 3.9], expected: [3, 10] },
    ];
    for (const { args, expected } of cases) {
      mockDeleteConditions.length = 0;
      await purgeDeliveredReadProxyRevocations(...args);
      expect(lastDeleteQuery().params).toEqual(expected);
    }
  });

  it('returns 0 when the driver reports a null row count', async () => {
    mockDeleteRowCount.value = null;
    await expect(purgeDeliveredReadProxyRevocations()).resolves.toBe(0);
  });
});

describe('deliverReadProxyRevocationRow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPendingRows.length = 0;
    mockUpdateSets.length = 0;
    mockFailDeliveredUpdate.value = false;
    mockStalledQueries.value = 0;
    mockFailStalledQuery.value = false;
    mockHoldUpdates.value = null;
    mockDeleteConditions.length = 0;
    mockDeleteRowCount.value = 0;
    mockDeleteError.value = null;
    mockRevokeSubject.mockResolvedValue({ status: 'revoked' });
  });

  it('delivers one revocation row and records delivered_at', async () => {
    const outcome = await deliverReadProxyRevocationRow({
      id: 'op-1',
      user_id: 'user-a',
      target_generation: 3,
      reason: 'admin_demoted',
    });
    expect(outcome).toBe('delivered');
    expect(mockRevokeSubject).toHaveBeenCalledWith(
      {
        operationId: 'op-1',
        subject: 'user-a',
        maxGeneration: 2,
        reason: 'admin_demoted',
      },
      {}
    );
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toMatchObject({ last_error: null });
    expect(typeof mockUpdateSets[0]?.delivered_at).toBe('string');
  });

  it('reports failed when the proxy call succeeds but the delivered_at update throws', async () => {
    mockFailDeliveredUpdate.value = true;
    const outcome = await deliverReadProxyRevocationRow(
      { id: 'op-1', user_id: 'user-a', target_generation: 3, reason: 'permission_revoked' },
      {}
    );
    expect(outcome).toBe('failed');
  });

  it('returns deadline_exceeded without calling the proxy when the deadline already passed', async () => {
    const outcome = await deliverReadProxyRevocationRow(
      { id: 'op-1', user_id: 'user-a', target_generation: 3, reason: 'permission_revoked' },
      { deadlineMs: Date.now() - 1 }
    );
    expect(outcome).toBe('deadline_exceeded');
    expect(mockRevokeSubject).not.toHaveBeenCalled();
    expect(mockUpdateSets).toEqual([]);
  });
});
