import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { eq, isNotNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import { blobs } from '../../src/db/sqlite-schema';
import { getSessionSyncDOStub, type SessionSyncDO } from '../../src/dos/SessionSyncDO';
import * as batchOps from '../../src/dos/session-sync/batch';
import * as blobOps from '../../src/dos/session-sync/blob';
import type { Env } from '../../src/env';
import * as sessionOps from '../../src/dos/session-sync/session';
import { LIMITS, pageSchema, sessionStateSchema, type Principal } from '../../src/protocol';
import {
  batch,
  blobPrefix,
  client,
  grant,
  newSessionID,
  personal,
  sha256,
  testEnv,
} from '../helpers';

async function fixture() {
  const principal = personal(`usr-${crypto.randomUUID()}`);
  const api = client(principal);
  const sessionID = newSessionID();
  const sourceID = crypto.randomUUID();
  expect((await api.register(sessionID, sourceID)).status).toBe(201);
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
  return { principal, api, sessionID, sourceID, stub };
}

async function begin(
  stub: DurableObjectStub<SessionSyncDO>,
  principal: Principal,
  sessionID: string,
  bytes: Uint8Array
) {
  const hash = await sha256(bytes);
  const input = { principal, sessionID, blob: { hash, bytes: bytes.byteLength } };
  const response = await stub.beginBlob(input);
  if (!response.ok || response.value.status !== 'upload')
    throw new Error('Expected upload admission');
  return { ...response.value, input: { ...input, attempt: response.value.attempt }, bytes };
}

async function expire(stub: DurableObjectStub<SessionSyncDO>) {
  await runInDurableObject(stub, (_instance, state) => {
    drizzle(state.storage)
      .update(blobs)
      .set({ deadline: Date.now() - blobOps.SWEEP_MARGIN_MS - 1000 })
      .where(isNotNull(blobs.hash))
      .run();
  });
}

async function store(
  upload: blobOps.Upload & { bytes: Uint8Array; input: { blob: { hash: string } } }
) {
  await testEnv.SESSION_SYNC_R2.put(upload.key, upload.bytes, { sha256: upload.input.blob.hash });
}

describe('blob attempt fencing', () => {
  it('rejects a second same-hash begin without refreshing the first deadline', async () => {
    const { principal, api, sessionID, stub } = await fixture();
    const bytes = new TextEncoder().encode('one admitted writer');
    const first = await begin(stub, principal, sessionID, bytes);
    const { attempt: _attempt, ...input } = first.input;
    const second = await stub.beginBlob(input);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error).toMatchObject({
        code: 'upload_in_progress',
        details: { retryAt: first.deadline + blobOps.SWEEP_MARGIN_MS },
      });
    }
    await runInDurableObject(stub, (_instance, state) => {
      const row = drizzle(state.storage)
        .select()
        .from(blobs)
        .where(eq(blobs.hash, input.blob.hash))
        .get();
      expect(row).toMatchObject({
        attempt: first.attempt,
        deadline: first.deadline,
        state: 'pending',
      });
    });
    await store(first);
    const committed = await stub.commitBlob(first.input);
    expect(committed.ok).toBe(true);
    expect(await stub.beginBlob(input)).toEqual({ ok: true, value: { status: 'ready' } });
    expect(await (await api.getBlob(sessionID, input.blob.hash)).text()).toBe(
      'one admitted writer'
    );
  });

  it('fences a cleanup claim before R2 deletion yields to another begin or commit', async () => {
    const { principal, api, sessionID, stub } = await fixture();
    const upload = await begin(
      stub,
      principal,
      sessionID,
      new TextEncoder().encode('expired writer')
    );
    await store(upload);
    await expire(stub);
    // Execute the alarm's claim boundary against real SQLite, then pause before
    // its real R2 delete to interleave a consumer request deterministically.
    const claims = await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      const meta = sessionOps.load(db);
      if (!meta) throw new Error('Expected registered session');
      return state.storage.transactionSync(() => blobOps.claim(db, meta, Date.now()));
    });
    expect(claims).toEqual([
      { hash: upload.input.blob.hash, attempt: upload.attempt, key: upload.key },
    ]);
    const { attempt: _attempt, ...input } = upload.input;
    const competing = await stub.beginBlob(input);
    expect(competing.ok).toBe(false);
    if (!competing.ok) expect(competing.error.code).toBe('upload_in_progress');
    const staleCommit = await stub.commitBlob(upload.input);
    expect(staleCommit.ok).toBe(false);
    if (!staleCommit.ok) expect(staleCommit.error.code).toBe('upload_timeout');
    await testEnv.SESSION_SYNC_R2.delete(claims.map(row => row.key));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.transactionSync(() =>
        blobOps.finish(drizzle(state.storage), claims, Date.now())
      );
    });
    const replacement = await begin(stub, principal, sessionID, upload.bytes);
    expect(replacement.key).not.toBe(upload.key);
    await store(replacement);
    expect((await stub.commitBlob(replacement.input)).ok).toBe(true);
    // Repeated stale cleanup cannot remove the replacement row or its object.
    await testEnv.SESSION_SYNC_R2.delete(claims.map(row => row.key));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.transactionSync(() =>
        blobOps.finish(drizzle(state.storage), claims, Date.now())
      );
    });
    expect(await (await api.getBlob(sessionID, input.blob.hash)).text()).toBe('expired writer');
  });

  it('ignores a stale abort and confines a stale commit to the old physical key', async () => {
    const { principal, api, sessionID, sourceID, stub } = await fixture();
    const first = await begin(stub, principal, sessionID, new TextEncoder().encode('retry bytes'));
    await expire(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const second = await begin(stub, principal, sessionID, first.bytes);
    expect(second.attempt).not.toBe(first.attempt);
    expect((await stub.abortBlob(first.input)).ok).toBe(true);
    await store(second);
    expect((await stub.commitBlob(second.input)).ok).toBe(true);
    await store(first);
    const obsolete = await stub.commitBlob(first.input);
    expect(obsolete.ok).toBe(false);
    if (!obsolete.ok) expect(obsolete.error.code).toBe('upload_timeout');
    expect(await testEnv.SESSION_SYNC_R2.head(first.key)).toBeNull();
    expect(await testEnv.SESSION_SYNC_R2.head(second.key)).not.toBeNull();
    const applied = await api.apply(
      sessionID,
      batch(sourceID, 0, 1, [{ op: 'put', kind: 'asset', id: 'asset', blob: second.input.blob }])
    );
    expect(applied.status).toBe(200);
    expect(pageSchema.parse(await (await api.entities(sessionID)).json()).entities).toHaveLength(1);
    expect(await (await api.getBlob(sessionID, first.input.blob.hash)).text()).toBe('retry bytes');
  });

  it('retains an aborted attempt until its deadline and never lets it commit', async () => {
    const { principal, api, sessionID, stub } = await fixture();
    const upload = await begin(
      stub,
      principal,
      sessionID,
      new TextEncoder().encode('aborted bytes')
    );
    expect((await stub.abortBlob(upload.input)).ok).toBe(true);
    const { attempt: _attempt, ...input } = upload.input;
    const retry = await stub.beginBlob(input);
    expect(retry.ok).toBe(false);
    if (!retry.ok) {
      // The aborted row is claimable only after its admitted deadline.
      expect(retry.error).toMatchObject({
        code: 'upload_in_progress',
        details: { retryAt: upload.deadline + blobOps.SWEEP_MARGIN_MS },
      });
    }
    await store(upload);
    const commit = await stub.commitBlob(upload.input);
    expect(commit.ok).toBe(false);
    if (!commit.ok) expect(commit.error.code).toBe('upload_timeout');
    const state = sessionStateSchema.parse(await (await api.state(sessionID)).json());
    expect(state).toMatchObject({ usage: { blobBytes: upload.bytes.byteLength } });
    await expire(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await testEnv.SESSION_SYNC_R2.head(upload.key)).toBeNull();
    expect(sessionStateSchema.parse(await (await api.state(sessionID)).json())).toMatchObject({
      usage: { blobBytes: 0 },
    });
  });

  it('keeps the admitted deadline through deletion and cleans a disconnected late upload', async () => {
    const { principal, api, sessionID, stub } = await fixture();
    const upload = await begin(stub, principal, sessionID, new TextEncoder().encode('late PUT'));
    const { attempt: _attempt, ...input } = upload.input;
    const competing = await stub.beginBlob(input);
    expect(competing.ok).toBe(false);
    if (!competing.ok) expect(competing.error.code).toBe('upload_in_progress');
    expect((await api.remove(sessionID)).status).toBe(200);
    await runInDurableObject(stub, (_instance, state) => {
      const row = drizzle(state.storage).select().from(blobs).get();
      expect(row).toMatchObject({ attempt: upload.attempt, deadline: upload.deadline });
    });
    await store(upload);
    await expire(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await testEnv.SESSION_SYNC_R2.head(upload.key)).toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect((await api.getBlob(sessionID, input.blob.hash)).status).toBe(410);
  });

  it('re-arms cleanup when a retry finds a reservation without an alarm', async () => {
    const { principal, sessionID, stub } = await fixture();
    const upload = await begin(stub, principal, sessionID, new TextEncoder().encode('lost alarm'));
    await expect(
      runInDurableObject(stub, async (_instance, state) => {
        await state.storage.deleteAlarm();
        state.abort('Synthetic lost alarm restart');
      })
    ).rejects.toThrow();
    const restarted = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const { attempt: _attempt, ...input } = upload.input;
    const retry = await restarted.beginBlob(input);
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.error.code).toBe('upload_in_progress');
    expect(
      await runInDurableObject(restarted, (_instance, state) => state.storage.getAlarm())
    ).not.toBeNull();
  });
});

