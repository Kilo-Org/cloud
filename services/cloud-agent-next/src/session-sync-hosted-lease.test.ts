import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));

import { logControlDiagnostic } from './sandbox-control/diagnostics.js';
import {
  bindWithinDeadline,
  clearHostedRefusal,
  createHostedLeaseCoordinator,
  HOSTED_LEASE_BIND_MS,
  readHostedRefusal,
  recordHostedRefusal,
  SESSION_SYNC_HOSTED_REFUSAL_KEY,
  uploadLeaseAction,
  uploadLeaseFromBind,
  uploadLeaseOwner,
  type HostedLeaseAdvanceOutcome,
  type HostedLeaseDecision,
  type SessionSyncLeaseBindResult,
} from './session-sync-hosted-lease';

const KEY = 'session_sync_hosted_lease';
const W1 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-1' };
const W2 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-2' };

beforeEach(() => {
  vi.mocked(logControlDiagnostic).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

function refusalStorage() {
  const values = new Map<string, unknown>();
  return {
    values,
    storage: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: (key: string) => {
        values.delete(key);
      },
    },
  };
}

function resilienceFixture(
  advance: (call: {
    allocationID: string;
    wrapperInstanceID: string;
    expectedEpoch: number | null;
    transitionId: string;
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<HostedLeaseAdvanceOutcome>
) {
  const values = new Map<string, unknown>();
  const coordinator = createHostedLeaseCoordinator({
    key: KEY,
    storage: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
      },
    },
    transitionId: async (allocationID, wrapperInstanceID) =>
      `transition:${allocationID}:${wrapperInstanceID}`,
    advance,
  });
  return { coordinator, values };
}

/** Deterministic seeded 429/502 burst order from a fixed local stub. */
function seededStatusBurst(seed: number): ['429' | '502', '429' | '502'] {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  if (random() < 0.5) return ['429', '502'];
  return ['502', '429'];
}

function fixture(input?: {
  answer?: (call: {
    allocationID: string;
    expectedEpoch: number | null;
  }) => HostedLeaseAdvanceOutcome;
}) {
  const values = new Map<string, unknown>();
  const advances: { allocationID: string; expectedEpoch: number | null; transitionId: string }[] =
    [];
  const coordinator = createHostedLeaseCoordinator({
    key: KEY,
    storage: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      put: (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
      },
    },
    transitionId: async (allocationID, wrapperInstanceID) =>
      `transition:${allocationID}:${wrapperInstanceID}`,
    advance: async call => {
      advances.push({
        allocationID: call.allocationID,
        expectedEpoch: call.expectedEpoch,
        transitionId: call.transitionId,
      });
      return (
        input?.answer?.(call) ?? {
          ok: true,
          producerEpoch: advances.length,
        }
      );
    },
  });
  return { coordinator, advances, values };
}

