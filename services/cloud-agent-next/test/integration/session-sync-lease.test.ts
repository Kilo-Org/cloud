import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { SESSION_SYNC_LEASE_KEY } from '../../src/session-sync-hosted-lease.js';
import { sessionDoName } from '../../src/session-identity.js';

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;
const OWNER = 'user_lease_owner';
const WORKSPACE_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const UNBOUND_WORKSPACE_ID = 'workspace_22222222-2222-4222-8222-222222222222';
const SIBLING_WORKSPACE_ID = 'workspace_33333333-3333-4333-8333-333333333333';
const W1 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-1' };
const W2 = { allocationID: 'alloc-a', wrapperInstanceID: 'wrapper-2' };

async function stubWithBinding(binding: unknown) {
  const stub = sessions.getByName(sessionDoName(OWNER, WORKSPACE_ID));
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.kv.put(SESSION_SYNC_LEASE_KEY, binding);
  });
  return stub;
}

describe('Session Sync hosted lease reads', () => {
  it('answers the live incarnation, refuses a resumed older one, and never advances it', async () => {
    // W2's hello committed epoch 2; W1 is the paused, replaced wrapper.
    const stub = await stubWithBinding({
      ...W2,
      producerEpoch: 2,
      incarnationSeq: 2,
    });

    await expect(stub.readHostedProducer(W2)).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 2,
    });
    await expect(stub.readHostedProducer(W1)).resolves.toEqual({ kind: 'stale' });

    // A resumed W1 bind with its old sequence is refused without touching Session Sync, and the
    // stored live incarnation is untouched, so the epoch cannot advance to 3 for a dead wrapper.
    await expect(stub.ensureHostedLease({ ...W1, incarnationSeq: 1 })).resolves.toEqual({
      kind: 'stale_incarnation',
    });
    // A replay of the live incarnation answers its committed epoch without a call.
    await expect(stub.ensureHostedLease({ ...W2, incarnationSeq: 2 })).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 2,
    });
    await expect(stub.readHostedProducer(W2)).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 2,
    });
  });

  it('keeps each sibling chat epoch for the same verified incarnation', async () => {
    // Two chats of one workspace share the sandbox incarnation but hold their own lease:
    // chat A is at epoch 3 and sibling B at epoch 1. An upload for B must present B's epoch.
    const chatA = await stubWithBinding({ ...W2, producerEpoch: 3, incarnationSeq: 2 });
    const siblingB = sessions.getByName(sessionDoName(OWNER, SIBLING_WORKSPACE_ID));
    await runInDurableObject(siblingB, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, { ...W2, producerEpoch: 1, incarnationSeq: 2 });
    });
    await expect(chatA.readHostedProducer(W2)).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 3,
    });
    await expect(siblingB.readHostedProducer(W2)).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 1,
    });
  });

  it('treats a confirmed non-hosted record as unbound, then reads the adopted epoch without a restart', async () => {
    // A pre-adoption idle_90d session keeps only the incarnation watermark. The upload
    // resolution must see no lease (so it asks the Sandbox DO) instead of reporting not_hosted,
    // and the next bind after the backfill adoption commits epoch 1 for the same incarnation.
    const stub = await stubWithBinding({ ...W2, producerEpoch: null, incarnationSeq: 2 });
    await expect(stub.readHostedProducer(W2)).resolves.toEqual({ kind: 'none' });
    // A newer wrapper still fences the older one while the watermark has no epoch.
    await expect(stub.readHostedProducer(W1)).resolves.toEqual({ kind: 'stale' });

    // The backfill adopts the session; the very next bind for the same wrapper answers epoch 1
    // (a live adoption, no wrapper restart), and every later read is bound.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, { ...W2, producerEpoch: 1, incarnationSeq: 2 });
    });
    await expect(stub.readHostedProducer(W2)).resolves.toEqual({
      kind: 'bound',
      producerEpoch: 1,
    });
  });

  it('reports no binding for a session that was never bound', async () => {
    const stub = sessions.getByName(sessionDoName(OWNER, UNBOUND_WORKSPACE_ID));
    await expect(stub.readHostedProducer(W1)).resolves.toEqual({ kind: 'none' });
  });
});
