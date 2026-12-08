import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import { blobs, session } from '../../src/db/sqlite-schema';
import { usage } from '../../src/db/tenant-sqlite-schema';
import { getSessionSyncDOStub, RETENTION_MS } from '../../src/dos/SessionSyncDO';
import { getTenantStub } from '../../src/dos/SessionSyncTenantDO';
import type { Principal } from '../../src/protocol';
import { batch, newSessionID, personal, sha256, testEnv } from '../helpers';
import {
  eraseStsConfig,
  serviceAuthorization,
  stubEraseKeySet,
  testSigner,
  type TestSigner,
} from './sts-token-fixture';

const ALLOCATION_A = 'alloc-a';
const ALLOCATION_B = 'alloc-b';
const PLATFORM = 'web';

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});
beforeEach(() => stubEraseKeySet(signer));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function precreateRequest(
  principal: Principal,
  overrides: Partial<{
    allocationID: string;
    cloudAgentSessionId: string;
    createdOnPlatform: string;
    title: string;
  }> = {}
) {
  return { version: 1 as const, principal, ...overrides };
}

async function precreated(
  principal: Principal,
  overrides: Parameters<typeof precreateRequest>[1] = {}
) {
  const sessionID = newSessionID();
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
  const response = await stub.precreateHostedSession({
    sessionID,
    request: precreateRequest(principal, { allocationID: ALLOCATION_A, ...overrides }),
  });
  if (!response.ok) throw new Error(`precreate failed: ${response.error.code}`);
  return { sessionID, stub, sourceID: crypto.randomUUID() };
}

function producer(allocationID: string, producerEpoch?: number) {
  return { allocationID, ...(producerEpoch === undefined ? {} : { producerEpoch }) };
}

async function meta(stub: ReturnType<typeof getSessionSyncDOStub>) {
  return runInDurableObject(stub, (_instance, state) =>
    drizzle(state.storage).select().from(session).get()
  );
}

async function tenantUsage(principal: Principal) {
  return runInDurableObject(
    getTenantStub(testEnv, { type: 'user', id: principal.userID }),
    (_instance, state) => drizzle(state.storage).select().from(usage).where(eq(usage.id, 1)).get()
  );
}

