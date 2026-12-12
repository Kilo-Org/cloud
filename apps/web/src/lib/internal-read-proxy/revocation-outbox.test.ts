const mockRevokeSubject = jest.fn();
const mockWarmRevocationToken = jest.fn();

jest.mock('./client', () => ({
  InternalReadProxyDeadlineExceededError: class InternalReadProxyDeadlineExceededError extends Error {
    constructor() {
      super('Deadline exceeded before completing internal-read-proxy request');
      this.name = 'InternalReadProxyDeadlineExceededError';
    }
  },
  REVOKE_DRAIN_TIMEOUT_MS: 5_000,
  revokeInternalReadProxySubject: (...args: unknown[]) => mockRevokeSubject(...args),
  warmRevocationToken: (...args: unknown[]) => mockWarmRevocationToken(...args),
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
          ): Promise<unknown> =>
            Promise.resolve([{ value: mockStalledCount.value }]).then(
              onFulfilled ?? undefined,
              onRejected ?? undefined
            ),
        }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        mockUpdateSets.push(values);
        return {
          where: async () => {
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
  MAX_REVOCATION_ATTEMPTS,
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
    mockWarmRevocationToken.mockResolvedValue('warmed-token');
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
    expect(mockWarmRevocationToken).not.toHaveBeenCalled();
    expect(mockRevokeSubject).not.toHaveBeenCalled();
    expect(mockUpdateSets).toEqual([]);
  });

  it('reports stalled rows without warming or attempting delivery', async () => {
    mockStalledCount.value = 3;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(drainPendingReadProxyRevocations()).resolves.toMatchObject({
        attempted: 0,
        delivered: 0,
        failed: 0,
        stalled: 3,
      });
    } finally {
      warn.mockRestore();
    }
    expect(MAX_REVOCATION_ATTEMPTS).toBe(50);
    expect(mockWarmRevocationToken).not.toHaveBeenCalled();
    expect(mockRevokeSubject).not.toHaveBeenCalled();
  });

  it('warms the STS token once and passes it with the drain timeout to every row', async () => {
    mockPendingRows.push(row('a1', 'user-a'), row('b1', 'user-b'), row('a2', 'user-a'));
    await drainPendingReadProxyRevocations(20);
    expect(mockWarmRevocationToken).toHaveBeenCalledTimes(1);
    expect(mockWarmRevocationToken).toHaveBeenCalledWith({});
    for (const call of mockRevokeSubject.mock.calls) {
      expect(call[1]).toEqual({ timeoutMs: 5_000, workloadToken: 'warmed-token' });
    }
  });

  it('falls back to per-row minting when the warm mint fails transiently', async () => {
    mockPendingRows.push(row('a1', 'user-a'));
    mockWarmRevocationToken.mockRejectedValue(new Error('sts blip'));
    await expect(drainPendingReadProxyRevocations(20)).resolves.toMatchObject({
      attempted: 1,
      delivered: 1,
      failed: 0,
    });
    expect(mockRevokeSubject).toHaveBeenCalledWith(expect.anything(), { timeoutMs: 5_000 });
  });

  it('attempts nothing when warming exceeds the deadline', async () => {
    mockPendingRows.push(row('a1', 'user-a'));
    mockWarmRevocationToken.mockRejectedValue(new InternalReadProxyDeadlineExceededError());
    await expect(
      drainPendingReadProxyRevocations(20, { deadlineMs: Date.now() + 1_000 })
    ).resolves.toMatchObject({ attempted: 0, delivered: 0, failed: 0, stalled: 0 });
    expect(mockRevokeSubject).not.toHaveBeenCalled();
    expect(mockUpdateSets).toEqual([]);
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
      selectMs: expect.any(Number),
      deliverMs: expect.any(Number),
      totalMs: expect.any(Number),
    });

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
      selectMs: expect.any(Number),
      deliverMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
    // Only the batched update was attempted; no per-row fallback record is made.
    expect(mockUpdateSets).toHaveLength(1);
    expect(mockUpdateSets[0]).toHaveProperty('delivered_at');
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