async function commitWithSpiedHead(
  stub: DurableObjectStub<SessionSyncDO>,
  input: {
    principal: Principal;
    sessionID: string;
    blob: { hash: string; bytes: number };
    attempt: string;
  },
  verified?: { size: number; sha256?: string }
) {
  return runInDurableObject(stub, async (instance, state) => {
    const exposed = instance as unknown as { env: Env };
    const original = exposed.env;
    const originalBucket = original.SESSION_SYNC_R2;
    const head = vi.fn(originalBucket.head.bind(originalBucket));
    const originalWaitUntil = state.waitUntil.bind(state);
    const waited: Promise<unknown>[] = [];
    state.waitUntil = promise => {
      waited.push(promise);
      originalWaitUntil(promise);
    };
    exposed.env = {
      ...original,
      SESSION_SYNC_R2: {
        head,
        delete: originalBucket.delete.bind(originalBucket),
      } as unknown as R2Bucket,
    };
    try {
      const result = await instance.commitBlob(
        verified === undefined ? input : { ...input, verified }
      );
      for (let index = 0; index < waited.length; index++) await waited[index];
      return { result, headCalls: head.mock.calls.length };
    } finally {
      exposed.env = original;
      state.waitUntil = originalWaitUntil;
    }
  });
}

describe('commit verification', () => {
  it('skips bucket.head when verified metadata matches the reservation', async () => {
    const { principal, sessionID, stub } = await fixture();
    const upload = await begin(
      stub,
      principal,
      sessionID,
      new TextEncoder().encode('verified bytes')
    );
    await store(upload);
    const { result, headCalls } = await commitWithSpiedHead(stub, upload.input, {
      size: upload.bytes.byteLength,
      sha256: upload.input.blob.hash,
    });
    expect(result).toMatchObject({ ok: true, value: { created: true } });
    expect(headCalls).toBe(0);
  });

  it('skips bucket.head when verified metadata carries only the size', async () => {
    const { principal, sessionID, stub } = await fixture();
    const upload = await begin(stub, principal, sessionID, new TextEncoder().encode('size only'));
    await store(upload);
    const { result, headCalls } = await commitWithSpiedHead(stub, upload.input, {
      size: upload.bytes.byteLength,
    });
    expect(result).toMatchObject({ ok: true, value: { created: true } });
    expect(headCalls).toBe(0);
  });

  it('refuses mismatched verified size and hash with blob_missing without reading R2', async () => {
    const { principal, sessionID, stub } = await fixture();
    const firstBytes = new TextEncoder().encode('size mismatch');
    const firstHash = await sha256(firstBytes);
    const first = await begin(stub, principal, sessionID, firstBytes);
    await store(first);
    const firstResult = await commitWithSpiedHead(stub, first.input, {
      size: firstBytes.byteLength + 1,
      sha256: firstHash,
    });
    expect(firstResult.result).toMatchObject({
      ok: false,
      error: { code: 'blob_missing', details: { hash: firstHash } },
    });
    expect(firstResult.headCalls).toBe(0);

    const secondBytes = new TextEncoder().encode('hash mismatch');
    const second = await begin(stub, principal, sessionID, secondBytes);
    await store(second);
    const secondResult = await commitWithSpiedHead(stub, second.input, {
      size: secondBytes.byteLength,
      sha256: 'f'.repeat(64),
    });
    expect(secondResult.result).toMatchObject({
      ok: false,
      error: { code: 'blob_missing', details: { hash: second.input.blob.hash } },
    });
    expect(secondResult.headCalls).toBe(0);
  });

  it('falls back to bucket.head when verified metadata is omitted', async () => {
    const { principal, sessionID, stub } = await fixture();
    const upload = await begin(
      stub,
      principal,
      sessionID,
      new TextEncoder().encode('fallback head')
    );
    await store(upload);
    const { result, headCalls } = await commitWithSpiedHead(stub, upload.input);
    expect(result).toMatchObject({ ok: true, value: { created: true } });
    expect(headCalls).toBe(1);
  });
});

