import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));

import { logControlDiagnostic } from './sandbox-control/diagnostics.js';
import {
  bindWithinDeadline,
  clearHostedRefusal,
  createHostedLeaseCoordinator,
  readHostedRefusal,
  recordHostedRefusal,
  SESSION_SYNC_HOSTED_REFUSAL_KEY,
  uploadLeaseAction,
  uploadLeaseFromBind,
  uploadLeaseOwner,
  type HostedLeaseAdvanceOutcome,
  type SessionSyncLeaseBindResult,
} from './session-sync-hosted-lease';

const KEY = 'session_sync_hosted_lease';
const W1 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-1' };
const W2 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-2' };

beforeEach(() => {
  vi.mocked(logControlDiagnostic).mockClear();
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
