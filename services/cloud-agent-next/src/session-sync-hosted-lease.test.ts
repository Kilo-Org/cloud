import { describe, expect, it } from 'vitest';
import {
  createHostedLeaseCoordinator,
  HOSTED_LEASE_NOT_HOSTED_RETRY_MS,
  uploadLeaseAction,
  uploadLeaseOwner,
  type HostedLeaseAdvanceOutcome,
} from './session-sync-hosted-lease';

const KEY = 'session_sync_hosted_lease';
const W1 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-1' };
const W2 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-2' };

function fixture(input?: {
  now?: number;
  answer?: (call: {
    allocationID: string;
    expectedEpoch: number | null;
  }) => HostedLeaseAdvanceOutcome;
}) {
  const values = new Map<string, unknown>();
  let clock = input?.now ?? 1_000;
  const advances: { allocationID: string; expectedEpoch: number | null; transitionId: string }[] =
    [];
  const coordinator = createHostedLeaseCoordinator({
    key: KEY,
    now: () => clock,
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
  return {
    coordinator,
    advances,
    values,
    setNow: (value: number) => {
      clock = value;
    },
  };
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

  it('records a confirmed non-hosted session briefly and retries the bind after it lapses', async () => {
    const { coordinator, advances, setNow } = fixture({
      answer: () => ({ ok: false, kind: 'not_hosted', code: '200:session_type_conflict' }),
    });
    await expect(coordinator.bind({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'not_hosted',
    });
    expect(coordinator.readVerified(W1)).toEqual({ kind: 'not_hosted' });
    await coordinator.bind({ ...W1, incarnationSeq: 1 });
    expect(advances).toHaveLength(1);

    // After the retry window an adopted session is discovered instead of staying suppressed.
    setNow(1_000 + HOSTED_LEASE_NOT_HOSTED_RETRY_MS + 1);
    expect(coordinator.readVerified(W1)).toEqual({ kind: 'none' });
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

  it('maps a verified read to attach, omit, deny or ensure', () => {
    expect(uploadLeaseAction({ kind: 'bound', producerEpoch: 4 })).toEqual({
      kind: 'attach',
      producerEpoch: 4,
    });
    expect(uploadLeaseAction({ kind: 'not_hosted' })).toEqual({ kind: 'omit' });
    expect(uploadLeaseAction({ kind: 'stale' })).toEqual({ kind: 'deny' });
    expect(uploadLeaseAction({ kind: 'none' })).toEqual({ kind: 'ensure' });
  });
});