describe('hosted lease coordinator', () => {
  it('binds each ordered incarnation once and fences a resumed older caller', async () => {
    const { coordinator, advances, values } = fixture();

    // W1's hello binds epoch 1, then W2's hello binds epoch 2.
    await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 1,
    });
    await expect(coordinator.bind({ ...W2, incarnationSeq: 2 })).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 2,
    });

    // W1 resumes with its paused sequence. It is refused without any Session Sync call, so the
    // live wrapper keeps epoch 2 and Session Sync is never advanced to a dead incarnation.
    await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'stale_incarnation',
    });
    expect(advances).toEqual([
      expect.objectContaining({ allocationID: 'alloc-a', expectedEpoch: null }),
      expect.objectContaining({ allocationID: 'alloc-a', expectedEpoch: 1 }),
    ]);
    expect(values.get(KEY)).toMatchObject({ ...W2, producerEpoch: 2, incarnationSeq: 2 });
    expect(coordinator.readVerified(W1)).toEqual({ kind: 'stale' });
    expect(coordinator.readVerified(W2)).toEqual({ kind: 'bound', producerEpoch: 2 });
  });

  it('replays an identical incarnation instead of advancing it again', async () => {
    const { coordinator, advances } = fixture();
    await coordinator.bind({ ...W1, incarnationSeq: 1 });
    await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 1,
    });
    expect(advances).toHaveLength(1);
  });

  it('serializes interleaved binds in call order', async () => {
    const { coordinator, advances } = fixture();
    await Promise.all([
      coordinator.bind({ ...W1, incarnationSeq: 1 }),
      coordinator.bind({ ...W2, incarnationSeq: 2 }),
    ]);
    expect(advances.map(call => call.expectedEpoch)).toEqual([null, 1]);
    expect(coordinator.readVerified(W2)).toEqual({ kind: 'bound', producerEpoch: 2 });
  });

  it('refuses a different pair that claims the same sequence', async () => {
    const { coordinator, advances } = fixture();
    await coordinator.bind({ ...W1, incarnationSeq: 1 });
    await expect(coordinator.bind({ ...W2, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'stale_incarnation',
    });
    expect(advances).toHaveLength(1);
  });

  it('retries a confirmed non-hosted session immediately, so a live adoption binds at once', async () => {
    let adopted = false;
    const { coordinator, advances, values } = fixture({
      answer: () =>
        adopted
          ? { ok: true, producerEpoch: 1 }
          : { ok: false, kind: 'not_hosted', code: '200:session_type_conflict' },
    });
    await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'not_hosted',
    });
    // The watermark is kept, but it never suppresses a later bind for the same incarnation.
    expect(values.get(KEY)).toMatchObject({ ...W1, producerEpoch: null, incarnationSeq: 1 });
    expect(coordinator.readVerified(W1)).toEqual({ kind: 'none' });

    // The backfill adopts the session; the very next bind retries and commits epoch 1 with no
    // wait and no wrapper restart.
    adopted = true;
    await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 1,
    });
    expect(advances).toHaveLength(2);
    expect(coordinator.readVerified(W1)).toEqual({ kind: 'bound', producerEpoch: 1 });
  });

  it('still fences a resumed older incarnation after a confirmed non-hosted record', async () => {
    const { coordinator, advances } = fixture({
      answer: () => ({ ok: false, kind: 'not_hosted', code: '200:session_type_conflict' }),
    });
    await coordinator.bind({ ...W1, incarnationSeq: 1 });
    await coordinator.bind({ ...W2, incarnationSeq: 2 });
    await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'stale_incarnation',
    });
    expect(advances).toHaveLength(2);
  });

  it('reports an unavailable dependency without recording a decision', async () => {
    const { coordinator, advances, values } = fixture({
      answer: () => ({ ok: false, kind: 'unavailable', code: '503:auth_unavailable' }),
    });
    await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'unavailable',
      code: '503:auth_unavailable',
    });
    expect(values.size).toBe(0);
    expect(coordinator.readVerified(W1)).toEqual({ kind: 'none' });
    await coordinator.bind({ ...W1, incarnationSeq: 1 });
    expect(advances).toHaveLength(2);
  });

  it('records one terminal refusal with one identifier-free warning, and clears it on confirmation', () => {
    const { values, storage } = refusalStorage();
    recordHostedRefusal(storage, 'tenant_budget_exceeded');
    recordHostedRefusal(storage, 'tenant_budget_exceeded');

    expect(readHostedRefusal(storage)).toBe('tenant_budget_exceeded');
    expect(logControlDiagnostic).toHaveBeenCalledOnce();
    // The warning names the stable code only: no session, user, tenant or sandbox identifier.
    expect(vi.mocked(logControlDiagnostic).mock.calls[0]).toEqual([
      'session_hosted_storage_limit',
      { reason: 'tenant_budget_exceeded' },
      'warn',
    ]);

    // A confirmed hosted row drops the record, so later uploads attach its producer.
    clearHostedRefusal(storage);
    expect(values.has(SESSION_SYNC_HOSTED_REFUSAL_KEY)).toBe(false);
    expect(readHostedRefusal(storage)).toBeUndefined();
  });

  it('discards an unreadable stored binding instead of trusting it', async () => {
    const { coordinator, values } = fixture();
    values.set(KEY, { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-1', producerEpoch: 1 });
    expect(coordinator.readVerified(W1)).toEqual({ kind: 'none' });
  });
});

