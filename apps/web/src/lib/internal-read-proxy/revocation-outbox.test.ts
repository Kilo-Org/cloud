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

  it('delivers distinct subjects concurrently, coalesces one subject to its highest generation, and persists one batched delivered_at update', async () => {
    mockPendingRows.push(
      row('a1', 'user-a', { target_generation: 2 }),
      row('b1', 'user-b'),
      row('a2', 'user-a', { target_generation: 5 })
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

    await expect(drainPendingReadProxyRevocations(20)).resolves.toEqual({
      attempted: 3,
      delivered: 3,
      failed: 0,
      stalled: 0,
      selectMs: expect.any(Number),
      deliverMs: expect.any(Number),
      totalMs: expect.any(Number),
    });

    // Subject A coalesced to one call carrying its highest generation (5 -> maxGeneration 4);
    // subject B delivered in parallel, so the drain made two proxy calls for three rows.
    expect(mockRevokeSubject).toHaveBeenCalledTimes(2);
    expect(mockRevokeSubject).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'a2', subject: 'user-a', maxGeneration: 4 }),
      {}
    );
    expect(events).not.toContain('start:a1');
    expect(maxInFlight).toBeGreaterThan(1);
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

  it('coalesces five generations for one subject into one call and marks all five rows delivered', async () => {
    mockPendingRows.push(
      row('r1', 'user-a', { target_generation: 1, reason: 'permission_revoked' }),
      row('r2', 'user-a', { target_generation: 2, reason: 'admin_demoted' }),
      row('r3', 'user-a', { target_generation: 3, reason: 'permission_revoked' }),
      row('r4', 'user-a', { target_generation: 4, reason: 'account_blocked' }),
      row('r5', 'user-a', { target_generation: 5, reason: 'account_deleted' })
    );

    await expect(drainPendingReadProxyRevocations(20)).resolves.toMatchObject({
      attempted: 5,
      delivered: 5,
      failed: 0,
    });

    // One proxy call, carrying the highest generation row's id and reason (5 -> maxGeneration 4).
    expect(mockRevokeSubject).toHaveBeenCalledTimes(1);
    expect(mockRevokeSubject).toHaveBeenCalledWith(
      { operationId: 'r5', subject: 'user-a', maxGeneration: 4, reason: 'account_deleted' },
      {}
    );
    // delivered === 5 above proves all five ids rode the single batched delivered UPDATE.
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toMatchObject({ last_error: null });
    expect(typeof mockUpdateSets[0]?.delivered_at).toBe('string');
    expect(mockUpdateSets[0]).toHaveProperty('attempt_count');
  });

  it('coalesces five generations for one subject into one failed call and marks none delivered', async () => {
    mockPendingRows.push(
      row('r1', 'user-a', { target_generation: 1 }),
      row('r2', 'user-a', { target_generation: 2 }),
      row('r3', 'user-a', { target_generation: 3 }),
      row('r4', 'user-a', { target_generation: 4 }),
      row('r5', 'user-a', { target_generation: 5 })
    );
    mockRevokeSubject.mockResolvedValue({ status: 'unavailable' });

    await expect(drainPendingReadProxyRevocations(20)).resolves.toMatchObject({
      attempted: 5,
      delivered: 0,
      failed: 5,
    });

    expect(mockRevokeSubject).toHaveBeenCalledTimes(1);
    expect(mockRevokeSubject).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'r5', subject: 'user-a', maxGeneration: 4 }),
      {}
    );
    // Every covered row stays pending behind one batched failed UPDATE; no delivered write ran.
    const deliveredUpdates = mockUpdateSets.filter(set => 'delivered_at' in set);
    const failureUpdates = mockUpdateSets.filter(set => !('delivered_at' in set));
    expect(deliveredUpdates).toHaveLength(0);
    expect(failureUpdates).toHaveLength(1);
    expect(failureUpdates[0]).toMatchObject({ last_error: 'unavailable' });
    expect(failureUpdates[0]).toHaveProperty('attempt_count');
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
