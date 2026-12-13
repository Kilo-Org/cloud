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
  delivered_at: string | null;
  last_error: string | null;
};

/**
 * Inspectable stand-ins for the drizzle-orm predicates the outbox builds for its UPDATEs:
 * the `drizzle-orm` mock below records the actual `eq` / `inArray` / `isNull` / `and` calls
 * the production code makes, and the DB mock evaluates them against the stored rows.
 */
type MockCondition =
  | { kind: 'and'; conditions: MockCondition[] }
  | { kind: 'eq'; columnName: string | undefined; value: unknown }
  | { kind: 'inArray'; columnName: string | undefined; values: unknown[] }
  | { kind: 'isNull'; columnName: string | undefined };

type MockColumnLike = { name?: string };

/** Reads one stored column by its SQL name for predicate evaluation. */
function mockColumnValue(stored: PendingRow, columnName: string): unknown {
  switch (columnName) {
    case 'id':
      return stored.id;
    case 'user_id':
      return stored.user_id;
    case 'target_generation':
      return stored.target_generation;
    case 'reason':
      return stored.reason;
    case 'attempt_count':
      return stored.attempt_count;
    case 'created_at':
      return stored.created_at;
    case 'delivered_at':
      return stored.delivered_at;
    case 'last_error':
      return stored.last_error;
    default:
      return undefined;
  }
}

/** Evaluates one recorded UPDATE predicate against one stored row. */
function mockMatches(condition: MockCondition, stored: PendingRow): boolean {
  switch (condition.kind) {
    case 'and':
      return condition.conditions.every(nested => mockMatches(nested, stored));
    case 'eq':
      return mockColumnValue(stored, condition.columnName ?? 'id') === condition.value;
    case 'inArray':
      return condition.values.includes(mockColumnValue(stored, condition.columnName ?? 'id'));
    case 'isNull':
      return mockColumnValue(stored, condition.columnName ?? 'delivered_at') === null;
  }
}

/**
 * Applies one UPDATE's SET values to every stored row its predicate matches, mirroring the
 * production writes: `delivered_at`/`last_error` take the set value, and the SQL
 * `attempt_count + 1` expression increments the stored counter by one.
 */
function mockApplyUpdate(condition: MockCondition, values: Record<string, unknown>): void {
  for (const stored of mockPendingRows) {
    if (!mockMatches(condition, stored)) {
      continue;
    }
    if ('delivered_at' in values) {
      const deliveredAt = values.delivered_at;
      stored.delivered_at = typeof deliveredAt === 'string' ? deliveredAt : null;
    }
    if ('attempt_count' in values) {
      const attemptCount = values.attempt_count;
      stored.attempt_count =
        typeof attemptCount === 'number' ? attemptCount : stored.attempt_count + 1;
    }
    if ('last_error' in values) {
      const lastError = values.last_error;
      stored.last_error = typeof lastError === 'string' ? lastError : null;
    }
  }
}

const mockPendingRows: PendingRow[] = [];
const mockUpdateSets: Array<Record<string, unknown>> = [];
const mockFailDeliveredUpdate = { value: false };
const mockStalledCount = { value: 0 };
const mockStalledQueries = { value: 0 };
const mockFailStalledQuery = { value: false };
const mockHoldUpdates: { value: Promise<void> | null } = { value: null };

jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual<typeof DrizzleOrm>('drizzle-orm');
  return {
    ...actual,
    and: (...conditions: MockCondition[]): MockCondition => ({ kind: 'and', conditions }),
    eq: (column: MockColumnLike, value: unknown): MockCondition => ({
      kind: 'eq',
      columnName: column.name,
      value,
    }),
    inArray: (column: MockColumnLike, values: readonly unknown[]): MockCondition => ({
      kind: 'inArray',
      columnName: column.name,
      values: [...values],
    }),
    isNull: (column: MockColumnLike): MockCondition => ({
      kind: 'isNull',
      columnName: column.name,
    }),
  };
});

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            // Mirror the production SELECT: undelivered rows only, ordered by
            // `attempt_count ASC, created_at ASC`, bounded by the limit.
            limit: async (limit: number) =>
              mockPendingRows
                .filter(stored => stored.delivered_at === null)
                .sort(
                  (a, b) =>
                    a.attempt_count - b.attempt_count ||
                    (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0)
                )
                .slice(0, limit),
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
    update: () => ({
      set: (values: Record<string, unknown>) => {
        mockUpdateSets.push(values);
        return {
          where: async (condition: MockCondition) => {
            if (mockHoldUpdates.value !== null) {
              await mockHoldUpdates.value;
            }
            if (mockFailDeliveredUpdate.value && 'delivered_at' in values) {
              throw new Error('db down');
            }
            mockApplyUpdate(condition, values);
            return [];
          },
        };
      },
    }),
  },
}));

import type * as DrizzleOrm from 'drizzle-orm';
import {
  STALLED_REVOCATION_ATTEMPTS,
  deliverReadProxyRevocationRow,
  drainPendingReadProxyRevocations,
} from './revocation-outbox';
import { InternalReadProxyDeadlineExceededError } from './client';

function row(id: string, userId: string, overrides: Partial<PendingRow> = {}): PendingRow {
  return {
    id,
    user_id: userId,
    target_generation: 3,
    reason: 'permission_revoked',
    attempt_count: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    delivered_at: null,
    last_error: null,
    ...overrides,
  };
}