describe('hosted precreate', () => {
  it('reserves admission before the row and replays an identical binding', async () => {
    const principal = personal(`hosted-precreate-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const request = precreateRequest(principal, {
      allocationID: ALLOCATION_A,
      cloudAgentSessionId: 'cloud-1',
      createdOnPlatform: PLATFORM,
      title: 'First chat',
    });

    expect(await stub.precreateHostedSession({ sessionID, request })).toMatchObject({
      ok: true,
      value: {
        created: true,
        session: {
          sessionID,
          creatorID: principal.userID,
          producerEpoch: 1,
          hostedAllocationID: ALLOCATION_A,
          sourceID: null,
          retentionPolicy: 'hosted_explicit',
          cloudAgentSessionId: 'cloud-1',
          createdOnPlatform: PLATFORM,
          title: 'First chat',
          deleted: false,
        },
      },
    });
    expect(await tenantUsage(principal)).toMatchObject({ sessions: 1 });

    expect(await stub.precreateHostedSession({ sessionID, request })).toMatchObject({
      ok: true,
      value: { created: false, session: { producerEpoch: 1, sourceID: null } },
    });
    // A different allocation or Cloud Agent binding is a conflict, never a takeover.
    for (const conflicting of [
      { ...request, allocationID: ALLOCATION_B },
      { ...request, cloudAgentSessionId: 'cloud-2' },
    ]) {
      expect(await stub.precreateHostedSession({ sessionID, request: conflicting })).toMatchObject({
        ok: false,
        error: { code: 'source_conflict' },
      });
    }
  });

  it('refuses to recreate a deleted session and keeps an unrelated local session untouched', async () => {
    const principal = personal(`hosted-deleted-${crypto.randomUUID()}`);
    const { sessionID, stub } = await precreated(principal);
    expect(
      await stub.deleteHostedSession({
        sessionID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: true, value: { session: { deleted: true } } });
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: precreateRequest(principal, { allocationID: ALLOCATION_A }),
      })
    ).toMatchObject({ ok: false, error: { code: 'session_deleted' } });

    const localID = newSessionID();
    const local = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID: localID });
    const sourceID = crypto.randomUUID();
    expect(
      await local.register({
        principal,
        sessionID: localID,
        request: { version: 1, sourceID },
      })
    ).toMatchObject({ ok: true, value: { created: true } });
    expect(
      await local.precreateHostedSession({
        sessionID: localID,
        request: precreateRequest(principal, { allocationID: ALLOCATION_A }),
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  });
});

describe('authenticated producer adoption', () => {
  it('refuses a human or a wrong allocation and adopts only the matching lease', async () => {
    const principal = personal(`hosted-adopt-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    const register = (producerInput?: unknown) =>
      stub.register({ principal, sessionID, request: { version: 1, sourceID } }, producerInput);

    expect(await register()).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(await register(producer(ALLOCATION_B, 1))).toMatchObject({
      ok: false,
      error: { code: 'producer_fenced' },
    });
    expect(await register(producer(ALLOCATION_A, 0))).toMatchObject({
      ok: false,
      error: { code: 'producer_fenced' },
    });
    expect(await register(producer(ALLOCATION_A, 1))).toMatchObject({
      ok: true,
      value: { created: false, state: { sourceID } },
    });
    // The same allocation and source replay without a second binding.
    expect(await register(producer(ALLOCATION_A, 1))).toMatchObject({
      ok: true,
      value: { created: false, state: { sourceID } },
    });
    expect(await register(producer(ALLOCATION_A, 1))).toEqual(
      await register(producer(ALLOCATION_A, 1))
    );
    // A hosted allocation never creates a session on its own.
    const missingID = newSessionID();
    const missing = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: missingID,
    });
    expect(
      await missing.register(
        { principal, sessionID: missingID, request: { version: 1, sourceID } },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: false, error: { code: 'session_not_found' } });
  });

  it('requires the producer epoch on every hosted write', async () => {
    const principal = personal(`hosted-epoch-required-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    const register = (producerInput: unknown) =>
      stub.register({ principal, sessionID, request: { version: 1, sourceID } }, producerInput);

    expect(await register({ allocationID: ALLOCATION_A })).toMatchObject({
      ok: false,
      error: { code: 'producer_fenced' },
    });
    expect(await register(producer(ALLOCATION_A, 1))).toMatchObject({ ok: true });

    const body = JSON.stringify(
      batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'one' }])
    );
    expect(
      await stub.applyBatch({ principal, sessionID, body }, { allocationID: ALLOCATION_A })
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(
      await stub.setStatus(
        { principal, sessionID, request: { version: 1, sourceID, after: 0, status: 'busy' } },
        { allocationID: ALLOCATION_A }
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    const bytes = new TextEncoder().encode('epoch required blob');
    expect(
      await stub.beginBlob(
        { principal, sessionID, blob: { hash: await sha256(bytes), bytes: bytes.byteLength } },
        { allocationID: ALLOCATION_A }
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });

    // A local idle session keeps the old rule: an allocation-only credential is ignored there.
    const localID = newSessionID();
    const local = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID: localID });
    const localSource = crypto.randomUUID();
    expect(
      await local.register({
        principal,
        sessionID: localID,
        request: { version: 1, sourceID: localSource },
      })
    ).toMatchObject({ ok: true });
    expect(
      await local.applyBatch(
        {
          principal,
          sessionID: localID,
          body: JSON.stringify(
            batch(localSource, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'local' }])
          ),
        },
        { allocationID: ALLOCATION_A }
      )
    ).toMatchObject({ ok: true });
  });

  it('fences an admitted write when the same allocation advances its epoch', async () => {
    const principal = personal(`hosted-same-allocation-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    expect(
      await stub.applyBatch(
        {
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'first' }])
          ),
        },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true });

    expect(
      await stub.advanceProducerLease({
        sessionID,
        request: {
          version: 1,
          principal,
          expectedEpoch: 1,
          transitionId: crypto.randomUUID(),
          nextAllocationID: ALLOCATION_A,
        },
      })
    ).toMatchObject({ ok: true, value: { producerEpoch: 2, allocationID: ALLOCATION_A } });

    // The epoch-1 write that was already admitted is fenced although its allocation still matches.
    expect(
      await stub.applyBatch(
        {
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 1, 2, [{ op: 'put', kind: 'message', id: 'm2', value: 'stale' }])
          ),
        },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(
      await stub.setStatus(
        { principal, sessionID, request: { version: 1, sourceID, after: 0, status: 'busy' } },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(
      await stub.register(
        { principal, sessionID, request: { version: 1, sourceID } },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });

    const newSource = crypto.randomUUID();
    expect(
      await stub.register(
        { principal, sessionID, request: { version: 1, sourceID: newSource } },
        producer(ALLOCATION_A, 2)
      )
    ).toMatchObject({ ok: true });
    expect(
      await stub.applyBatch(
        {
          principal,
          sessionID,
          body: JSON.stringify(
            batch(newSource, 0, 1, [{ op: 'put', kind: 'message', id: 'm3', value: 'second' }])
          ),
        },
        producer(ALLOCATION_A, 2)
      )
    ).toMatchObject({ ok: true });
  });

  it('fences batch, status and blob writes from a stale allocation', async () => {
    const principal = personal(`hosted-fence-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    expect(
      await stub.register(
        { principal, sessionID, request: { version: 1, sourceID } },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true });

    const body = JSON.stringify(
      batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'one' }])
    );
    expect(
      await stub.applyBatch({ principal, sessionID, body }, producer(ALLOCATION_B, 1))
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(
      await stub.applyBatch({ principal, sessionID, body }, producer(ALLOCATION_A, 1))
    ).toMatchObject({ ok: true });
    expect(
      await stub.setStatus(
        { principal, sessionID, request: { version: 1, sourceID, after: 0, status: 'busy' } },
        producer(ALLOCATION_B, 1)
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    const bytes = new TextEncoder().encode('synthetic blob');
    expect(
      await stub.beginBlob(
        { principal, sessionID, blob: { hash: await sha256(bytes), bytes: bytes.byteLength } },
        producer(ALLOCATION_A, 2)
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
  });
});

describe('compare-and-set producer lease', () => {
  it('advances the epoch once, fences the old allocation and keeps the transcript', async () => {
    const principal = personal(`hosted-lease-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    const first = JSON.stringify(
      batch(sourceID, 0, 10, [
        { op: 'put', kind: 'message', id: 'm1', value: 'before replacement' },
        { op: 'put', kind: 'session', id: sessionID, value: { title: 'CLI title' } },
      ])
    );
    expect(
      await stub.applyBatch({ principal, sessionID, body: first }, producer(ALLOCATION_A, 1))
    ).toMatchObject({ ok: true, value: { after: 0, through: 10, revision: 1 } });

    const transitionId = crypto.randomUUID();
    const transition = {
      version: 1 as const,
      principal,
      expectedEpoch: 1,
      transitionId,
      nextAllocationID: ALLOCATION_B,
    };
    expect(await stub.advanceProducerLease({ sessionID, request: transition })).toMatchObject({
      ok: true,
      value: { producerEpoch: 2, allocationID: ALLOCATION_B },
    });
    // A lost reply replays the committed epoch without a second increment.
    expect(await stub.advanceProducerLease({ sessionID, request: transition })).toMatchObject({
      ok: true,
      value: { producerEpoch: 2, allocationID: ALLOCATION_B },
    });
    // The persisted transition id is bound to its allocation.
    expect(
      await stub.advanceProducerLease({
        sessionID,
        request: { ...transition, nextAllocationID: ALLOCATION_A },
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    expect(
      await stub.advanceProducerLease({
        sessionID,
        request: { ...transition, transitionId: crypto.randomUUID() },
      })
    ).toMatchObject({ ok: false, error: { code: 'epoch_conflict' } });

    const second = JSON.stringify(
      batch(sourceID, 10, 11, [{ op: 'put', kind: 'message', id: 'm2', value: 'stale' }])
    );
    expect(
      await stub.applyBatch({ principal, sessionID, body: second }, producer(ALLOCATION_A, 1))
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(
      await stub.register(
        { principal, sessionID, request: { version: 1, sourceID } },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });

    const newSource = crypto.randomUUID();
    expect(
      await stub.register(
        { principal, sessionID, request: { version: 1, sourceID: newSource } },
        producer(ALLOCATION_B, 2)
      )
    ).toMatchObject({
      ok: true,
      value: { state: { sourceID: newSource, position: 0, revision: 1 } },
    });
    expect(await stub.getState({ principal, sessionID })).toMatchObject({
      ok: true,
      value: { sourceID: newSource, position: 0, revision: 1, lastReceipt: null },
    });
    // The replacement producer starts a new position space and writes from zero.
    expect(
      await stub.applyBatch(
        {
          principal,
          sessionID,
          body: JSON.stringify(
            batch(newSource, 0, 5, [{ op: 'put', kind: 'message', id: 'm3', value: 'after' }])
          ),
        },
        producer(ALLOCATION_B, 2)
      )
    ).toMatchObject({ ok: true, value: { through: 5, revision: 2 } });
    // Old entities survive the replacement.
    const page = await stub.readEntities({ principal, sessionID, limit: 100 });
    if (!page.ok) throw new Error('Expected a readable page');
    const text = await new Response(page.value).text();
    expect(text).toContain('before replacement');
  });

  it('keeps a replacement receipt even when the lifetime batch count exceeds the tail', async () => {
    const principal = personal(`hosted-prune-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    await runInDurableObject(stub, (_instance, state) =>
      drizzle(state.storage).update(session).set({ batches: 300 }).run()
    );
    expect(
      await stub.advanceProducerLease({
        sessionID,
        request: {
          version: 1,
          principal,
          expectedEpoch: 1,
          transitionId: crypto.randomUUID(),
          nextAllocationID: ALLOCATION_B,
        },
      })
    ).toMatchObject({ ok: true });
    const newSource = crypto.randomUUID();
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID: newSource } },
      producer(ALLOCATION_B, 2)
    );
    expect(
      await stub.applyBatch(
        {
          principal,
          sessionID,
          body: JSON.stringify(
            batch(newSource, 0, 5, [{ op: 'put', kind: 'message', id: 'm', value: 'kept' }])
          ),
        },
        producer(ALLOCATION_B, 2)
      )
    ).toMatchObject({ ok: true });
    expect(await stub.getState({ principal, sessionID })).toMatchObject({
      ok: true,
      value: { position: 5, lastReceipt: { through: 5 } },
    });
  });

  it('clears an old-epoch pending upload so it cannot hold the new producer', async () => {
    const principal = personal(`hosted-pending-fence-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    const bytes = new TextEncoder().encode('synthetic pending upload');
    const blob = { hash: await sha256(bytes), bytes: bytes.byteLength };
    const begun = await stub.beginBlob({ principal, sessionID, blob }, producer(ALLOCATION_A, 1));
    if (!begun.ok || begun.value.status !== 'upload') throw new Error('Expected an upload');

    expect(
      await stub.advanceProducerLease({
        sessionID,
        request: {
          version: 1,
          principal,
          expectedEpoch: 1,
          transitionId: crypto.randomUUID(),
          nextAllocationID: ALLOCATION_B,
        },
      })
    ).toMatchObject({ ok: true, value: { producerEpoch: 2 } });

    await runInDurableObject(stub, (_instance, state) => {
      const row = drizzle(state.storage)
        .select()
        .from(blobs)
        .where(eq(blobs.hash, blob.hash))
        .get();
      expect(row).toMatchObject({ state: 'cleaning', producer_epoch: 1 });
      expect(row?.deadline).toBeLessThanOrEqual(Date.now());
    });
    // The scheduled sweep claims the fenced attempt instead of leaving a pending lock.
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        drizzle(state.storage).select().from(blobs).where(eq(blobs.hash, blob.hash)).get()
      ).toBeUndefined();
    });
  });

  it('rejects an upload whose lease moved while its R2 object was written', async () => {
    const principal = personal(`hosted-blob-fence-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    const bytes = new TextEncoder().encode('synthetic fenced upload');
    const blob = { hash: await sha256(bytes), bytes: bytes.byteLength };
    const begun = await stub.beginBlob({ principal, sessionID, blob }, producer(ALLOCATION_A, 1));
    if (!begun.ok || begun.value.status !== 'upload') throw new Error('Expected an upload');
    await testEnv.SESSION_SYNC_R2.put(begun.value.key, bytes);

    // A same-allocation renewal advances the epoch while the object is already in R2.
    expect(
      await stub.advanceProducerLease({
        sessionID,
        request: {
          version: 1,
          principal,
          expectedEpoch: 1,
          transitionId: crypto.randomUUID(),
          nextAllocationID: ALLOCATION_A,
        },
      })
    ).toMatchObject({ ok: true, value: { producerEpoch: 2 } });
    expect(
      await stub.commitBlob(
        { principal, sessionID, blob, attempt: begun.value.attempt },
        producer(ALLOCATION_A, 2)
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(await testEnv.SESSION_SYNC_R2.head(begun.value.key)).toBeNull();

    // A stale allocation is refused before its object can be acknowledged.
    const otherBytes = new TextEncoder().encode('synthetic stale allocation upload');
    const otherBlob = { hash: await sha256(otherBytes), bytes: otherBytes.byteLength };
    const second = await stub.beginBlob(
      { principal, sessionID, blob: otherBlob },
      producer(ALLOCATION_A, 2)
    );
    if (!second.ok || second.value.status !== 'upload') throw new Error('Expected an upload');
    await testEnv.SESSION_SYNC_R2.put(second.value.key, otherBytes);
    expect(
      await stub.commitBlob(
        { principal, sessionID, blob: otherBlob, attempt: second.value.attempt },
        producer(ALLOCATION_B, 2)
      )
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(await testEnv.SESSION_SYNC_R2.head(second.value.key)).toBeNull();
  });
});

describe('hosted retention and deletion', () => {
  it('never auto-tombstones a hosted session at the idle deadline', async () => {
    const principal = personal(`hosted-retention-${crypto.randomUUID()}`);
    const { stub } = await precreated(principal);
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      const row = db.select().from(session).get();
      if (!row) throw new Error('Missing session');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(row.last_write_at + RETENTION_MS * 2);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
      expect(db.select().from(session).get()?.deleted_at).toBeNull();
    });
  });

  it('tombstones a hosted session on explicit delete and account erasure only', async () => {
    const principal = personal(`hosted-delete-${crypto.randomUUID()}`);
    const explicit = await precreated(principal);
    expect(
      await explicit.stub.deleteHostedSession({
        sessionID: explicit.sessionID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: true, value: { session: { deleted: true } } });
    // Idempotent: the second call reports the same tombstone.
    expect(
      await explicit.stub.deleteHostedSession({
        sessionID: explicit.sessionID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: true, value: { session: { deleted: true } } });
    expect(
      await explicit.stub.getState({ principal, sessionID: explicit.sessionID })
    ).toMatchObject({ ok: true, value: { deleted: true } });

    const erased = await precreated(principal);
    expect(
      await getTenantStub(testEnv, { type: 'user', id: principal.userID }).eraseUser({
        userID: principal.userID,
      })
    ).toMatchObject({ ok: true });
    const owner = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    for (let page = 0; page < 16; page++) {
      if (!(await runDurableObjectAlarm(owner))) break;
    }
    expect(await erased.stub.getState({ principal, sessionID: erased.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
    expect(await tenantUsage(principal)).toMatchObject({ sessions: 0, bytes: 0 });
  });
});

describe('hosted metadata', () => {
  it('gives a user rename precedence over the CLI title and clears it again', async () => {
    const principal = personal(`hosted-title-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await stub.precreateHostedSession({
      sessionID,
      request: precreateRequest(principal, { allocationID: ALLOCATION_A, title: 'Precreated' }),
    });
    const sourceID = crypto.randomUUID();
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    const title = async () => {
      const response = await stub.updateHostedMetadata({
        sessionID,
        request: { version: 1, principal },
      });
      if (!response.ok) throw new Error(response.error.code);
      return response.value.session.title;
    };
    expect(await title()).toBe('Precreated');
    await stub.applyBatch(
      {
        principal,
        sessionID,
        body: JSON.stringify(
          batch(sourceID, 0, 1, [
            { op: 'put', kind: 'session', id: sessionID, value: { title: 'CLI title' } },
          ])
        ),
      },
      producer(ALLOCATION_A, 1)
    );
    // The precreated title is an override and still wins.
    expect(await title()).toBe('Precreated');
    expect(
      await stub.updateHostedMetadata({
        sessionID,
        request: { version: 1, principal, title: null },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'CLI title' } } });
    expect(
      await stub.updateHostedMetadata({
        sessionID,
        request: { version: 1, principal, title: 'Renamed' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'Renamed' } } });
    await stub.applyBatch(
      {
        principal,
        sessionID,
        body: JSON.stringify(
          batch(sourceID, 1, 2, [
            { op: 'put', kind: 'session', id: sessionID, value: { title: 'CLI again' } },
          ])
        ),
      },
      producer(ALLOCATION_A, 1)
    );
    expect(await title()).toBe('Renamed');
  });

  it('updates hosted status and coalesces activity summaries', async () => {
    const principal = personal(`hosted-activity-${crypto.randomUUID()}`);
    const { sessionID, stub } = await precreated(principal);
    const summary = () =>
      getTenantStub(testEnv, { type: 'user', id: principal.userID }).lookupSession({
        sessionID,
      });

    expect(await summary()).toMatchObject({
      ok: true,
      value: { status: null, lastActivityAt: expect.any(Number) },
    });
    expect(
      await stub.updateHostedMetadata({
        sessionID,
        request: { version: 1, principal, status: 'busy' },
      })
    ).toMatchObject({ ok: true });
    expect(await summary()).toMatchObject({
      ok: true,
      value: { status: 'busy', statusUpdatedAt: expect.any(Number) },
    });

    const base = (await meta(stub))?.last_write_at ?? Date.now();
    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(base + 60_000);
      try {
        await instance.updateHostedMetadata({
          sessionID,
          request: { version: 1, principal, activityAt: base + 60_000 },
        });
        clock.mockReturnValue(base + 60_100);
        await instance.updateHostedMetadata({
          sessionID,
          request: { version: 1, principal, activityAt: base + 60_100 },
        });
      } finally {
        clock.mockRestore();
      }
    });
    // The row records both marks; the summary follows only the first (30s coalescing).
    expect((await meta(stub))?.last_activity_at).toBe(base + 60_100);
    expect(await summary()).toMatchObject({ ok: true, value: { lastActivityAt: base + 60_000 } });

    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(base + 91_000);
      try {
        await instance.updateHostedMetadata({
          sessionID,
          request: { version: 1, principal, activityAt: base + 91_000 },
        });
      } finally {
        clock.mockRestore();
      }
    });
    expect(await summary()).toMatchObject({ ok: true, value: { lastActivityAt: base + 91_000 } });
  });
});

