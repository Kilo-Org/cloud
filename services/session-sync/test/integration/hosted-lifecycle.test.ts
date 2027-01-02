import { SESSION_TITLE_MAX_CHARS } from '@kilocode/session-ingest-contracts';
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
import * as hosted from '../../src/dos/session-sync/hosted';
import { getTenantStub } from '../../src/dos/SessionSyncTenantDO';
import { errorBodySchema, LIMITS, type Principal } from '../../src/protocol';
import { batch, client, member, newSessionID, personal, sha256, testEnv } from '../helpers';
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
    adoptExisting: boolean;
    lastActivityAt: number;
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

  it('accepts only hosted retention', async () => {
    const principal = personal(`hosted-retention-policy-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: { version: 1, principal, retentionPolicy: 'idle_90d' },
      })
    ).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  });

  it('adopts a matching local row in place without touching its content', async () => {
    const principal = personal(`hosted-adopt-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const sourceID = crypto.randomUUID();
    await stub.register({ principal, sessionID, request: { version: 1, sourceID } });
    expect(
      await stub.applyBatch({
        principal,
        sessionID,
        body: JSON.stringify(
          batch(sourceID, 0, 3, [
            { op: 'put', kind: 'message', id: 'm', value: 'keep me' },
            { op: 'put', kind: 'session', id: sessionID, value: { title: 'Local title' } },
          ])
        ),
      })
    ).toMatchObject({ ok: true });
    const bytes = new TextEncoder().encode('adopted blob');
    const blob = { hash: await sha256(bytes), bytes: bytes.byteLength };
    const begun = await stub.beginBlob({ principal, sessionID, blob });
    if (!begun.ok || begun.value.status !== 'upload') throw new Error('Expected an upload');
    await testEnv.SESSION_SYNC_R2.put(begun.value.key, bytes);
    expect(
      await stub.commitBlob({
        principal,
        sessionID,
        blob,
        attempt: begun.value.attempt,
      })
    ).toMatchObject({ ok: true });

    const before = await meta(stub);
    if (!before) throw new Error('Missing local session');
    const adopted = await stub.precreateHostedSession({
      sessionID,
      request: {
        version: 1,
        principal,
        allocationID: ALLOCATION_A,
        cloudAgentSessionId: 'cloud-adopted',
        createdOnPlatform: PLATFORM,
        title: 'Adopted title',
        adoptExisting: true,
        lastActivityAt: (before.last_activity_at ?? 0) + 1000,
      },
    });
    expect(adopted).toMatchObject({
      ok: true,
      value: {
        created: false,
        adopted: true,
        session: {
          retentionPolicy: 'hosted_explicit',
          producerEpoch: 1,
          hostedAllocationID: ALLOCATION_A,
          cloudAgentSessionId: 'cloud-adopted',
          createdOnPlatform: PLATFORM,
          title: 'Adopted title',
        },
      },
    });
    const after = await meta(stub);
    expect(after).toMatchObject({
      revision: before.revision,
      batches: before.batches,
      created_at: before.created_at,
      entity_count: before.entity_count,
      blob_bytes: before.blob_bytes,
      position: before.position,
    });
    expect(after?.last_activity_at).toBe((before.last_activity_at ?? 0) + 1000);
    const page = await stub.readEntities({ principal, sessionID, limit: 100 });
    if (!page.ok) throw new Error('Expected a readable page');
    expect(await new Response(page.value).text()).toContain('keep me');
    expect(await stub.locateBlob({ principal, sessionID, hash: blob.hash })).toMatchObject({
      ok: true,
    });
    // The adopted lease is honored by the new producer with the original source lineage.
    expect(
      await stub.register(
        { principal, sessionID, request: { version: 1, sourceID } },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true });
  });

  it('adopts without an allocation and refuses every write until advance-lease binds one', async () => {
    const principal = personal(`hosted-adopt-wait-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const sourceID = crypto.randomUUID();
    await stub.register({ principal, sessionID, request: { version: 1, sourceID } });
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: { version: 1, principal, adoptExisting: true },
      })
    ).toMatchObject({
      ok: true,
      value: {
        created: false,
        adopted: true,
        session: { producerEpoch: 0, hostedAllocationID: null },
      },
    });
    // Human and producer writes both fail closed; retention is already hosted.
    expect(
      await stub.applyBatch({
        principal,
        sessionID,
        body: JSON.stringify(batch(sourceID, 0, 1, [])),
      })
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(
      await stub.register({ principal, sessionID, request: { version: 1, sourceID } })
    ).toMatchObject({ ok: false, error: { code: 'producer_fenced' } });
    expect(
      await stub.advanceProducerLease({
        sessionID,
        request: {
          version: 1,
          principal,
          expectedEpoch: 0,
          transitionId: crypto.randomUUID(),
          nextAllocationID: ALLOCATION_A,
        },
      })
    ).toMatchObject({ ok: true, value: { producerEpoch: 1, allocationID: ALLOCATION_A } });
    expect(
      await stub.register(
        { principal, sessionID, request: { version: 1, sourceID } },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true });
  });

  it('replays a create without an allocation after the lease advanced, without resetting it', async () => {
    const principal = personal(`hosted-reconcile-${crypto.randomUUID()}`);
    const { sessionID, stub } = await precreated(principal, {
      cloudAgentSessionId: 'cloud-reconcile',
    });
    // The row moves to another allocation after its precreate.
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
    // A replayed create names no allocation, so it is the same identity: reported as already
    // hosted, and neither the committed allocation nor the epoch changes.
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: { version: 1, principal, cloudAgentSessionId: 'cloud-reconcile' },
      })
    ).toMatchObject({
      ok: true,
      value: {
        created: false,
        adopted: false,
        session: { producerEpoch: 2, hostedAllocationID: ALLOCATION_B },
      },
    });
    // The identity is never widened: another Cloud Agent binding still conflicts.
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: { version: 1, principal, cloudAgentSessionId: 'cloud-other' },
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    // An explicit allocation stays strict: a create claiming another one conflicts.
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: {
          version: 1,
          principal,
          cloudAgentSessionId: 'cloud-reconcile',
          allocationID: ALLOCATION_A,
        },
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  });

  it('never precreates over an idle session without adoption', async () => {
    const principal = personal(`hosted-reconcile-local-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await stub.register({
      principal,
      sessionID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    });
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: { version: 1, principal, cloudAgentSessionId: 'cloud-reconcile-local' },
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  });

  it('fails adoption closed for a mismatched creator or an already hosted row', async () => {
    const organizationID = crypto.randomUUID();
    const creator = member(`hosted-owner-${crypto.randomUUID()}`, organizationID);
    const other = member(`hosted-other-${crypto.randomUUID()}`, organizationID);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: creator.tenant, sessionID });
    await stub.register({
      principal: creator,
      sessionID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    });
    // Another member of the same tenant is denied by the session ACL before adoption.
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: { version: 1, principal: other, adoptExisting: true },
      })
    ).toMatchObject({ ok: false, error: { code: 'creator_mismatch' } });
    // The creator can, and a second adoption with another Cloud Agent binding conflicts.
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: { version: 1, principal: creator, adoptExisting: true },
      })
    ).toMatchObject({ ok: true, value: { adopted: true } });
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: {
          version: 1,
          principal: creator,
          cloudAgentSessionId: 'cloud-other',
          adoptExisting: true,
        },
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

  it('clears the receipt tail with an unqualified delete on lease advance', async () => {
    const principal = personal(`hosted-lease-delete-${crypto.randomUUID()}`);
    const { sessionID, stub } = await precreated(principal);
    const deletes: string[] = [];

    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, {
        logger: {
          logQuery(query) {
            if (/^\s*delete\b/i.test(query)) deletes.push(query);
          },
        },
      });
      hosted.advanceLease(
        db,
        principal,
        sessionID,
        {
          expectedEpoch: 1,
          transitionId: crypto.randomUUID(),
          nextAllocationID: ALLOCATION_B,
        },
        Date.now()
      );
    });

    const cleared = deletes.map(query => {
      const normalized = query.replace(/\s+/g, ' ').trim().toLowerCase();
      expect(normalized).not.toContain(' where ');
      return normalized.match(/^delete from [`"]?([a-z_]+)[`"]?$/)?.[1];
    });
    expect(cleared).toEqual(['receipts']);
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

  it('keeps cleanup intent for a fenced upload through its original window', async () => {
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
    const { deadline, key } = begun.value;
    expect((await meta(stub))?.blob_bytes).toBe(bytes.byteLength);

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

    // The reservation is released at once, while the attempt keeps its cleanup intent and its
    // original deadline so a late PUT still has a record.
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      const row = db.select().from(blobs).where(eq(blobs.hash, blob.hash)).get();
      expect(row).toMatchObject({ state: 'cleaning', bytes: 0, producer_epoch: 1 });
      expect(row?.deadline).toBe(deadline);
      expect(db.select().from(session).get()?.blob_bytes).toBe(0);
    });

    // A late PUT lands after the transition and before the upload window ends.
    await testEnv.SESSION_SYNC_R2.put(key, bytes);
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        drizzle(state.storage).select().from(blobs).where(eq(blobs.hash, blob.hash)).get()
      ).toBeDefined();
    });
    expect(await testEnv.SESSION_SYNC_R2.head(key)).not.toBeNull();

    // When the original window ends, the sweep removes the attempt and the late object.
    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline + 61_000);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        drizzle(state.storage).select().from(blobs).where(eq(blobs.hash, blob.hash)).get()
      ).toBeUndefined();
    });
    expect(await testEnv.SESSION_SYNC_R2.head(key)).toBeNull();
  });

  it('keeps blob count reserved across advanceLease until cleanup deletes fenced zero-byte attempts', async () => {
    const principal = personal(`hosted-blob-count-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      state.storage.transactionSync(() => {
        for (let index = 0; index < LIMITS.sessionBlobs - 1; index++) {
          db.insert(blobs)
            .values({
              hash: index.toString(16).padStart(64, '0'),
              attempt: crypto.randomUUID(),
              producer_epoch: 1,
              bytes: 0,
              state: 'ready',
              deadline: Date.now() + LIMITS.uploadMs,
              created_at: Date.now(),
            })
            .run();
        }
      });
    });

    const bytes = new TextEncoder().encode('fenced quota upload');
    const fenced = await stub.beginBlob(
      { principal, sessionID, blob: { hash: await sha256(bytes), bytes: bytes.byteLength } },
      producer(ALLOCATION_A, 1)
    );
    if (!fenced.ok || fenced.value.status !== 'upload') throw new Error('Expected an upload');
    const { deadline } = fenced.value;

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

    // The fenced attempt stays in blobs as cleaning with bytes=0, so quota remains full until sweep.
    const stillBlocked = await stub.beginBlob(
      { principal, sessionID, blob: { hash: await sha256(new Uint8Array([42])), bytes: 1 } },
      producer(ALLOCATION_B, 2)
    );
    expect(stillBlocked.ok).toBe(false);
    if (!stillBlocked.ok) expect(stillBlocked.error.code).toBe('storage_budget_exceeded');

    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline + 61_000);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });

    // Deleting the zero-byte fenced attempt frees exactly one slot in the cached blob count.
    const admitted = await stub.beginBlob(
      { principal, sessionID, blob: { hash: await sha256(new Uint8Array([43])), bytes: 1 } },
      producer(ALLOCATION_B, 2)
    );
    expect(admitted.ok).toBe(true);

    const fullAgain = await stub.beginBlob(
      { principal, sessionID, blob: { hash: await sha256(new Uint8Array([44])), bytes: 1 } },
      producer(ALLOCATION_B, 2)
    );
    expect(fullAgain.ok).toBe(false);
    if (!fullAgain.ok) expect(fullAgain.error.code).toBe('storage_budget_exceeded');
  });

  it('lets the replacement producer retry a fenced hash and removes only the old key', async () => {
    const principal = personal(`hosted-pending-replace-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    const bytes = new TextEncoder().encode('replacement upload content');
    const blob = { hash: await sha256(bytes), bytes: bytes.byteLength };
    const first = await stub.beginBlob({ principal, sessionID, blob }, producer(ALLOCATION_A, 1));
    if (!first.ok || first.value.status !== 'upload') throw new Error('Expected an upload');
    expect((await meta(stub))?.blob_bytes).toBe(bytes.byteLength);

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

    // The replacement producer retries the same content before the fenced attempt's deadline.
    // The old attempt keeps its own cleanup record and key; it no longer owns the hash.
    const second = await stub.beginBlob({ principal, sessionID, blob }, producer(ALLOCATION_B, 2));
    if (!second.ok || second.value.status !== 'upload') {
      throw new Error(`Expected a replacement upload, got ${JSON.stringify(second)}`);
    }
    const firstUpload = first.value;
    const secondUpload = second.value;
    expect(secondUpload.attempt).not.toBe(firstUpload.attempt);
    expect(secondUpload.key).not.toBe(firstUpload.key);
    expect((await meta(stub))?.blob_bytes).toBe(bytes.byteLength);

    await testEnv.SESSION_SYNC_R2.put(secondUpload.key, bytes);
    expect(
      await stub.commitBlob(
        { principal, sessionID, blob, attempt: secondUpload.attempt },
        producer(ALLOCATION_B, 2)
      )
    ).toMatchObject({ ok: true, value: { created: true } });
    // A late PUT of the fenced attempt's own key still has a record to clean up.
    await testEnv.SESSION_SYNC_R2.put(firstUpload.key, bytes);

    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(firstUpload.deadline + 61_000);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(blobs).all()).toEqual([
        expect.objectContaining({
          attempt: secondUpload.attempt,
          state: 'unreferenced',
          bytes: bytes.byteLength,
        }),
      ]);
    });
    expect(await testEnv.SESSION_SYNC_R2.head(firstUpload.key)).toBeNull();
    expect(await testEnv.SESSION_SYNC_R2.head(secondUpload.key)).not.toBeNull();
    expect(await stub.locateBlob({ principal, sessionID, hash: blob.hash })).toMatchObject({
      ok: true,
      value: { key: secondUpload.key, bytes: bytes.byteLength },
    });
    expect((await meta(stub))?.blob_bytes).toBe(bytes.byteLength);
  });

  it('re-acknowledges a verified blob after a lease advance without deleting it', async () => {
    const principal = personal(`hosted-verified-replay-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    const bytes = new TextEncoder().encode('verified replay blob');
    const blob = { hash: await sha256(bytes), bytes: bytes.byteLength };
    const begun = await stub.beginBlob({ principal, sessionID, blob }, producer(ALLOCATION_A, 1));
    if (!begun.ok || begun.value.status !== 'upload') throw new Error('Expected an upload');
    await testEnv.SESSION_SYNC_R2.put(begun.value.key, bytes);
    expect(
      await stub.commitBlob(
        { principal, sessionID, blob, attempt: begun.value.attempt },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true, value: { created: true } });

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

    // A replayed commit for the verified attempt is acknowledged before the producer fence.
    expect(
      await stub.commitBlob(
        { principal, sessionID, blob, attempt: begun.value.attempt },
        producer(ALLOCATION_B, 2)
      )
    ).toMatchObject({ ok: true, value: { created: false } });
    expect(await testEnv.SESSION_SYNC_R2.head(begun.value.key)).not.toBeNull();
    expect(await stub.locateBlob({ principal, sessionID, hash: blob.hash })).toMatchObject({
      ok: true,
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

  it('deletes an authorized journal entry after organization membership ends', async () => {
    const organizationID = crypto.randomUUID();
    const owner = member(`journal-owner-${crypto.randomUUID()}`, organizationID);
    const fixture = await precreated(owner, { cloudAgentSessionId: 'cloud-journal' });
    const journal = {
      version: 1 as const,
      principal: owner,
      cleanup: { mode: 'authorized_journal' as const, cloudAgentSessionId: 'cloud-journal' },
    };

    expect(
      await fixture.stub.deleteHostedSession({ sessionID: fixture.sessionID, request: journal })
    ).toMatchObject({ ok: true, value: { session: { deleted: true } } });

    // A replayed journal entry must still prove the exact Cloud Agent binding. A mismatch is
    // refused before any cleanup runs.
    let finishes = 0;
    await runInDurableObject(fixture.stub, instance => {
      const exposed = instance as unknown as { finishDeletion: () => Promise<unknown> };
      const finishDeletion = exposed.finishDeletion.bind(instance);
      exposed.finishDeletion = async () => {
        finishes += 1;
        return finishDeletion();
      };
    });
    expect(
      await fixture.stub.deleteHostedSession({
        sessionID: fixture.sessionID,
        request: {
          ...journal,
          cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-other' },
        },
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    expect(finishes).toBe(0);

    // An exact replay reports the same tombstone and reaches the finish sweep.
    expect(
      await fixture.stub.deleteHostedSession({ sessionID: fixture.sessionID, request: journal })
    ).toMatchObject({ ok: true, value: { session: { deleted: true } } });
    expect(finishes).toBe(1);
  });

  it('fails an authorized journal delete that does not match the session binding', async () => {
    const organizationID = crypto.randomUUID();
    const owner = member(`journal-denied-${crypto.randomUUID()}`, organizationID);
    const other = member(`journal-other-${crypto.randomUUID()}`, organizationID);
    const fixture = await precreated(owner, { cloudAgentSessionId: 'cloud-journal' });
    const journal = (principal: Principal, cloudAgentSessionId: string) => ({
      version: 1 as const,
      principal,
      cleanup: { mode: 'authorized_journal' as const, cloudAgentSessionId },
    });

    expect(
      await fixture.stub.deleteHostedSession({
        sessionID: fixture.sessionID,
        request: journal(owner, 'cloud-other'),
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    expect(
      await fixture.stub.deleteHostedSession({
        sessionID: fixture.sessionID,
        request: journal(other, 'cloud-journal'),
      })
    ).toMatchObject({ ok: false, error: { code: 'creator_mismatch' } });

    const localID = newSessionID();
    const local = getSessionSyncDOStub(testEnv, { tenant: owner.tenant, sessionID: localID });
    await local.register({
      principal: owner,
      sessionID: localID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    });
    // An authorized PostgreSQL deletion binds an unbound native row to this exact id and
    // tombstones it in one step; a different id is a mismatch.
    expect(
      await local.deleteHostedSession({
        sessionID: localID,
        request: journal(owner, 'cloud-journal'),
      })
    ).toMatchObject({
      ok: true,
      value: { session: { deleted: true, cloudAgentSessionId: 'cloud-journal' } },
    });
    expect(
      await local.deleteHostedSession({
        sessionID: localID,
        request: journal(owner, 'cloud-other'),
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });

    // A hosted session without a Cloud Agent binding cannot serve an authorized journal delete.
    const unbound = await precreated(owner);
    expect(
      await unbound.stub.deleteHostedSession({
        sessionID: unbound.sessionID,
        request: journal(owner, 'cloud-journal'),
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  });

  it('leaves the native transcript and binding unchanged when the alarm cannot be armed', async () => {
    const principal = personal(`hosted-arm-failure-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await stub.register({
      principal,
      sessionID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    });
    await runInDurableObject(stub, instance => {
      (instance as unknown as { armDeletionRecovery: () => Promise<void> }).armDeletionRecovery =
        async () => {
          throw new Error('alarm unavailable');
        };
    });

    const rejected = await runInDurableObject(stub, async instance => {
      try {
        await instance.deleteHostedSession({
          sessionID,
          request: {
            version: 1,
            principal,
            cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-arm-failure' },
          },
        });
        return false;
      } catch {
        return true;
      }
    });
    expect(rejected).toBe(true);

    const row = await meta(stub);
    expect(row?.deleted_at).toBeNull();
    expect(row?.cloud_agent_session_id).toBeNull();
  });

  it('fences an unbound native row so a delayed adoption fails closed', async () => {
    const principal = personal(`hosted-native-fence-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const sourceID = crypto.randomUUID();
    await stub.register({ principal, sessionID, request: { version: 1, sourceID } });
    const journal = {
      version: 1 as const,
      principal,
      cleanup: { mode: 'authorized_journal' as const, cloudAgentSessionId: 'cloud-native-fence' },
    };

    // Delete first: the authorized PostgreSQL binding binds the native row and tombstones it.
    expect(await stub.deleteHostedSession({ sessionID, request: journal })).toMatchObject({
      ok: true,
      value: { session: { deleted: true, cloudAgentSessionId: 'cloud-native-fence' } },
    });
    // A delayed adoption of the same chat must not resurrect the deleted native row.
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: precreateRequest(principal, {
          cloudAgentSessionId: 'cloud-native-fence',
          adoptExisting: true,
        }),
      })
    ).toMatchObject({ ok: false, error: { code: 'session_deleted' } });
    // An exact replay succeeds; a different binding is refused.
    expect(await stub.deleteHostedSession({ sessionID, request: journal })).toMatchObject({
      ok: true,
      value: { session: { deleted: true } },
    });
    expect(
      await stub.deleteHostedSession({
        sessionID,
        request: {
          ...journal,
          cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-native-other' },
        },
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  });

  it('tombstones an adopted native row through the exact journal binding', async () => {
    const principal = personal(`hosted-native-adopt-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const sourceID = crypto.randomUUID();
    await stub.register({ principal, sessionID, request: { version: 1, sourceID } });
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: precreateRequest(principal, {
          cloudAgentSessionId: 'cloud-native-adopt',
          adoptExisting: true,
        }),
      })
    ).toMatchObject({ ok: true, value: { adopted: true } });
    expect(
      await stub.deleteHostedSession({
        sessionID,
        request: {
          version: 1,
          principal,
          cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-native-adopt' },
        },
      })
    ).toMatchObject({ ok: true, value: { session: { deleted: true } } });
  });

  it('fences a journal delete that arrives before the delayed precreate', async () => {
    const principal = personal(`hosted-early-delete-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const journal = {
      version: 1 as const,
      principal,
      cleanup: { mode: 'authorized_journal' as const, cloudAgentSessionId: 'cloud-early-delete' },
    };

    // The workspace is deleted before the delayed precreate reaches this object.
    expect(await stub.deleteHostedSession({ sessionID, request: journal })).toMatchObject({
      ok: true,
      value: { session: { deleted: true, cloudAgentSessionId: 'cloud-early-delete' } },
    });
    // The delayed create must not resurrect the deleted session.
    expect(
      await stub.precreateHostedSession({
        sessionID,
        request: precreateRequest(principal, { cloudAgentSessionId: 'cloud-early-delete' }),
      })
    ).toMatchObject({ ok: false, error: { code: 'session_deleted' } });
    // An exact replay reports the same tombstone; a mismatched binding cannot.
    expect(await stub.deleteHostedSession({ sessionID, request: journal })).toMatchObject({
      ok: true,
      value: { session: { deleted: true } },
    });
    expect(
      await stub.deleteHostedSession({
        sessionID,
        request: {
          ...journal,
          cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-other-delete' },
        },
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });

    // The fence holds no visible summary and no tenant admission.
    expect(
      await getTenantStub(testEnv, { type: 'user', id: principal.userID }).getSessionSummaries({
        tenant: principal.tenant,
        sessionIds: [sessionID],
      })
    ).toMatchObject({ ok: true, value: { summaries: [] } });
    expect(await tenantUsage(principal)).toEqual({ id: 1, sessions: 0, bytes: 0 });

    // A live broker delete on a missing session keeps answering `session_not_found`.
    const missingID = newSessionID();
    const missing = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: missingID,
    });
    expect(
      await missing.deleteHostedSession({
        sessionID: missingID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: false, error: { code: 'session_not_found' } });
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

  it('applies generatedTitle as a fallback below user renames and real CLI titles', async () => {
    const principal = personal(`hosted-generated-title-${crypto.randomUUID()}`);
    const { sessionID, stub, sourceID } = await precreated(principal);
    const summary = () =>
      getTenantStub(testEnv, { type: 'user', id: principal.userID }).lookupSession({
        sessionID,
      });

    // Fresh session with null title accepts generatedTitle and updates the tenant summary index.
    expect(
      await stub.updateHostedMetadata({
        sessionID,
        request: { version: 1, principal, generatedTitle: 'Fix login form validation' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'Fix login form validation' } } });
    expect(await summary()).toMatchObject({
      ok: true,
      value: { title: 'Fix login form validation' },
    });

    // A second generatedTitle does not overwrite the existing generated title.
    expect(
      await stub.updateHostedMetadata({
        sessionID,
        request: { version: 1, principal, generatedTitle: 'Different generated title' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'Fix login form validation' } } });

    // A later CLI batch carrying only a creation placeholder does not clobber generatedTitle.
    await stub.register(
      { principal, sessionID, request: { version: 1, sourceID } },
      producer(ALLOCATION_A, 1)
    );
    await stub.applyBatch(
      {
        principal,
        sessionID,
        body: JSON.stringify(
          batch(sourceID, 0, 1, [
            {
              op: 'put',
              kind: 'session',
              id: sessionID,
              value: { title: 'New session - 2026-12-10T18:00:00.000Z' },
            },
          ])
        ),
      },
      producer(ALLOCATION_A, 1)
    );
    expect(await summary()).toMatchObject({
      ok: true,
      value: { title: 'Fix login form validation' },
    });

    // A later native CLI rename takes precedence over generatedTitle (unlike a user rename).
    await stub.applyBatch(
      {
        principal,
        sessionID,
        body: JSON.stringify(
          batch(sourceID, 1, 2, [
            {
              op: 'put',
              kind: 'session',
              id: sessionID,
              value: { title: 'Native CLI rename' },
            },
          ])
        ),
      },
      producer(ALLOCATION_A, 1)
    );
    expect(await summary()).toMatchObject({
      ok: true,
      value: { title: 'Native CLI rename' },
    });

    // A user rename still overrides both generatedTitle and the native CLI title, and a late
    // generatedTitle never overwrites stored state.
    expect(
      await stub.updateHostedMetadata({
        sessionID,
        request: { version: 1, principal, title: 'User rename' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'User rename' } } });
    expect(
      await stub.updateHostedMetadata({
        sessionID,
        request: { version: 1, principal, generatedTitle: 'Late generated title' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'User rename' } } });
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(session).get()?.generated_title).toBe(
        'Fix login form validation'
      );
    });

    // A user rename set before any generatedTitle also prevents generated_title from being stored.
    const renamedFirst = await precreated(principal);
    expect(
      await renamedFirst.stub.updateHostedMetadata({
        sessionID: renamedFirst.sessionID,
        request: { version: 1, principal, title: 'Early user rename' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'Early user rename' } } });
    expect(
      await renamedFirst.stub.updateHostedMetadata({
        sessionID: renamedFirst.sessionID,
        request: { version: 1, principal, generatedTitle: 'Should never store' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'Early user rename' } } });
    await runInDurableObject(renamedFirst.stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(session).get()?.generated_title).toBeNull();
    });

    // A session whose CLI entity already holds a creation placeholder accepts generatedTitle,
    // and deleting the session scrubs generated_title cleanly.
    const placeholderSession = await precreated(principal);
    const placeholderTitle = '  Child session - 2026-12-10T18:00:00.000Z  ';
    expect(
      await placeholderSession.stub.register(
        {
          principal,
          sessionID: placeholderSession.sessionID,
          request: { version: 1, sourceID: placeholderSession.sourceID },
        },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true });
    expect(
      await placeholderSession.stub.applyBatch(
        {
          principal,
          sessionID: placeholderSession.sessionID,
          body: JSON.stringify(
            batch(placeholderSession.sourceID, 0, 1, [
              {
                op: 'put',
                kind: 'session',
                id: placeholderSession.sessionID,
                value: { title: placeholderTitle },
              },
            ])
          ),
        },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true });
    expect(
      await getTenantStub(testEnv, { type: 'user', id: principal.userID }).lookupSession({
        sessionID: placeholderSession.sessionID,
      })
    ).toMatchObject({ ok: true, value: { title: placeholderTitle } });
    expect(
      await placeholderSession.stub.updateHostedMetadata({
        sessionID: placeholderSession.sessionID,
        request: { version: 1, principal, generatedTitle: 'Replace placeholder title' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'Replace placeholder title' } } });
    expect(
      await placeholderSession.stub.deleteHostedSession({
        sessionID: placeholderSession.sessionID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: true, value: { session: { deleted: true, title: null } } });
    await runInDurableObject(placeholderSession.stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(session).get()?.generated_title).toBeNull();
    });

    // A session whose CLI entity already carries a real title is untouched by generatedTitle.
    const cliTitled = await precreated(principal);
    expect(
      await cliTitled.stub.register(
        {
          principal,
          sessionID: cliTitled.sessionID,
          request: { version: 1, sourceID: cliTitled.sourceID },
        },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true });
    expect(
      await cliTitled.stub.applyBatch(
        {
          principal,
          sessionID: cliTitled.sessionID,
          body: JSON.stringify(
            batch(cliTitled.sourceID, 0, 1, [
              {
                op: 'put',
                kind: 'session',
                id: cliTitled.sessionID,
                value: { title: 'Existing CLI title' },
              },
            ])
          ),
        },
        producer(ALLOCATION_A, 1)
      )
    ).toMatchObject({ ok: true });
    expect(
      await cliTitled.stub.updateHostedMetadata({
        sessionID: cliTitled.sessionID,
        request: { version: 1, principal, generatedTitle: 'Should not clobber CLI title' },
      })
    ).toMatchObject({ ok: true, value: { session: { title: 'Existing CLI title' } } });
  });

  it('clips legacy over-bound stored titles in bindings and tenant summaries', async () => {
    const principal = personal(`hosted-legacy-title-${crypto.randomUUID()}`);
    const { sessionID, stub } = await precreated(principal);
    const summary = () =>
      getTenantStub(testEnv, { type: 'user', id: principal.userID }).lookupSession({
        sessionID,
      });
    const overBound = (char: string) => char.repeat(SESSION_TITLE_MAX_CHARS + 7);

    const override = overBound('o');
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .update(session)
        .set({ title_override: override, generated_title: overBound('g') })
        .run();
    });
    const overrideBinding = await stub.updateHostedMetadata({
      sessionID,
      request: { version: 1, principal, status: 'busy' },
    });
    expect(overrideBinding).toMatchObject({
      ok: true,
      value: { session: { title: override.slice(0, SESSION_TITLE_MAX_CHARS) } },
    });
    expect(await summary()).toMatchObject({
      ok: true,
      value: { title: override.slice(0, SESSION_TITLE_MAX_CHARS) },
    });

    const generated = overBound('g');
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .update(session)
        .set({ title_override: null, generated_title: generated })
        .run();
    });
    const generatedBinding = await stub.updateHostedMetadata({
      sessionID,
      request: { version: 1, principal, status: 'idle' },
    });
    expect(generatedBinding).toMatchObject({
      ok: true,
      value: { session: { title: generated.slice(0, SESSION_TITLE_MAX_CHARS) } },
    });
    expect(await summary()).toMatchObject({
      ok: true,
      value: { title: generated.slice(0, SESSION_TITLE_MAX_CHARS) },
    });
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

  it('admits the session-ingest journal delete and metadata, but not a local session', async () => {
    const principal = personal(`hosted-ingest-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const cloudAgentSessionId = 'cloud-ingest-journal';
    expect(
      (
        await call(
          'POST',
          `/internal/sessions/${encodeURIComponent(sessionID)}/precreate`,
          precreateRequest(principal, { cloudAgentSessionId }),
          await serviceAuthorization(
            signer,
            'cloud-agent-next',
            'session-sync:hosted-lifecycle.write'
          )
        )
      ).status
    ).toBe(200);
    // The journal carries the binding it was authorized for, and the session-ingest workload may
    // send it after the organization membership has ended.
    const headers = await serviceAuthorization(
      signer,
      'session-ingest',
      'session-sync:hosted-lifecycle.write'
    );
    const deleted = await call(
      'DELETE',
      `/internal/sessions/${encodeURIComponent(sessionID)}`,
      {
        version: 1,
        principal,
        cleanup: { mode: 'authorized_journal', cloudAgentSessionId },
      },
      headers
    );
    expect(deleted.status).toBe(200);
    await expect(deleted.json()).resolves.toMatchObject({
      session: { sessionID, deleted: true, cloudAgentSessionId },
    });
  });

  it('denies precreate and advance to session-ingest but admits its rename and journal delete', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const principal = personal(`hosted-ingest-denied-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const headers = await serviceAuthorization(
      signer,
      'session-ingest',
      'session-sync:hosted-lifecycle.write'
    );

    for (const [operation, body] of [
      ['precreate', precreateRequest(principal, { cloudAgentSessionId: 'cloud-ingest-denied' })],
      [
        'advance-lease',
        {
          version: 1,
          principal,
          expectedEpoch: 0,
          transitionId: crypto.randomUUID(),
          nextAllocationID: ALLOCATION_A,
        },
      ],
    ] as const) {
      const denied = await call(
        'POST',
        `/internal/sessions/${encodeURIComponent(sessionID)}/${operation}`,
        body,
        headers
      );
      expect(denied.status).toBe(403);
      await expect(denied.json()).resolves.toMatchObject({ error: 'insufficient_scope' });
    }

    // The operations this workload owns keep their admission. Create a real hosted session with
    // the control-plane credential, then exercise the registered rename and journal-delete
    // routes with the session-ingest credential.
    const cloudAgentSessionId = 'cloud-ingest-owned';
    const created = await call(
      'POST',
      `/internal/sessions/${encodeURIComponent(sessionID)}/precreate`,
      precreateRequest(principal, { cloudAgentSessionId }),
      await serviceAuthorization(signer, 'cloud-agent-next', 'session-sync:hosted-lifecycle.write')
    );
    expect(created.status).toBe(200);

    const metadata = await call(
      'PATCH',
      `/internal/sessions/${encodeURIComponent(sessionID)}/metadata`,
      { version: 1, principal, title: 'Renamed by session-ingest' },
      headers
    );
    expect(metadata.status).toBe(200);
    await expect(metadata.json()).resolves.toMatchObject({
      session: { sessionID, title: 'Renamed by session-ingest' },
    });

    const deleted = await call(
      'DELETE',
      `/internal/sessions/${encodeURIComponent(sessionID)}`,
      {
        version: 1,
        principal,
        cleanup: { mode: 'authorized_journal', cloudAgentSessionId },
      },
      headers
    );
    expect(deleted.status).toBe(200);
    await expect(deleted.json()).resolves.toMatchObject({
      session: { sessionID, deleted: true, cloudAgentSessionId },
    });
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

describe('session type boundaries', () => {
  it('refuses a CLI delete of a hosted session and broker operations on a local one', async () => {
    const principal = personal(`hosted-type-${crypto.randomUUID()}`);
    const hostedFixture = await precreated(principal);
    expect(
      await hostedFixture.stub.deleteSession({
        principal,
        sessionID: hostedFixture.sessionID,
      })
    ).toMatchObject({ ok: false, error: { code: 'session_type_conflict' } });
    expect(
      await hostedFixture.stub.getState({
        principal,
        sessionID: hostedFixture.sessionID,
      })
    ).toMatchObject({ ok: true, value: { deleted: false } });

    const localID = newSessionID();
    const local = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID: localID });
    await local.register({
      principal,
      sessionID: localID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    });
    expect(
      await local.updateHostedMetadata({
        sessionID: localID,
        request: { version: 1, principal, title: 'Not hosted' },
      })
    ).toMatchObject({ ok: false, error: { code: 'session_type_conflict' } });
    expect(
      await local.deleteHostedSession({
        sessionID: localID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: false, error: { code: 'session_type_conflict' } });
    expect(await local.getState({ principal, sessionID: localID })).toMatchObject({
      ok: true,
      value: { deleted: false },
    });
    expect(await local.deleteSession({ principal, sessionID: localID })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
  });

  it('answers a non-owner with the same ownership refusal on either delete path', async () => {
    const organizationID = crypto.randomUUID();
    const owner = member(`delete-owner-${crypto.randomUUID()}`, organizationID);
    const other = member(`delete-other-${crypto.randomUUID()}`, organizationID);
    const hostedFixture = await precreated(owner);

    const localID = newSessionID();
    const local = getSessionSyncDOStub(testEnv, { tenant: owner.tenant, sessionID: localID });
    expect(
      await local.register({
        principal: owner,
        sessionID: localID,
        request: { version: 1, sourceID: crypto.randomUUID() },
      })
    ).toMatchObject({ ok: true });

    // The public CLI route owns local sessions only. For a non-owner it must answer the ownership
    // refusal, never disclose that the session is hosted.
    const denied = await client(other).remove(hostedFixture.sessionID);
    expect(denied.status).toBe(403);
    expect(errorBodySchema.parse(await denied.json()).error.code).toBe('creator_mismatch');

    // The broker route owns hosted sessions only, with the same ownership-first answer.
    expect(
      await local.deleteHostedSession({
        sessionID: localID,
        request: { version: 1, principal: other },
      })
    ).toMatchObject({ ok: false, error: { code: 'creator_mismatch' } });
    expect(
      await hostedFixture.stub.deleteSession({
        principal: other,
        sessionID: hostedFixture.sessionID,
      })
    ).toMatchObject({ ok: false, error: { code: 'creator_mismatch' } });

    // Neither refusal changed the session type or deleted anything.
    expect(
      await hostedFixture.stub.getState({
        principal: owner,
        sessionID: hostedFixture.sessionID,
      })
    ).toMatchObject({ ok: true, value: { deleted: false } });
    expect(await local.getState({ principal: owner, sessionID: localID })).toMatchObject({
      ok: true,
      value: { deleted: false },
    });
  });
});