describe('bounded blob cleanup', () => {
  it('cleans more than a SQL parameter limit in bounded alarm pages and refunds quota', async () => {
    const { principal, api, sessionID, stub } = await fixture();
    const uploads = [];
    for (let index = 0; index < 130; index++) {
      const upload = await begin(stub, principal, sessionID, new Uint8Array([index]));
      await store(upload);
      uploads.push(upload);
    }
    await expire(stub);
    // Advance bounded cleanup pages until the blob budget is reclaimed; a live
    // session can retain its separate future idle-retention alarm afterwards.
    await expect
      .poll(
        async () => {
          await runDurableObjectAlarm(stub);
          return sessionStateSchema.parse(await (await api.state(sessionID)).json());
        },
        { timeout: 10_000 }
      )
      .toMatchObject({ usage: { blobBytes: 0 } });
    for (const upload of uploads) expect(await testEnv.SESSION_SYNC_R2.head(upload.key)).toBeNull();
  }, 15_000);

  it('counts empty blobs against the metadata budget', async () => {
    const { principal, sessionID, stub } = await fixture();
    // Use the real persistence boundary with synthetic rows to reach the quota
    // without issuing thousands of identical empty-content uploads.
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      state.storage.transactionSync(() => {
        for (let index = 0; index < LIMITS.sessionBlobs; index++) {
          db.insert(blobs)
            .values({
              hash: index.toString(16).padStart(64, '0'),
              attempt: crypto.randomUUID(),
              bytes: 0,
              state: 'pending',
              deadline: Date.now() + LIMITS.uploadMs,
              created_at: Date.now(),
            })
            .run();
        }
      });
    });
    const result = await stub.beginBlob({
      principal,
      sessionID,
      blob: { hash: await sha256(new Uint8Array(0)), bytes: 0 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('storage_budget_exceeded');
  });

  it('caches blob count across reservations without repeating COUNT(*) scans and enforces sessionBlobs', async () => {
    const { principal, sessionID, stub } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      state.storage.transactionSync(() => {
        for (let index = 0; index < LIMITS.sessionBlobs - 3; index++) {
          db.insert(blobs)
            .values({
              hash: index.toString(16).padStart(64, '0'),
              attempt: crypto.randomUUID(),
              bytes: 0,
              state: 'pending',
              deadline: Date.now() + LIMITS.uploadMs,
              created_at: Date.now(),
            })
            .run();
        }
      });
    });

    const hashes = await Promise.all(
      [1, 2, 3, 4].map(n => sha256(new TextEncoder().encode(`cached-count-${n}`)))
    );

    const { countQueries, outcomes } = await runInDurableObject(stub, async (instance, state) => {
      let queries = 0;
      const originalExec = state.storage.sql.exec.bind(state.storage.sql);
      const execSpy = vi.spyOn(state.storage.sql, 'exec').mockImplementation(((
        query: string,
        ...bindings: unknown[]
      ) => {
        if (/select\s+count\s*\(/i.test(query)) queries += 1;
        return originalExec(query, ...bindings);
      }) as typeof state.storage.sql.exec);
      try {
        const results = [];
        for (const hash of hashes) {
          results.push(
            await instance.beginBlob({
              principal,
              sessionID,
              blob: { hash, bytes: 0 },
            })
          );
        }
        return { countQueries: queries, outcomes: results };
      } finally {
        execSpy.mockRestore();
      }
    });

    expect(countQueries).toBe(1);
    expect(outcomes.slice(0, 3).every(r => r.ok && r.value.status === 'upload')).toBe(true);
    const overflow = outcomes[3];
    expect(overflow?.ok).toBe(false);
    if (overflow && !overflow.ok) expect(overflow.error.code).toBe('storage_budget_exceeded');
  });

  it('decrements cached blob count for zero-byte cleanup once and never double-decrements', async () => {
    const { principal, sessionID, stub } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      state.storage.transactionSync(() => {
        for (let index = 0; index < LIMITS.sessionBlobs - 1; index++) {
          db.insert(blobs)
            .values({
              hash: index.toString(16).padStart(64, '0'),
              attempt: crypto.randomUUID(),
              bytes: 0,
              state: 'ready',
              deadline: Date.now() + LIMITS.uploadMs,
              created_at: Date.now(),
            })
            .run();
        }
      });
    });

    const empty = await begin(stub, principal, sessionID, new Uint8Array(0));
    const blocked = await stub.beginBlob({
      principal,
      sessionID,
      blob: { hash: await sha256(new Uint8Array([1])), bytes: 1 },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe('storage_budget_exceeded');

    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .update(blobs)
        .set({ deadline: Date.now() - blobOps.SWEEP_MARGIN_MS - 1000 })
        .where(eq(blobs.hash, empty.input.blob.hash))
        .run();
    });
    await runDurableObjectAlarm(stub);

    const admitted = await stub.beginBlob({
      principal,
      sessionID,
      blob: { hash: await sha256(new Uint8Array([2])), bytes: 1 },
    });
    expect(admitted.ok).toBe(true);

    const blockedAgain = await stub.beginBlob({
      principal,
      sessionID,
      blob: { hash: await sha256(new Uint8Array([3])), bytes: 1 },
    });
    expect(blockedAgain.ok).toBe(false);
    if (!blockedAgain.ok) expect(blockedAgain.error.code).toBe('storage_budget_exceeded');

    // Direct replayed finish() with the same cache must never double-decrement.
    const cache = new blobOps.BlobCountCache();
    cache.seed(2, 1_000);
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      state.storage.transactionSync(() => {
        const targetHash = 'e'.repeat(64);
        const targetAttempt = crypto.randomUUID();
        db.insert(blobs)
          .values({
            hash: targetHash,
            attempt: targetAttempt,
            bytes: 0,
            state: 'cleaning',
            deadline: 0,
            created_at: 0,
          })
          .run();
        const claim = [{ hash: targetHash, attempt: targetAttempt, key: 'unused' }];
        blobOps.finish(db, claim, 1_000, cache);
        blobOps.finish(db, claim, 1_000, cache);
      });
    });
    expect(cache.read(1_000)).toBe(1);
  });

  it('does not double-count blob count when tenant lease expansion rolls back and retries', async () => {
    const { principal, sessionID, stub } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      state.storage.transactionSync(() => {
        for (let index = 0; index < LIMITS.sessionBlobs - 2; index++) {
          db.insert(blobs)
            .values({
              hash: index.toString(16).padStart(64, '0'),
              attempt: crypto.randomUUID(),
              bytes: 0,
              state: 'ready',
              deadline: Date.now() + LIMITS.uploadMs,
              created_at: Date.now(),
            })
            .run();
        }
      });
    });

    // First non-empty upload exceeds the initial 0-byte tenant lease, forcing rollback + retry.
    const expanded = await stub.beginBlob({
      principal,
      sessionID,
      blob: { hash: await sha256(new Uint8Array(1024)), bytes: 1024 },
    });
    expect(expanded.ok).toBe(true);

    // One slot remains before LIMITS.sessionBlobs; rollback must not have double-incremented.
    const finalSlot = await stub.beginBlob({
      principal,
      sessionID,
      blob: { hash: await sha256(new Uint8Array([9])), bytes: 1 },
    });
    expect(finalSlot.ok).toBe(true);

    const overflow = await stub.beginBlob({
      principal,
      sessionID,
      blob: { hash: await sha256(new Uint8Array([10])), bytes: 1 },
    });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error.code).toBe('storage_budget_exceeded');
  });

  it('re-reads blob count from SQLite after cache TTL expiry or explicit invalidation', () => {
    const cache = new blobOps.BlobCountCache(100);
    cache.seed(42, 1_000);
    expect(cache.read(1_050)).toBe(42);
    expect(cache.read(1_100)).toBeUndefined();

    cache.seed(7, 2_000);
    expect(cache.read(2_010)).toBe(7);
    cache.invalidate();
    expect(cache.read(2_010)).toBeUndefined();
  });
});