describe('upload lease ownership', () => {
  const roots = [
    { kiloSessionId: 'ses_a', cloudAgentSessionId: 'workspace_a' },
    { kiloSessionId: 'ses_b', cloudAgentSessionId: 'workspace_b' },
  ];

  it('binds each sibling root to its own session and ignores descendants', () => {
    expect(
      uploadLeaseOwner({
        kiloSessionId: 'ses_a',
        selfKiloSessionId: 'ses_a',
        selfCloudAgentSessionId: 'workspace_a',
        memberRoots: roots,
      })
    ).toEqual({ kind: 'self' });
    expect(
      uploadLeaseOwner({
        kiloSessionId: 'ses_b',
        selfKiloSessionId: 'ses_a',
        selfCloudAgentSessionId: 'workspace_a',
        memberRoots: roots,
      })
    ).toEqual({ kind: 'sibling', cloudAgentSessionId: 'workspace_b' });
    expect(
      uploadLeaseOwner({
        kiloSessionId: undefined,
        selfKiloSessionId: 'ses_a',
        selfCloudAgentSessionId: 'workspace_a',
        memberRoots: roots,
      })
    ).toEqual({ kind: 'self' });
    expect(
      uploadLeaseOwner({
        kiloSessionId: 'ses_child',
        selfKiloSessionId: 'ses_a',
        selfCloudAgentSessionId: 'workspace_a',
        memberRoots: roots,
      })
    ).toEqual({ kind: 'descendant' });
  });

  it('maps a verified read to attach, omit or ensure', () => {
    expect(uploadLeaseAction({ kind: 'bound', producerEpoch: 4 })).toEqual({
      kind: 'attach',
      producerEpoch: 4,
    });
    expect(uploadLeaseAction({ kind: 'not_hosted' })).toEqual({ kind: 'omit' });
    // A pair from another incarnation is resolved against the Sandbox DO's current incarnation:
    // a restart may have skipped or failed its bind, so the cache alone cannot deny the upload.
    expect(uploadLeaseAction({ kind: 'stale' })).toEqual({ kind: 'ensure' });
    expect(uploadLeaseAction({ kind: 'none' })).toEqual({ kind: 'ensure' });
  });

  it('recovers a skipped restart bind without another restart and denies only an old caller', () => {
    // The cached lease still names W1 while the live wrapper is W2 at epoch 2.
    expect(uploadLeaseAction({ kind: 'stale' })).toEqual({ kind: 'ensure' });
    expect(
      uploadLeaseFromBind({
        verified: W2,
        result: { kind: 'bound', ...W2, producerEpoch: 2 },
        leaseConfigured: true,
      })
    ).toEqual({ kind: 'attach', producerEpoch: 2 });
    expect(
      uploadLeaseFromBind({
        verified: W1,
        result: { kind: 'bound', ...W2, producerEpoch: 2 },
        leaseConfigured: true,
      })
    ).toEqual({ kind: 'deny' });
  });
});