describe('STS admission of hosted lifecycle routes', () => {
  async function call(
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string>
  ) {
    const ctx = createExecutionContext();
    const response = await app.request(
      `${eraseStsConfig.STS_RESOURCE_ORIGIN}${path}`,
      {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      },
      { ...testEnv, ...eraseStsConfig },
      ctx
    );
    await waitOnExecutionContext(ctx);
    return response;
  }

  it('admits only the Cloud Agent workload with the hosted lifecycle scope', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const principal = personal(`hosted-sts-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const path = `/internal/sessions/${encodeURIComponent(sessionID)}/precreate`;
    const body = precreateRequest(principal, { allocationID: ALLOCATION_A });

    expect((await call('POST', path, body, {})).status).toBe(401);
    expect(
      (
        await call(
          'POST',
          path,
          body,
          await serviceAuthorization(signer, 'web', 'session-sync:hosted-lifecycle.write')
        )
      ).status
    ).toBe(403);
    expect(
      (
        await call(
          'POST',
          path,
          body,
          await serviceAuthorization(signer, 'cloud-agent-next', 'session-sync:summaries.read')
        )
      ).status
    ).toBe(403);
    const admitted = await call(
      'POST',
      path,
      body,
      await serviceAuthorization(signer, 'cloud-agent-next', 'session-sync:hosted-lifecycle.write')
    );
    expect(admitted.status).toBe(200);
    await expect(admitted.json()).resolves.toMatchObject({
      created: true,
      session: { sessionID, retentionPolicy: 'hosted_explicit' },
    });

    const mixed = await call('POST', path, body, {
      ...(await serviceAuthorization(
        signer,
        'cloud-agent-next',
        'session-sync:hosted-lifecycle.write'
      )),
      'X-Internal-Secret': 'retired-internal-secret',
    });
    expect(mixed.status).toBe(400);
  });

  it('round-trips the lifecycle through the internal routes', async () => {
    const principal = personal(`hosted-routes-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const headers = await serviceAuthorization(
      signer,
      'cloud-agent-next',
      'session-sync:hosted-lifecycle.write'
    );
    const base = `/internal/sessions/${encodeURIComponent(sessionID)}`;

    expect(
      (
        await call(
          'POST',
          `${base}/precreate`,
          precreateRequest(principal, { allocationID: ALLOCATION_A }),
          headers
        )
      ).status
    ).toBe(200);
    const advanced = await call(
      'POST',
      `${base}/advance-lease`,
      {
        version: 1,
        principal,
        expectedEpoch: 1,
        transitionId: crypto.randomUUID(),
        nextAllocationID: ALLOCATION_B,
      },
      headers
    );
    expect(advanced.status).toBe(200);
    await expect(advanced.json()).resolves.toMatchObject({
      producerEpoch: 2,
      allocationID: ALLOCATION_B,
    });

    const metadata = await call(
      'PATCH',
      `${base}/metadata`,
      { version: 1, principal, title: 'Renamed', status: 'idle' },
      headers
    );
    expect(metadata.status).toBe(200);
    await expect(metadata.json()).resolves.toMatchObject({
      session: { title: 'Renamed', producerEpoch: 2, hostedAllocationID: ALLOCATION_B },
    });

    const deleted = await call('DELETE', base, { version: 1, principal }, headers);
    expect(deleted.status).toBe(200);
    await expect(deleted.json()).resolves.toMatchObject({ session: { deleted: true } });
  });
});