describe('unreferenced blob grace period', () => {
  it('reclaims a superseded blob and reports blob_missing on a later reference', async () => {
    const { principal, api, sessionID, sourceID, stub } = await fixture();
    const upload = await begin(stub, principal, sessionID, new TextEncoder().encode('old content'));
    await store(upload);
    expect((await stub.commitBlob(upload.input)).ok).toBe(true);
    const ref = upload.input.blob;
    expect(
      (
        await api.apply(
          sessionID,
          batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', blob: ref }])
        )
      ).status
    ).toBe(200);
    expect(
      (
        await api.apply(
          sessionID,
          batch(sourceID, 1, 2, [{ op: 'put', kind: 'message', id: 'm', value: 'replacement' }])
        )
      ).status
    ).toBe(200);
    await runInDurableObject(stub, (_instance, state) => {
      const row = drizzle(state.storage).select().from(blobs).get();
      expect(row).toMatchObject({ state: 'unreferenced' });
      expect(row!.deadline).toBeLessThanOrEqual(Date.now());
      expect(row!.deadline).toBeGreaterThan(Date.now() - 10_000);
    });
    expect((await api.getBlob(sessionID, ref.hash)).status).toBe(200);
    await expire(stub);
    await runDurableObjectAlarm(stub);
    expect(await testEnv.SESSION_SYNC_R2.head(upload.key)).toBeNull();
    const response = await api.apply(
      sessionID,
      batch(sourceID, 2, 3, [{ op: 'put', kind: 'message', id: 'm', blob: ref }])
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'blob_missing', details: { hash: ref.hash } },
    });
    expect(await (await api.state(sessionID)).json()).toMatchObject({ usage: { blobBytes: 0 } });
  });

  it('keeps a blob re-referenced within grace, including a same-batch transfer', async () => {
    const { principal, api, sessionID, sourceID, stub } = await fixture();
    const upload = await begin(
      stub,
      principal,
      sessionID,
      new TextEncoder().encode('reused content')
    );
    await store(upload);
    expect((await stub.commitBlob(upload.input)).ok).toBe(true);
    const ref = upload.input.blob;
    expect(
      (
        await api.apply(
          sessionID,
          batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', blob: ref }])
        )
      ).status
    ).toBe(200);
    expect(
      (
        await api.apply(
          sessionID,
          batch(sourceID, 1, 2, [{ op: 'remove', kind: 'message', id: 'm', cause: 'revert' }])
        )
      ).status
    ).toBe(200);
    expect(
      (
        await api.apply(
          sessionID,
          batch(sourceID, 2, 3, [
            { op: 'put', kind: 'message', id: 'new', blob: ref },
            { op: 'put', kind: 'message', id: 'other', blob: ref },
            { op: 'remove', kind: 'message', id: 'new', cause: 'revert' },
          ])
        )
      ).status
    ).toBe(200);
    await expire(stub);
    await runDurableObjectAlarm(stub);
    expect(await testEnv.SESSION_SYNC_R2.head(upload.key)).not.toBeNull();
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(blobs).get()).toMatchObject({ state: 'ready' });
    });
  });
});