describe('upload lease bind decision', () => {
  const verified = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-1' };
  const bound = (producerEpoch: number): SessionSyncLeaseBindResult => ({
    kind: 'bound',
    ...verified,
    producerEpoch,
  });
  const notHosted: SessionSyncLeaseBindResult = { kind: 'not_hosted', ...verified };

  it('attaches a matching committed epoch', () => {
    expect(uploadLeaseFromBind({ verified, result: bound(1), leaseConfigured: true })).toEqual({
      kind: 'attach',
      producerEpoch: 1,
    });
  });

  it('omits the producer for a matching non-hosted session instead of failing the upload', () => {
    expect(uploadLeaseFromBind({ verified, result: notHosted, leaseConfigured: true })).toEqual({
      kind: 'omit',
    });
  });

  it('denies an answer for another incarnation', () => {
    expect(
      uploadLeaseFromBind({
        verified,
        result: {
          kind: 'bound',
          allocationID: 'alloc-a',
          wrapperInstanceID: 'wrapper-2',
          producerEpoch: 2,
        },
        leaseConfigured: true,
      })
    ).toEqual({ kind: 'deny' });
    expect(
      uploadLeaseFromBind({
        verified,
        result: {
          kind: 'not_hosted',
          allocationID: 'alloc-a',
          wrapperInstanceID: 'wrapper-2',
        },
        leaseConfigured: true,
      })
    ).toEqual({ kind: 'deny' });
    expect(
      uploadLeaseFromBind({
        verified,
        result: { kind: 'stale_incarnation' },
        leaseConfigured: true,
      })
    ).toEqual({ kind: 'deny' });
  });

  it('retries an unavailable bind only when the deployment is configured', () => {
    expect(
      uploadLeaseFromBind({ verified, result: { kind: 'unavailable' }, leaseConfigured: true })
    ).toEqual({ kind: 'retry' });
    expect(
      uploadLeaseFromBind({ verified, result: { kind: 'unavailable' }, leaseConfigured: false })
    ).toEqual({ kind: 'omit' });
  });
});