/** Returns the stored row for assertions on persisted state; throws when absent. */
function storedRow(id: string): PendingRow {
  const stored = mockPendingRows.find(candidate => candidate.id === id);
  if (stored === undefined) {
    throw new Error(`missing stored row ${id}`);
  }
  return stored;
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
    mockRevokeSubject.mockResolvedValue({ status: 'revoked' });
  });

  it('returns immediately when nothing is pending', async () => {
    await expect(drainPendingReadProxyRevocations()).resolves.toEqual({
      attempted: 0,
      delivered: 0,
      failed: 0,
      stalled: 0,
      selectMs: expect.any(Number),
      deliverMs: 0,
      totalMs: expect.any(Number),
    });
    expect(mockRevokeSubject).not.toHaveBeenCalled();
    expect(mockUpdateSets).toEqual([]);
    // An empty batch is below any positive limit, so stalled comes from memory alone.
    expect(mockStalledQueries.value).toBe(0);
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
    // Persisted: both rows delivered; the stalled row's seeded 50 attempts incremented to 51.
    expect(typeof storedRow('old1').delivered_at).toBe('string');
    expect(storedRow('old1').attempt_count).toBe(STALLED_REVOCATION_ATTEMPTS + 1);
    expect(storedRow('old1').last_error).toBeNull();
    expect(typeof storedRow('fresh1').delivered_at).toBe('string');
    expect(storedRow('fresh1').attempt_count).toBe(1);
    expect(storedRow('fresh1').last_error).toBeNull();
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
    mockPendingRows.push(
      row('a1', 'user-a', { target_generation: 2 }),
      row('b1', 'user-b'),
      row('a2', 'user-a', { target_generation: 5 }),
      // Unrelated pending row beyond the drain limit: the batched UPDATE must not touch it.
      row('z1', 'user-z', {
        attempt_count: 7,
        created_at: '2026-01-02T00:00:00.000Z',
        last_error: 'prior_error',
      })
    );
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

    await expect(drainPendingReadProxyRevocations(3)).resolves.toEqual({
      attempted: 3,
      delivered: 3,
      failed: 0,
      stalled: 0,
      selectMs: expect.any(Number),
      deliverMs: expect.any(Number),
      totalMs: expect.any(Number),
    });

    // One delivery per row: subject A delivered a1 then a2 in order (2 -> maxGeneration 1,
    // 5 -> maxGeneration 4) while subject B delivered in parallel.
    expect(mockRevokeSubject).toHaveBeenCalledTimes(3);
    expect(mockRevokeSubject).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'a1', subject: 'user-a', maxGeneration: 1 }),
      {}
    );
    expect(mockRevokeSubject).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'b1', subject: 'user-b', maxGeneration: 2 }),
      {}
    );
    expect(mockRevokeSubject).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'a2', subject: 'user-a', maxGeneration: 4 }),
      {}
    );
    expect(maxInFlight).toBeGreaterThan(1);
    expect(events.indexOf('start:a2')).toBeGreaterThan(events.indexOf('end:a1'));
    // One batched delivered_at UPDATE for the whole batch, no per-row updates.
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toMatchObject({ last_error: null });
    expect(typeof mockUpdateSets[0]?.delivered_at).toBe('string');
    expect(mockUpdateSets[0]).toHaveProperty('attempt_count');
    // Persisted state: every delivered row carries the batch timestamp, one attempt, no error.
    for (const id of ['a1', 'b1', 'a2']) {
      expect(typeof storedRow(id).delivered_at).toBe('string');
      expect(storedRow(id).attempt_count).toBe(1);
      expect(storedRow(id).last_error).toBeNull();
    }
    expect(storedRow('a1').delivered_at).toBe(storedRow('a2').delivered_at);
    expect(storedRow('b1').delivered_at).toBe(storedRow('a1').delivered_at);
    // The unrelated pending row beyond the limit stayed exactly as seeded.
    expect(storedRow('z1').delivered_at).toBeNull();
    expect(storedRow('z1').attempt_count).toBe(7);
    expect(storedRow('z1').last_error).toBe('prior_error');
  });

  it('counts proxy-confirmed rows as failed when the batched delivered_at update throws', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'));
    mockFailDeliveredUpdate.value = true;

    await expect(drainPendingReadProxyRevocations(20)).resolves.toEqual({
      attempted: 2,
      delivered: 0,
      failed: 2,
      stalled: 0,
      selectMs: expect.any(Number),
      deliverMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
    // Only the batched update was attempted; no per-row fallback record is made.
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toHaveProperty('delivered_at');
    // The rejected UPDATE persisted nothing: both rows stay pending with no attempt recorded.
    for (const id of ['a1', 'b1']) {
      expect(storedRow(id).delivered_at).toBeNull();
      expect(storedRow(id).attempt_count).toBe(0);
      expect(storedRow(id).last_error).toBeNull();
    }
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
    // Persisted state matches each row's outcome after the held writes settle.
    expect(typeof storedRow('a1').delivered_at).toBe('string');
    expect(storedRow('a1').attempt_count).toBe(1);
    expect(storedRow('a1').last_error).toBeNull();
    expect(storedRow('b1').delivered_at).toBeNull();
    expect(storedRow('b1').attempt_count).toBe(1);
    expect(storedRow('b1').last_error).toBe('sts down');
    expect(storedRow('c1').delivered_at).toBeNull();
    expect(storedRow('c1').attempt_count).toBe(1);
    expect(storedRow('c1').last_error).toBe('proxy unavailable');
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
    // Persisted: the failed row recorded one attempt and stays pending; the confirmed
    // row carries the batch timestamp with its error cleared.
    expect(storedRow('a1').delivered_at).toBeNull();
    expect(storedRow('a1').attempt_count).toBe(1);
    expect(storedRow('a1').last_error).toBe('unavailable');
    expect(typeof storedRow('b1').delivered_at).toBe('string');
    expect(storedRow('b1').attempt_count).toBe(1);
    expect(storedRow('b1').last_error).toBeNull();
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
    for (const id of ['a1', 'b1']) {
      expect(storedRow(id).delivered_at).toBeNull();
      expect(storedRow(id).attempt_count).toBe(1);
      expect(storedRow(id).last_error).toBe('sts down');
    }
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
    // Persisted per-row errors follow the grouping, not the delivery order.
    expect(storedRow('a1').attempt_count).toBe(1);
    expect(storedRow('a1').last_error).toBe('sts down');
    expect(storedRow('b1').attempt_count).toBe(1);
    expect(storedRow('b1').last_error).toBe('proxy unavailable');
    expect(storedRow('c1').attempt_count).toBe(1);
    expect(storedRow('c1').last_error).toBe('sts down');
    for (const id of ['a1', 'b1', 'c1']) {
      expect(storedRow(id).delivered_at).toBeNull();
    }
  });

  it('delivers five generations for one subject as five operations and marks all five rows delivered', async () => {
    mockPendingRows.push(
      row('r1', 'user-a', { target_generation: 1, reason: 'permission_revoked' }),
      row('r2', 'user-a', { target_generation: 2, reason: 'admin_demoted' }),
      row('r3', 'user-a', { target_generation: 3, reason: 'permission_revoked' }),
      row('r4', 'user-a', { target_generation: 4, reason: 'account_blocked' }),
      row('r5', 'user-a', { target_generation: 5, reason: 'account_deleted' }),
      // Unrelated pending row beyond the drain limit: the batched UPDATE must not touch it.
      row('z1', 'user-z', {
        attempt_count: 7,
        created_at: '2026-01-02T00:00:00.000Z',
        last_error: 'prior_error',
      })
    );

    await expect(drainPendingReadProxyRevocations(5)).resolves.toMatchObject({
      attempted: 5,
      delivered: 5,
      failed: 0,
    });

    // Every row reaches the proxy as its own operation, in queue order, preserving each
    // row's operationId and reason for its own audit record (generation n -> maxGeneration n-1).
    expect(mockRevokeSubject).toHaveBeenCalledTimes(5);
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      1,
      { operationId: 'r1', subject: 'user-a', maxGeneration: 0, reason: 'permission_revoked' },
      {}
    );
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      2,
      { operationId: 'r2', subject: 'user-a', maxGeneration: 1, reason: 'admin_demoted' },
      {}
    );
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      3,
      { operationId: 'r3', subject: 'user-a', maxGeneration: 2, reason: 'permission_revoked' },
      {}
    );
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      4,
      { operationId: 'r4', subject: 'user-a', maxGeneration: 3, reason: 'account_blocked' },
      {}
    );
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      5,
      { operationId: 'r5', subject: 'user-a', maxGeneration: 4, reason: 'account_deleted' },
      {}
    );
    // All five ids rode the single batched delivered UPDATE.
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toMatchObject({ last_error: null });
    expect(typeof mockUpdateSets[0]?.delivered_at).toBe('string');
    expect(mockUpdateSets[0]).toHaveProperty('attempt_count');
    // Persisted: every row carries the batch timestamp, one attempt, and no error.
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      expect(typeof storedRow(id).delivered_at).toBe('string');
      expect(storedRow(id).attempt_count).toBe(1);
      expect(storedRow(id).last_error).toBeNull();
    }
    expect(storedRow('r5').delivered_at).toBe(storedRow('r1').delivered_at);
    // The unrelated pending row beyond the limit stayed exactly as seeded.
    expect(storedRow('z1').delivered_at).toBeNull();
    expect(storedRow('z1').attempt_count).toBe(7);
    expect(storedRow('z1').last_error).toBe('prior_error');
  });

  it('delivers five generations for one subject as five failed operations and marks none delivered', async () => {
    mockPendingRows.push(
      row('r1', 'user-a', { target_generation: 1, reason: 'permission_revoked' }),
      row('r2', 'user-a', { target_generation: 2, reason: 'admin_demoted' }),
      row('r3', 'user-a', { target_generation: 3, reason: 'permission_revoked' }),
      row('r4', 'user-a', { target_generation: 4, reason: 'account_blocked' }),
      row('r5', 'user-a', { target_generation: 5, reason: 'account_deleted' })
    );
    mockRevokeSubject.mockResolvedValue({ status: 'unavailable' });

    await expect(drainPendingReadProxyRevocations(20)).resolves.toMatchObject({
      attempted: 5,
      delivered: 0,
      failed: 5,
    });

    // Every row is attempted as its own operation, in queue order, even though all fail.
    expect(mockRevokeSubject).toHaveBeenCalledTimes(5);
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      1,
      { operationId: 'r1', subject: 'user-a', maxGeneration: 0, reason: 'permission_revoked' },
      {}
    );
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      2,
      { operationId: 'r2', subject: 'user-a', maxGeneration: 1, reason: 'admin_demoted' },
      {}
    );
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      3,
      { operationId: 'r3', subject: 'user-a', maxGeneration: 2, reason: 'permission_revoked' },
      {}
    );
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      4,
      { operationId: 'r4', subject: 'user-a', maxGeneration: 3, reason: 'account_blocked' },
      {}
    );
    expect(mockRevokeSubject).toHaveBeenNthCalledWith(
      5,
      { operationId: 'r5', subject: 'user-a', maxGeneration: 4, reason: 'account_deleted' },
      {}
    );
    // Every row stays pending behind one batched failed UPDATE; no delivered write ran.
    const deliveredUpdates = mockUpdateSets.filter(set => 'delivered_at' in set);
    const failureUpdates = mockUpdateSets.filter(set => !('delivered_at' in set));
    expect(deliveredUpdates).toHaveLength(0);
    expect(failureUpdates).toHaveLength(1);
    expect(failureUpdates[0]).toMatchObject({ last_error: 'unavailable' });
    expect(failureUpdates[0]).toHaveProperty('attempt_count');
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      expect(storedRow(id).delivered_at).toBeNull();
      expect(storedRow(id).attempt_count).toBe(1);
      expect(storedRow(id).last_error).toBe('unavailable');
    }
  });

  it('leaves rows untouched when delivery throws deadline-exceeded', async () => {
    mockPendingRows.push(row('a1', 'user-a'));
    mockRevokeSubject.mockRejectedValue(new InternalReadProxyDeadlineExceededError());

    await expect(
      drainPendingReadProxyRevocations(20, { deadlineMs: Date.now() + 1_000 })
    ).resolves.toMatchObject({ attempted: 0, delivered: 0, failed: 0, stalled: 0 });
    expect(mockUpdateSets).toEqual([]);
    expect(storedRow('a1').delivered_at).toBeNull();
    expect(storedRow('a1').attempt_count).toBe(0);
    expect(storedRow('a1').last_error).toBeNull();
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
    for (const id of ['a1', 'b1']) {
      expect(storedRow(id).delivered_at).toBeNull();
      expect(storedRow(id).attempt_count).toBe(0);
      expect(storedRow(id).last_error).toBeNull();
    }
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
    mockRevokeSubject.mockResolvedValue({ status: 'revoked' });
  });

  it('delivers one revocation row and records delivered_at', async () => {
    mockPendingRows.push(row('op-1', 'user-a'));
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
    // Persisted: the single-row UPDATE matched this row by id and recorded the delivery.
    expect(storedRow('op-1').delivered_at).toBe(mockUpdateSets[0]?.delivered_at);
    expect(storedRow('op-1').attempt_count).toBe(1);
    expect(storedRow('op-1').last_error).toBeNull();
  });

  it('reports failed when the proxy call succeeds but the delivered_at update throws', async () => {
    mockPendingRows.push(row('op-1', 'user-a'));
    mockFailDeliveredUpdate.value = true;
    const outcome = await deliverReadProxyRevocationRow(
      { id: 'op-1', user_id: 'user-a', target_generation: 3, reason: 'permission_revoked' },
      {}
    );
    expect(outcome).toBe('failed');
    // The rejected UPDATE persisted nothing on the stored row.
    expect(storedRow('op-1').delivered_at).toBeNull();
    expect(storedRow('op-1').attempt_count).toBe(0);
    expect(storedRow('op-1').last_error).toBeNull();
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