it('retains fresh uploads for grace and refreshes unreferenced upload hints', async () => {
  const { principal, sessionID, stub } = await fixture();
  const upload = await begin(stub, principal, sessionID, new TextEncoder().encode('new content'));
  await store(upload);
  expect((await stub.commitBlob(upload.input)).ok).toBe(true);
  await runInDurableObject(stub, (_instance, state) => {
    const db = drizzle(state.storage);
    const row = db.select().from(blobs).get()!;
    expect(row.state).toBe('unreferenced');
    expect(row.deadline).toBeGreaterThan(Date.now() + LIMITS.unreferencedMs - 10_000);
    db.update(blobs)
      .set({ deadline: Date.now() + 1000 })
      .where(eq(blobs.hash, row.hash))
      .run();
  });
  expect(await stub.beginBlob({ principal, sessionID, blob: upload.input.blob })).toMatchObject({
    ok: true,
    value: { status: 'ready' },
  });
  await runInDurableObject(stub, (_instance, state) => {
    expect(drizzle(state.storage).select().from(blobs).get()!.deadline).toBeGreaterThan(
      Date.now() + LIMITS.unreferencedMs - 10_000
    );
  });
});

it('bounds retained blob bytes during ten minutes of one-second supersessions', async () => {
  const { principal, sessionID, sourceID, stub } = await fixture();
  await runInDurableObject(stub, (_instance, state) => {
    const db = drizzle(state.storage);
    const bytes = 200 * 1024;
    const start = Date.now();
    let peak = 0;
    // Exercise real SQLite transitions with a logical clock. The lifecycle tests
    // above cover R2 deletion; these metadata-only fixtures have no physical objects.
    for (let index = 0; index < 600; index++) {
      const now = start + index * 1000;
      state.storage.transactionSync(() => {
        const ref = { hash: index.toString(16).padStart(64, '0'), bytes };
        const begun = blobOps.begin(db, principal, sessionID, ref, now);
        if (begun.status !== 'upload') throw new Error('Expected new upload');
        blobOps.commit(db, principal, sessionID, ref, begun.attempt, now);
        batchOps.apply(
          db,
          principal,
          sessionID,
          batch(sourceID, index, index + 1, [
            { op: 'put', kind: 'message', id: 'current', blob: ref },
          ]),
          ref.hash,
          now
        );
        peak = Math.max(peak, sessionOps.load(db)!.blob_bytes);
        const claimed = blobOps.claim(db, sessionOps.load(db)!, now);
        blobOps.finish(db, claimed, now);
      });
    }
    expect(peak).toBeLessThanOrEqual(62 * bytes);
    expect(sessionOps.load(db)!.blob_bytes).toBeLessThanOrEqual(61 * bytes);
    expect(peak).toBeLessThan(LIMITS.sessionBlobBytes);
  });
});