describe('hosted lease resilience under injected faults', () => {
  it('coalesces concurrent binds during a seeded 429/502 burst and recovers on the first attempt', async () => {
    vi.useFakeTimers();
    try {
      const burst = seededStatusBurst(0x5eed1101);
      expect(new Set(burst)).toEqual(new Set(['429', '502']));
      const observed: Array<{
        expectedEpoch: number | null;
        signal: AbortSignal;
        timeoutMs: number;
      }> = [];
      let calls = 0;
      const { coordinator, values } = resilienceFixture(async call => {
        observed.push({
          expectedEpoch: call.expectedEpoch,
          signal: call.signal,
          timeoutMs: call.timeoutMs,
        });
        const fault = burst[calls];
        calls += 1;
        if (fault === '429') {
          return { ok: false, kind: 'unavailable', code: '429:rate_limited' };
        }
        if (fault === '502') {
          return { ok: false, kind: 'unavailable', code: '502:bad_gateway' };
        }
        return { ok: true, producerEpoch: 1 };
      });
      const refusal = (status: '429' | '502') =>
        status === '429'
          ? { kind: 'unavailable' as const, code: '429:rate_limited' }
          : { kind: 'unavailable' as const, code: '502:bad_gateway' };

      const firstBatch = Promise.all([
        coordinator.bind({ ...W1, incarnationSeq: 1 }),
        coordinator.bind({ ...W1, incarnationSeq: 1 }),
        coordinator.bind({ ...W1, incarnationSeq: 1 }),
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      await expect(firstBatch).resolves.toEqual([
        refusal(burst[0]),
        refusal(burst[0]),
        refusal(burst[0]),
      ]);

      const retryBatch = Promise.all([
        coordinator.bind({ ...W1, incarnationSeq: 1 }),
        coordinator.bind({ ...W1, incarnationSeq: 1 }),
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(2);
      await expect(retryBatch).resolves.toEqual([refusal(burst[1]), refusal(burst[1])]);

      const recovered = coordinator.bind({ ...W1, incarnationSeq: 1 });
      await vi.advanceTimersByTimeAsync(0);
      await expect(recovered).resolves.toEqual({ kind: 'bound', producerEpoch: 1 });
      expect(calls).toBe(3);
      expect(observed).toHaveLength(3);
      expect(observed.every(call => call.signal instanceof AbortSignal)).toBe(true);
      expect(
        observed.every(call => call.timeoutMs > 0 && call.timeoutMs <= HOSTED_LEASE_BIND_MS)
      ).toBe(true);
      expect(values.get(KEY)).toMatchObject({ ...W1, producerEpoch: 1, incarnationSeq: 1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts timed-out waiters, aborts the attempt signal, and starts fresh once a stall clears', async () => {
    vi.useFakeTimers();
    try {
      const stalled = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const calls: Array<{ signal: AbortSignal; timeoutMs: number }> = [];
      const { coordinator, values } = resilienceFixture(async call => {
        calls.push({ signal: call.signal, timeoutMs: call.timeoutMs });
        if (calls.length === 1) return stalled.promise;
        return { ok: true, producerEpoch: 2 };
      });

      const results: HostedLeaseDecision[] = [];
      void coordinator.bind({ ...W1, incarnationSeq: 1 }).then(decision => results.push(decision));
      void coordinator.bind({ ...W1, incarnationSeq: 1 }).then(decision => results.push(decision));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.signal.aborted).toBe(false);
      expect(calls[0]?.timeoutMs).toBe(HOSTED_LEASE_BIND_MS);

      await vi.advanceTimersByTimeAsync(HOSTED_LEASE_BIND_MS - 1);
      expect(results).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(results).toEqual([
        { kind: 'unavailable', code: 'timeout' },
        { kind: 'unavailable', code: 'timeout' },
      ]);
      expect(calls[0]?.signal.aborted).toBe(true);
      expect(calls).toHaveLength(1);

      // The non-abortable backend is still stalled; the next bind must not queue behind it.
      let recoveredDecision: HostedLeaseDecision | undefined;
      void coordinator.bind({ ...W1, incarnationSeq: 1 }).then(decision => {
        recoveredDecision = decision;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(recoveredDecision).toEqual({ kind: 'bound', producerEpoch: 2 });
      expect(calls).toHaveLength(2);

      // The late response from the timed-out older attempt cannot regress the committed epoch.
      stalled.resolve({ ok: true, producerEpoch: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(values.get(KEY)).toMatchObject({ ...W1, producerEpoch: 2, incarnationSeq: 1 });
      expect(calls).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts an expired pending incarnation so it never executes after a stalled attempt clears', async () => {
    vi.useFakeTimers();
    try {
      const activeStall = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const calls: Array<{
        allocationID: string;
        wrapperInstanceID: string;
        expectedEpoch: number | null;
      }> = [];
      const { coordinator, values } = resilienceFixture(async call => {
        calls.push({
          allocationID: call.allocationID,
          wrapperInstanceID: call.wrapperInstanceID,
          expectedEpoch: call.expectedEpoch,
        });
        if (calls.length === 1) return activeStall.promise;
        return { ok: true, producerEpoch: 2 };
      });

      const w1 = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      let w2Decision: HostedLeaseDecision | undefined;
      void coordinator.bind({ ...W2, incarnationSeq: 2 }, { timeoutMs: 3_000 }).then(decision => {
        w2Decision = decision;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(w2Decision).toEqual({ kind: 'unavailable', code: 'timeout' });
      expect(calls).toHaveLength(1);

      activeStall.resolve({ ok: true, producerEpoch: 1 });
      await vi.advanceTimersByTimeAsync(0);
      await expect(w1).resolves.toEqual({ kind: 'bound', producerEpoch: 1 });
      expect(calls).toHaveLength(1);
      expect(values.get(KEY)).toMatchObject({ ...W1, producerEpoch: 1, incarnationSeq: 1 });

      const recovered = coordinator.bind({ ...W2, incarnationSeq: 2 }, { timeoutMs: 3_000 });
      await vi.advanceTimersByTimeAsync(0);
      await expect(recovered).resolves.toEqual({ kind: 'bound', producerEpoch: 2 });
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        allocationID: W2.allocationID,
        wrapperInstanceID: W2.wrapperInstanceID,
        expectedEpoch: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('supersedes an older pending incarnation and fences older callers immediately', async () => {
    vi.useFakeTimers();
    try {
      const activeStall = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const W3 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-3' };
      const calls: Array<{ wrapperInstanceID: string; expectedEpoch: number | null }> = [];
      const { coordinator, values } = resilienceFixture(async call => {
        calls.push({
          wrapperInstanceID: call.wrapperInstanceID,
          expectedEpoch: call.expectedEpoch,
        });
        if (calls.length === 1) return activeStall.promise;
        return { ok: true, producerEpoch: calls.length };
      });

      const w1 = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);
      let pending2Decision: HostedLeaseDecision | undefined;
      void coordinator.bind({ ...W2, incarnationSeq: 2 }, { timeoutMs: 10_000 }).then(decision => {
        pending2Decision = decision;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);

      const pending3 = coordinator.bind({ ...W3, incarnationSeq: 3 }, { timeoutMs: 10_000 });
      let olderDecision: HostedLeaseDecision | undefined;
      void coordinator.bind({ ...W1, incarnationSeq: 1 }).then(decision => {
        olderDecision = decision;
      });
      await vi.advanceTimersByTimeAsync(0);
      // An older pending incarnation is superseded and an older caller is refused without I/O.
      expect(pending2Decision).toEqual({ kind: 'stale_incarnation' });
      expect(olderDecision).toEqual({ kind: 'stale_incarnation' });
      expect(calls).toHaveLength(1);

      activeStall.resolve({ ok: true, producerEpoch: 1 });
      await vi.advanceTimersByTimeAsync(0);
      await expect(w1).resolves.toEqual({ kind: 'bound', producerEpoch: 1 });
      await expect(pending3).resolves.toEqual({ kind: 'bound', producerEpoch: 2 });
      expect(calls.map(call => call.wrapperInstanceID)).toEqual(['wrapper-1', 'wrapper-3']);
      expect(calls[1]?.expectedEpoch).toBe(1);
      expect(values.get(KEY)).toMatchObject({ ...W3, producerEpoch: 2, incarnationSeq: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels one waiter on abort without aborting an attempt that still has a live waiter', async () => {
    vi.useFakeTimers();
    try {
      const stalled = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const signals: AbortSignal[] = [];
      const { coordinator } = resilienceFixture(async call => {
        signals.push(call.signal);
        return stalled.promise;
      });

      const controller = new AbortController();
      let cancelledDecision: HostedLeaseDecision | undefined;
      void coordinator
        .bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 10_000, signal: controller.signal })
        .then(decision => {
          cancelledDecision = decision;
        });
      const live = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(signals).toHaveLength(1);

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(cancelledDecision).toEqual({ kind: 'unavailable', code: 'timeout' });
      expect(signals[0]?.aborted).toBe(false);

      stalled.resolve({ ok: true, producerEpoch: 1 });
      await vi.advanceTimersByTimeAsync(0);
      await expect(live).resolves.toEqual({ kind: 'bound', producerEpoch: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('fences a replay of a committed older binding while a newer incarnation is in flight', async () => {
    vi.useFakeTimers();
    try {
      const w2Stall = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const calls: string[] = [];
      const { coordinator, values } = resilienceFixture(async call => {
        calls.push(call.wrapperInstanceID);
        if (call.wrapperInstanceID === W1.wrapperInstanceID) {
          return { ok: true, producerEpoch: 1 };
        }
        return w2Stall.promise;
      });

      await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
        kind: 'bound',
        producerEpoch: 1,
      });
      const w2 = coordinator.bind({ ...W2, incarnationSeq: 2 }, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([W1.wrapperInstanceID, W2.wrapperInstanceID]);

      // Storage still holds W1's committed binding, but W2 is now the active incarnation.
      await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
        kind: 'stale_incarnation',
      });

      w2Stall.resolve({ ok: true, producerEpoch: 2 });
      await vi.advanceTimersByTimeAsync(0);
      await expect(w2).resolves.toEqual({ kind: 'bound', producerEpoch: 2 });
      expect(values.get(KEY)).toMatchObject({ ...W2, producerEpoch: 2, incarnationSeq: 2 });
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a later longer-budget waiter a fresh attempt after the earlier deadline', async () => {
    vi.useFakeTimers();
    try {
      const calls: Array<{ signal: AbortSignal; timeoutMs: number }> = [];
      const { coordinator, values } = resilienceFixture(async call => {
        calls.push({ signal: call.signal, timeoutMs: call.timeoutMs });
        if (calls.length === 1) {
          return await new Promise<HostedLeaseAdvanceOutcome>(resolve => {
            call.signal.addEventListener(
              'abort',
              () => resolve({ ok: false, kind: 'unavailable', code: 'timeout' }),
              { once: true }
            );
          });
        }
        return { ok: true, producerEpoch: 1 };
      });

      const short = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      const long = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 3_000 });

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(short).resolves.toEqual({ kind: 'unavailable', code: 'timeout' });
      await expect(long).resolves.toEqual({ kind: 'bound', producerEpoch: 1 });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.signal.aborted).toBe(true);
      expect(calls[1]?.timeoutMs).toBeGreaterThan(1_000);
      expect(calls[1]?.timeoutMs).toBeLessThanOrEqual(3_000);
      expect(values.get(KEY)).toMatchObject({ ...W1, producerEpoch: 1, incarnationSeq: 1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts a fresh attempt for a longer waiter when the backend reports timeout early', async () => {
    vi.useFakeTimers();
    try {
      const first = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const calls: number[] = [];
      const { coordinator, values } = resilienceFixture(async call => {
        calls.push(call.timeoutMs);
        if (calls.length === 1) return first.promise;
        return { ok: true, producerEpoch: 1 };
      });

      const short = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(0);
      const long = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 3_000 });
      first.resolve({ ok: false, kind: 'unavailable', code: 'timeout' });

      await expect(short).resolves.toEqual({ kind: 'unavailable', code: 'timeout' });
      await expect(long).resolves.toEqual({ kind: 'bound', producerEpoch: 1 });
      expect(calls).toHaveLength(2);
      expect(calls[0]).toBe(1_000);
      expect(calls[1]).toBeGreaterThan(1_000);
      expect(calls[1]).toBeLessThanOrEqual(3_000);
      expect(values.get(KEY)).toMatchObject({ ...W1, producerEpoch: 1, incarnationSeq: 1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds each coalesced waiter by its own deadline when the backend settles late', async () => {
    vi.useFakeTimers();
    try {
      const stalled = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const { coordinator, values } = resilienceFixture(async () => stalled.promise);
      const long = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);
      const short = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 1_000 });

      // Move the clock past only the short waiter's deadline without firing its timer.
      vi.setSystemTime(Date.now() + 1_001);
      stalled.resolve({ ok: true, producerEpoch: 1 });
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();

      await expect(short).resolves.toEqual({ kind: 'unavailable', code: 'timeout' });
      await expect(long).resolves.toEqual({ kind: 'bound', producerEpoch: 1 });
      expect(values.get(KEY)).toMatchObject({ ...W1, producerEpoch: 1, incarnationSeq: 1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds an expired waiter even when the coalesced backend rejects late', async () => {
    vi.useFakeTimers();
    try {
      const stalled = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const { coordinator } = resilienceFixture(async () => stalled.promise);
      const long = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);
      const short = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 1_000 });

      vi.setSystemTime(Date.now() + 1_001);
      stalled.reject(new Error('backend failed'));
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();

      await expect(short).resolves.toEqual({ kind: 'unavailable', code: 'timeout' });
      await expect(long).rejects.toThrow('backend failed');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles an older live bind as stale when a newer timed-out attempt commits first', async () => {
    vi.useFakeTimers();
    try {
      const newer = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const older = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const calls: string[] = [];
      const { coordinator, values } = resilienceFixture(async call => {
        calls.push(call.wrapperInstanceID);
        return call.wrapperInstanceID === W2.wrapperInstanceID ? newer.promise : older.promise;
      });

      const timedOut = coordinator.bind({ ...W2, incarnationSeq: 2 }, { timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([W2.wrapperInstanceID]);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(timedOut).resolves.toEqual({ kind: 'unavailable', code: 'timeout' });
      expect(values.size).toBe(0);

      // Storage is empty, so the older incarnation starts a fresh live attempt.
      const live = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([W2.wrapperInstanceID, W1.wrapperInstanceID]);

      // The newer timed-out attempt resolves late and commits its watermark first.
      newer.resolve({ ok: true, producerEpoch: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(values.get(KEY)).toMatchObject({ ...W2, producerEpoch: 2, incarnationSeq: 2 });

      // The older live attempt cannot write over the newer watermark and must not report bound.
      older.resolve({ ok: true, producerEpoch: 1 });
      await vi.advanceTimersByTimeAsync(0);
      await expect(live).resolves.toEqual({ kind: 'stale_incarnation' });
      expect(values.get(KEY)).toMatchObject({ ...W2, producerEpoch: 2, incarnationSeq: 2 });
      expect(calls).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles an older live not_hosted bind as stale when a newer watermark already committed', async () => {
    vi.useFakeTimers();
    try {
      const newer = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const older = Promise.withResolvers<HostedLeaseAdvanceOutcome>();
      const { coordinator, values } = resilienceFixture(async call =>
        call.wrapperInstanceID === W2.wrapperInstanceID ? newer.promise : older.promise
      );
      const notHosted = {
        ok: false as const,
        kind: 'not_hosted' as const,
        code: '200:session_type_conflict',
      };

      const timedOut = coordinator.bind({ ...W2, incarnationSeq: 2 }, { timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(timedOut).resolves.toEqual({ kind: 'unavailable', code: 'timeout' });

      const live = coordinator.bind({ ...W1, incarnationSeq: 1 }, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);

      // The late newer refusal records the monotonic incarnation watermark first.
      newer.resolve(notHosted);
      await vi.advanceTimersByTimeAsync(0);
      expect(values.get(KEY)).toMatchObject({
        ...W2,
        producerEpoch: null,
        incarnationSeq: 2,
      });

      older.resolve(notHosted);
      await vi.advanceTimersByTimeAsync(0);
      await expect(live).resolves.toEqual({ kind: 'stale_incarnation' });
      expect(values.get(KEY)).toMatchObject({
        ...W2,
        producerEpoch: null,
        incarnationSeq: 2,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('bounded lease binds for one sandbox hello', () => {
  it('finishes several stalled binds at one shared deadline and skips the rest', async () => {
    let clock = 1_000;
    const started: number[] = [];
    const budgets: number[] = [];
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    const result = await bindWithinDeadline({
      items,
      deadlineAt: clock + 60,
      concurrency: 4,
      now: () => clock,
      // Each bind "stalls" until the shared deadline elapses, as a slow Session Sync would.
      bind: async (item, timeoutMs) => {
        started.push(item);
        budgets.push(timeoutMs);
        await Promise.resolve();
        clock = 1_060;
      },
    });
    expect(budgets).toEqual([60, 60, 60, 60]);
    expect(result.started).toBe(4);
    expect(result.skipped).toBe(4);
    expect(started).toEqual([1, 2, 3, 4]);
  });

  it('binds every chat when the deadline allows it and gives each the remaining budget', async () => {
    const startedAt = Date.now();
    const budgets: number[] = [];
    const result = await bindWithinDeadline({
      items: ['a', 'b', 'c'],
      deadlineAt: startedAt + 1_000,
      bind: async (_item, timeoutMs) => {
        budgets.push(timeoutMs);
      },
    });
    expect(result).toEqual({ started: 3, skipped: 0 });
    expect(budgets).toHaveLength(3);
    expect(budgets.every(budget => budget > 0 && budget <= 1_000)).toBe(true);
  });

  it('never rejects the hello when one chat bind fails', async () => {
    await expect(
      bindWithinDeadline({
        items: [1, 2, 3],
        deadlineAt: Date.now() + 1_000,
        bind: async item => {
          if (item === 2) throw new Error('bind failed');
        },
      })
    ).resolves.toEqual({ started: 3, skipped: 0 });
  });
});
