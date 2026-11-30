import { encodeAuditBatch } from '@kilocode/sts-contracts';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStreamDOStub, LEGACY_DRAIN_RETRY_MS } from '../src/dos/StreamDO';
import type { HotStoreGap, StreamDO } from '../src/dos/StreamDO';
import { archiveObjectKey, gzipJson } from '../src/relay/archive';
import { canonicalJson } from '../src/relay/canonical';
import { directBatchPrefix } from '../src/relay/direct-archive';
import {
  auditBatch,
  axiomOk,
  axiomRequests,
  captureLogs,
  env,
  eventIds,
  freezeClock,
  listObjectKeys,
  pageTexts,
  recordingFetch,
  uniqueStream,
} from './helpers';

/** One held row exactly as the previous build stored it: envelope, digest and counters. */
async function seedPending(
  stub: DurableObjectStub<StreamDO>,
  batches: AuditBatch[],
  arm = true
): Promise<void> {
  const rows = await Promise.all(
    batches.map(async batch => ({
      batch,
      envelope: await encodeAuditBatch(batch),
      digest: await sha256Hex(canonicalJson(batch)),
    }))
  );
  await runInDurableObject(stub, async (_instance, state) => {
    const entries: Record<string, unknown> = {};
    let bytes = 0;
    for (const { batch, envelope, digest } of rows) {
      entries[`pending:${String(batch.fromSeq).padStart(12, '0')}`] = {
        fromSeq: batch.fromSeq,
        toSeq: batch.toSeq,
        stream: batch.stream,
        digest,
        envelope,
        admittedAt: Date.now(),
      };
      bytes += envelope.byteLength;
    }
    entries['pending_counters'] = { rows: rows.length, bytes };
    entries['pending_state'] = { expectedSeq: 1, since: Date.now(), retry: null };
    await state.storage.put(entries);
    if (arm) await state.storage.setAlarm(Date.now() - 1_000);
    else await state.storage.deleteAlarm();
  });
}

/** Overwrites one held row's stored digest, as a tampered or replaced payload would read. */
async function corruptPendingDigest(
  stub: DurableObjectStub<StreamDO>,
  fromSeq: number
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const key = `pending:${String(fromSeq).padStart(12, '0')}`;
    const row = await state.storage.get<Record<string, unknown>>(key);
    if (!row) throw new Error('pending row missing');
    await state.storage.put(key, { ...row, digest: '0'.repeat(64) });
  });
}

type StorageView = {
  pending: { fromSeq: number; toSeq: number }[];
  hot: HotStoreGap[];
  parked: HotStoreGap[];
  counters: unknown;
  alarm: number | null;
  keys: string[];
};

function storageView(stub: DurableObjectStub<StreamDO>): Promise<StorageView> {
  return runInDurableObject(stub, async (_instance, state) => ({
    pending: [
      ...(
        await state.storage.list<{ fromSeq: number; toSeq: number }>({ prefix: 'pending:' })
      ).values(),
    ].filter((row): row is { fromSeq: number; toSeq: number } => typeof row === 'object'),
    hot: [...(await state.storage.list<HotStoreGap>({ prefix: 'hot_copy:' })).values()],
    parked: [...(await state.storage.list<HotStoreGap>({ prefix: 'hot_copy_parked:' })).values()],
    counters: await state.storage.get('pending_counters'),
    alarm: await state.storage.getAlarm(),
    keys: [...(await state.storage.list()).keys()],
  }));
}

/** One owed hot-copy row plus its legacy chain archive object, as the previous build left them. */
async function seedHotCopy(stub: DurableObjectStub<StreamDO>, batch: AuditBatch): Promise<void> {
  // The exact old envelope: the batch wrapped with its chain hashes, gzip JSON under the
  // zero-padded `toSeq` key. Hash values are synthetic; the drain reads identity, not the chain.
  const envelope = { batch, prevHash: '0'.repeat(64), hash: '1'.repeat(64) };
  await env.AUDIT_ARCHIVE.put(
    archiveObjectKey(batch.stream, batch.toSeq),
    await gzipJson(envelope),
    {
      httpMetadata: { contentType: 'application/gzip' },
    }
  );
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put<HotStoreGap>(`hot_copy:${String(batch.toSeq).padStart(12, '0')}`, {
      stream: batch.stream,
      fromSeq: batch.fromSeq,
      toSeq: batch.toSeq,
      reason: 'axiom_unavailable',
      recordedAt: new Date().toISOString(),
    });
    await state.storage.setAlarm(Date.now() - 1_000);
  });
}