it('rejects a reference while a claimed blob is awaiting physical deletion', async () => {
  const { principal, api, sessionID, sourceID, stub } = await fixture();
  const upload = await begin(stub, principal, sessionID, new TextEncoder().encode('claim race'));
  await store(upload);
  expect((await stub.commitBlob(upload.input)).ok).toBe(true);
  await expire(stub);
  const claimed = await runInDurableObject(stub, (_instance, state) => {
    const db = drizzle(state.storage);
    return state.storage.transactionSync(() => blobOps.claim(db, sessionOps.load(db)!, Date.now()));
  });
  expect(claimed).toHaveLength(1);
  const response = await api.apply(
    sessionID,
    batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', blob: upload.input.blob }])
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: { code: 'blob_missing', details: { hash: upload.input.blob.hash } },
  });
  const begun = await stub.beginBlob({ principal, sessionID, blob: upload.input.blob });
  expect(begun).toMatchObject({ ok: false, error: { code: 'upload_in_progress' } });
  if (begun.ok) throw new Error('A claimed hash must not be admitted');
  const retryAt = Number(begun.error.details?.retryAt);
  expect(retryAt).toBeGreaterThan(Date.now());
  expect(retryAt).toBeLessThanOrEqual(Date.now() + 5000);
  await testEnv.SESSION_SYNC_R2.delete(claimed.map(row => row.key));
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.transactionSync(() =>
      blobOps.finish(drizzle(state.storage), claimed, Date.now())
    );
  });
  expect(await (await api.state(sessionID)).json()).toMatchObject({
    position: 0,
    usage: { blobBytes: 0 },
  });
});

it('retains R2 cleanup backoff across mutations and early alarm invocations', async () => {
  const { principal, api, sessionID, sourceID, stub } = await fixture();
  const upload = await begin(stub, principal, sessionID, new TextEncoder().encode('R2 outage'));
  await store(upload);
  expect((await stub.commitBlob(upload.input)).ok).toBe(true);
  await expire(stub);
  await runInDurableObject(stub, instance => {
    // Fault injection is confined to this object's environment.
    const exposed = instance as unknown as { env: Env; deleteAttempts: number };
    exposed.deleteAttempts = 0;
    exposed.env = {
      ...exposed.env,
      SESSION_SYNC_R2: {
        delete: async () => {
          exposed.deleteAttempts++;
          throw new Error('Synthetic R2 outage');
        },
      } as unknown as R2Bucket,
    };
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  const retryAt = await runInDurableObject(stub, (_instance, state) =>
    state.storage.get<number>('purgeRetryAt')
  );
  expect(retryAt).toBeGreaterThan(Date.now());
  const retry = await stub.beginBlob({ principal, sessionID, blob: upload.input.blob });
  expect(retry).toMatchObject({ ok: false, error: { code: 'upload_in_progress' } });
  if (retry.ok) throw new Error('A failed cleanup must keep its claim');
  expect(retry.error.details?.retryAt).toBeGreaterThanOrEqual(retryAt!);
  expect(
    (
      await api.apply(
        sessionID,
        batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'still writable' }])
      )
    ).status
  ).toBe(200);
  expect(
    (
      await stub.beginBlob({
        principal,
        sessionID,
        blob: { hash: await sha256(new TextEncoder().encode('next')), bytes: 4 },
      })
    ).ok
  ).toBe(true);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  const summaryDue = await runInDurableObject(stub, (_instance, state) =>
    state.storage.get<number>('summaryDueAt')
  );
  if (summaryDue === undefined) throw new Error('Expected a deferred summary deadline');
  expect(summaryDue).toBeLessThan(retryAt!);
  await runInDurableObject(stub, async (instance, state) => {
    expect('deleteAttempts' in instance && instance.deleteAttempts).toBe(1);
    expect(await state.storage.getAlarm()).toBe(summaryDue);
    expect(await state.storage.get('purgeRetryAt')).toBe(retryAt);
  });
  // Reaching the deferred summary deadline delivers it without waking cleanup early; the alarm
  // then returns to the retained purge backoff.
  await runInDurableObject(stub, async instance => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(summaryDue);
    try {
      await instance.alarm();
    } finally {
      clock.mockRestore();
    }
  });
  await runInDurableObject(stub, async (instance, state) => {
    expect('deleteAttempts' in instance && instance.deleteAttempts).toBe(1);
    expect(await state.storage.get<number>('summaryDueAt')).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(retryAt!);
    expect(await state.storage.get('purgeRetryAt')).toBe(retryAt);
  });
});

it('keeps aborted-upload retries beyond the remaining cleanup margin', async () => {
  const { principal, sessionID, stub } = await fixture();
  const upload = await begin(stub, principal, sessionID, new TextEncoder().encode('abort margin'));
  expect((await stub.abortBlob(upload.input)).ok).toBe(true);
  const deadline = Date.now() - 10_000;
  await runInDurableObject(stub, (_instance, state) => {
    drizzle(state.storage)
      .update(blobs)
      .set({ deadline })
      .where(eq(blobs.hash, upload.input.blob.hash))
      .run();
  });
  const retry = await stub.beginBlob({ principal, sessionID, blob: upload.input.blob });
  expect(retry).toMatchObject({ ok: false, error: { code: 'upload_in_progress' } });
  if (retry.ok) throw new Error('An aborted upload must wait for cleanup');
  expect(retry.error.details?.retryAt).toBeGreaterThanOrEqual(deadline + blobOps.SWEEP_MARGIN_MS);
});

it('sweeps orphaned objects under a tombstoned session prefix in bounded alarm pages', async () => {
  const { principal, api, sessionID, stub } = await fixture();
  const prefix = blobPrefix(principal, sessionID);
  const total = blobOps.CLEANUP_ITEMS + 7;
  for (let index = 0; index < total; index++) {
    await testEnv.SESSION_SYNC_R2.put(
      `${prefix}${index.toString(16).padStart(64, '0')}/${crypto.randomUUID()}`,
      new Uint8Array([index])
    );
  }
  expect((await api.remove(sessionID)).status).toBe(200);
  const remaining = await testEnv.SESSION_SYNC_R2.list({ prefix });
  expect(remaining.objects).toHaveLength(7);
  expect(remaining.truncated).toBe(false);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await testEnv.SESSION_SYNC_R2.list({ prefix })).objects).toEqual([]);
  expect(await runDurableObjectAlarm(stub)).toBe(false);
});

it('reclaims a late orphaned object after the upload row drains and the uploader crashed', async () => {
  const { principal, api, sessionID, stub } = await fixture();
  const upload = await begin(
    stub,
    principal,
    sessionID,
    new TextEncoder().encode('crashed late writer')
  );
  expect((await api.remove(sessionID)).status).toBe(200);
  await expire(stub);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  // The object lands after the tracked row and its cleanup pass have finished.
  await store(upload);
  expect(await testEnv.SESSION_SYNC_R2.head(upload.key)).not.toBeNull();
  expect((await api.remove(sessionID)).status).toBe(200);
  expect(await testEnv.SESSION_SYNC_R2.head(upload.key)).toBeNull();
});