describe('StreamDO legacy drain', () => {
  beforeEach(() => {
    freezeClock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('migrates formerly held out-of-order pending rows to both sinks and deletes only the rows', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-pending');
    const stub = getStreamDOStub(env, stream);
    // Seq 1-2 never arrives: the previous build held both batches behind that gap for good.
    const later = auditBatch(5, 6, stream);
    const earlier = auditBatch(3, 4, stream);
    await seedPending(stub, [later, earlier]);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.pending).toEqual([]);
    expect(view.counters).toBeUndefined();
    expect(view.keys).not.toContain('pending_state');
    expect(await listObjectKeys(directBatchPrefix(stream))).toHaveLength(2);
    const delivered = axiomRequests(http.requests).flatMap(eventIds);
    expect(delivered.sort()).toEqual(
      [...earlier.events, ...later.events].map(event => event.id).sort()
    );
    expect(
      logs.events().filter(event => event === 'audit_relay.legacy_pending_delivered')
    ).toHaveLength(2);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('keeps a pending row through an Axiom outage and deletes it only after both sinks confirm', async () => {
    let axiomDown = true;
    const http = recordingFetch(request =>
      axiomDown ? new Response('down', { status: 503 }) : axiomOk(request)
    );
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-outage');
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(7, 8, stream);
    await seedPending(stub, [batch]);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    let view = await storageView(stub);
    expect(view.pending).toHaveLength(1);
    // R2 may already hold the direct object; the custody row is the acknowledgement, so it stays.
    expect(view.alarm).not.toBeNull();
    expect(view.alarm as number).toBeGreaterThan(Date.now());

    axiomDown = false;
    vi.setSystemTime(Date.now() + LEGACY_DRAIN_RETRY_MS + 1_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    view = await storageView(stub);
    expect(view.pending).toEqual([]);
    expect(axiomRequests(http.requests).flatMap(eventIds)).toEqual(
      expect.arrayContaining(batch.events.map(event => event.id))
    );
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('keeps an invalid pending row byte for byte while a valid row still migrates', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-invalid');
    const stub = getStreamDOStub(env, stream);
    const bad = auditBatch(3, 3, stream);
    const good = auditBatch(4, 4, stream);
    await seedPending(stub, [bad, good]);
    await corruptPendingDigest(stub, bad.fromSeq);
    const [heldBefore] = (await storageView(stub)).pending;
    expect(heldBefore).toMatchObject({ fromSeq: 3, toSeq: 3 });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.pending).toEqual([heldBefore]);
    expect(view.alarm).not.toBeNull();
    expect(await listObjectKeys(directBatchPrefix(stream))).toHaveLength(1);
    expect(axiomRequests(http.requests).flatMap(eventIds)).toEqual(
      good.events.map(event => event.id)
    );
    expect(logs.events()).toContain('audit_relay.legacy_pending_invalid');
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('delivers an owed hot-copy row from its legacy chain object and leaves those bytes untouched', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-hot');
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(1, 2, stream);
    await seedHotCopy(stub, batch);
    const legacyKey = archiveObjectKey(stream, batch.toSeq);
    const before = new Uint8Array(await (await env.AUDIT_ARCHIVE.get(legacyKey))!.arrayBuffer());

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.hot).toEqual([]);
    const after = new Uint8Array(await (await env.AUDIT_ARCHIVE.get(legacyKey))!.arrayBuffer());
    expect(after).toEqual(before);
    // Axiom was the only sink owed: no direct R2 copy of the legacy range is written.
    expect(await listObjectKeys(directBatchPrefix(stream))).toEqual([]);
    expect(axiomRequests(http.requests).flatMap(eventIds)).toEqual(
      batch.events.map(event => event.id)
    );
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('never resends a parked hot-copy row', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-parked');
    const stub = getStreamDOStub(env, stream);
    const parked: HotStoreGap = {
      stream,
      fromSeq: 1,
      toSeq: 2,
      reason: 'archive_unreadable',
      recordedAt: new Date().toISOString(),
    };
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(`hot_copy_parked:${String(2).padStart(12, '0')}`, parked);
      await state.storage.setAlarm(Date.now() - 1_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.parked).toEqual([parked]);
    expect(axiomRequests(http.requests)).toEqual([]);
  });

  it('resumeLegacyDrain re-arms an actor whose alarm was lost, and is a no-op once drained', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-resume');
    const stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(3, 3, stream)], false);
    expect((await storageView(stub)).alarm).toBeNull();

    await stub.resumeLegacyDrain();
    expect((await storageView(stub)).alarm).not.toBeNull();

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await storageView(stub)).pending).toEqual([]);

    await runInDurableObject(stub, async (_instance, state) => state.storage.deleteAlarm());
    await stub.resumeLegacyDrain();
    expect((await storageView(stub)).alarm).toBeNull();
  });

  it('self-arms on cold start while legacy rows remain', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-cold');
    const stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(3, 3, stream)], false);

    await abortAllDurableObjects();
    expect((await storageView(getStreamDOStub(env, stream))).alarm).not.toBeNull();
  });

  it('acceptBatch serves a previous-build caller: direct delivery, accepted shape, nothing stored', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-accept');
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(9, 10, stream);

    const outcome = await stub.acceptBatch(batch, true);
    expect(outcome).toEqual({
      kind: 'accepted',
      stream,
      fromSeq: 9,
      toSeq: 10,
      hash: await sha256Hex(canonicalJson(batch)),
      archive: 'written',
      hotCopy: 'delivered',
    });
    expect(await listObjectKeys(directBatchPrefix(stream))).toHaveLength(1);
    expect((await storageView(stub)).keys).toEqual([]);
  });

  it('acceptBatch answers retry when direct delivery fails', async () => {
    vi.stubGlobal('fetch', recordingFetch(() => new Response('down', { status: 503 })).impl);
    const stream = uniqueStream('legacy-accept-retry');
    const stub = getStreamDOStub(env, stream);

    expect(await stub.acceptBatch(auditBatch(9, 9, stream))).toEqual({
      kind: 'retry',
      stream,
      fromSeq: 9,
      reason: 'archive',
      delaySeconds: LEGACY_DRAIN_RETRY_MS / 1000,
      headAdvancedAt: null,
    });
    expect((await storageView(stub)).keys).toEqual([]);
  });
});