it('backs off the tombstoned prefix sweep on R2 errors and resumes from the stored alarm', async () => {
  const { principal, sessionID, stub } = await fixture();
  const prefix = blobPrefix(principal, sessionID);
  const orphanKey = `${prefix}${'a'.repeat(64)}/${crypto.randomUUID()}`;
  await testEnv.SESSION_SYNC_R2.put(orphanKey, new Uint8Array([1]));
  const failed = await runInDurableObject(stub, async (instance, state) => {
    const exposed = instance as unknown as { env: Env };
    const original = exposed.env;
    const list = vi.fn(async () => {
      throw new Error('Synthetic R2 list outage');
    });
    exposed.env = {
      ...original,
      SESSION_SYNC_R2: {
        list,
        delete: original.SESSION_SYNC_R2.delete.bind(original.SESSION_SYNC_R2),
      } as unknown as R2Bucket,
    };
    try {
      const result = await instance.deleteSession({ principal, sessionID });
      return {
        result,
        listAttempts: list.mock.calls.length,
        retryAt: await state.storage.get<number>('purgeRetryAt'),
        alarm: await state.storage.getAlarm(),
      };
    } finally {
      exposed.env = original;
    }
  });
  expect(failed.result).toMatchObject({ ok: true });
  expect(failed.listAttempts).toBe(1);
  expect(failed.retryAt).toBeGreaterThan(Date.now());
  expect(failed.alarm).toBeGreaterThanOrEqual(failed.retryAt!);
  expect(await testEnv.SESSION_SYNC_R2.head(orphanKey)).not.toBeNull();
  const retryAt = failed.retryAt!;
  await runInDurableObject(stub, async (instance, state) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(retryAt + 1);
    try {
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(await state.storage.get('purgeRetryAt')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
  expect(await testEnv.SESSION_SYNC_R2.head(orphanKey)).toBeNull();
});

it('re-arms a failed prefix-sweep retry when an earlier alarm clears its own deadline', async () => {
  const { principal, sessionID, stub } = await fixture();
  const prefix = blobPrefix(principal, sessionID);
  const orphanKey = `${prefix}${'b'.repeat(64)}/${crypto.randomUUID()}`;
  await testEnv.SESSION_SYNC_R2.put(orphanKey, new Uint8Array([1]));
  const failed = await runInDurableObject(stub, async (instance, state) => {
    const exposed = instance as unknown as {
      env: Env;
      deferSummary(at: number): Promise<void>;
    };
    const original = exposed.env;
    exposed.env = {
      ...original,
      SESSION_SYNC_R2: {
        list: async () => {
          throw new Error('Synthetic R2 list outage');
        },
        delete: original.SESSION_SYNC_R2.delete.bind(original.SESSION_SYNC_R2),
      } as unknown as R2Bucket,
    };
    try {
      const result = await instance.deleteSession({ principal, sessionID });
      const retryAt = await state.storage.get<number>('purgeRetryAt');
      if (!result.ok || retryAt === undefined) {
        throw new Error('Expected a persisted prefix-sweep retry');
      }
      // A later retry deadline (a coalesced summary wakeup) moves the alarm
      // earlier than the failed prefix-sweep retry.
      const earlier = retryAt - 1000;
      await exposed.deferSummary(earlier);
      return { retryAt, earlier, alarm: await state.storage.getAlarm() };
    } finally {
      exposed.env = original;
    }
  });
  expect(failed.alarm).toBe(failed.earlier);
  const rearmed = await runInDurableObject(stub, async (instance, state) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(failed.earlier);
    try {
      await state.storage.deleteAlarm();
      await instance.alarm();
      return {
        alarm: await state.storage.getAlarm(),
        purgeRetryAt: await state.storage.get<number>('purgeRetryAt'),
        summaryDueAt: await state.storage.get<number>('summaryDueAt'),
      };
    } finally {
      clock.mockRestore();
    }
  });
  expect(rearmed.summaryDueAt).toBeUndefined();
  expect(rearmed.purgeRetryAt).toBe(failed.retryAt);
  expect(rearmed.alarm).toBe(failed.retryAt);
  await runInDurableObject(stub, async (instance, state) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(failed.retryAt);
    try {
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(await state.storage.get('purgeRetryAt')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
  expect(await testEnv.SESSION_SYNC_R2.head(orphanKey)).toBeNull();
});

it('fails a delayed local storage commit after the upload deadline and deletes it via waitUntil', async () => {
  const principal = personal(`slow-upload-${crypto.randomUUID()}`);
  const sessionID = newSessionID();
  const bytes = new TextEncoder().encode('delayed local storage commit');
  const hash = await sha256(bytes);
  const key = `${blobPrefix(principal, sessionID)}${hash}/${crypto.randomUUID()}`;
  const flushed = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const deleted: string[] = [];
  const put = vi.fn(async (_key: string, value: ReadableStream<Uint8Array>) => {
    const reader = value.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    flushed.resolve();
    await gate.promise;
  });
  const bucket = {
    put,
    delete: vi.fn(async (keys: string | string[]) => {
      deleted.push(...(Array.isArray(keys) ? keys : [keys]));
    }),
  } as unknown as R2Bucket;
  const abortBlob = vi.fn(async () => ({ ok: true as const, value: null }));
  const commitBlob = vi.fn(async () => ({
    ok: true as const,
    value: { version: 1 as const, hash, bytes: bytes.byteLength, created: true },
  }));
  const beginBlob = vi.fn(async () => ({
    ok: true as const,
    value: {
      status: 'upload' as const,
      attempt: crypto.randomUUID(),
      key,
      deadline: Date.now() + 1000,
    },
  }));
  const sessionStub = {
    beginBlob,
    abortBlob,
    commitBlob,
  } as unknown as DurableObjectStub<SessionSyncDO>;
  const env: Env = {
    ...testEnv,
    SESSION_SYNC_DO: {
      idFromName: (name: string) => name,
      get: () => sessionStub,
    } as unknown as Env['SESSION_SYNC_DO'],
    SESSION_SYNC_R2: bucket,
  };
  const token = await grant(principal);
  const now = Date.now();
  vi.useFakeTimers({ now });
  try {
    const waited: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        waited.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const responsePromise = app.request(
      `https://session-sync.test/v1/sessions/${sessionID}/blobs/${hash}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-length': String(bytes.byteLength),
        },
        body: bytes,
      },
      env,
      ctx
    );
    await flushed.promise;
    await vi.advanceTimersByTimeAsync(1000);
    for (
      let attempt = 0;
      attempt < 50 && (abortBlob.mock.calls.length === 0 || waited.length === 0);
      attempt++
    ) {
      await Promise.resolve();
    }
    const timedOutBeforePut = abortBlob.mock.calls.length === 1 && waited.length > 0;
    gate.resolve();
    const response = await responsePromise;
    await Promise.all(waited);
    expect(timedOutBeforePut).toBe(true);
    expect(response.status).toBe(408);
    expect(await response.json()).toMatchObject({ error: { code: 'upload_timeout' } });
    expect(abortBlob).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect(deleted).toEqual([key]);
  } finally {
    vi.useRealTimers();
    gate.resolve();
  }
});
