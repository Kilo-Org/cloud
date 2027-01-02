import { encodeAuditBatch } from '@kilocode/sts-contracts';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { STALE_ALARM_GRACE_MS } from '@kilocode/worker-utils';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRegistryDOStub } from '../src/dos/RegistryDO';
import {
  getStreamDOStub,
  LEGACY_DRAIN_RETRY_MS,
  LEGACY_DRAIN_WATCHDOG_MS,
  RETENTION_SWEEP_ROWS,
} from '../src/dos/StreamDO';
import type { HotStoreGap, StreamDO } from '../src/dos/StreamDO';
import {
  ARCHIVE_RETENTION_MS,
  archiveObjectKey,
  deadLetterKey,
  gzipJson,
} from '../src/relay/archive';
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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Fails promptly when an operation is head-of-line blocked behind unresolved drain I/O. */
async function within<T>(promise: Promise<T>, ms = 1_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('operation blocked behind drain')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** One held row exactly as the previous build stored it: envelope, digest and counters. */
async function seedPending(
  stub: DurableObjectStub<StreamDO>,
  batches: AuditBatch[],
  arm = true,
  admittedAt = Date.now()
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
        admittedAt,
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
  pendingParked: {
    fromSeq: number;
    toSeq: number;
    stream: string;
    digest: string;
    envelope: Uint8Array;
  }[];
  hot: HotStoreGap[];
  parked: HotStoreGap[];
  counters: unknown;
  cursor: { pending: string | null; hot: string | null; next: string } | undefined;
  drained: { stream: string; at: number } | undefined;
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
    pendingParked: [
      ...(
        await state.storage.list<NonNullable<StorageView['pendingParked']>[number]>({
          prefix: 'pending_parked:',
        })
      ).values(),
    ],
    hot: [...(await state.storage.list<HotStoreGap>({ prefix: 'hot_copy:' })).values()],
    parked: [...(await state.storage.list<HotStoreGap>({ prefix: 'hot_copy_parked:' })).values()],
    counters: await state.storage.get('pending_counters'),
    cursor: await state.storage.get<NonNullable<StorageView['cursor']>>('legacy_cursor'),
    drained: await state.storage.get<NonNullable<StorageView['drained']>>('legacy_drained'),
    alarm: await state.storage.getAlarm(),
    keys: [...(await state.storage.list()).keys()],
  }));
}

/** Owed hot-copy rows whose legacy archive objects are absent, so every delivery is rejected. */
async function seedRejectedHotRows(
  stub: DurableObjectStub<StreamDO>,
  stream: string,
  count: number
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const entries: Record<string, HotStoreGap> = {};
    for (let seq = 1; seq <= count; seq += 1) {
      entries[`hot_copy:${String(seq).padStart(12, '0')}`] = {
        stream,
        fromSeq: seq,
        toSeq: seq,
        reason: 'axiom_unavailable',
        recordedAt: new Date().toISOString(),
      };
    }
    await state.storage.put(entries);
    await state.storage.setAlarm(Date.now() - 1_000);
  });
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
    // The hot lane records the same content receipt the direct path records: the canonical
    // digest of the batch under its legacy archive key.
    const receipt = await runInDurableObject(
      getRegistryDOStub(env),
      async (_instance, state) =>
        await state.storage.get<{ digest: string; key: string; ackedAt: number }>(
          `axiom_receipt:${stream}:${batch.fromSeq}:${batch.toSeq}`
        )
    );
    expect(receipt).toEqual({
      digest: await sha256Hex(canonicalJson(batch)),
      key: legacyKey,
      ackedAt: expect.any(Number),
    });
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

    // Even once the coordinator marks this actor drained, the parked retained bytes stay: the
    // marker is not storage-empty, and those bytes bar later class removal.
    await stub.resumeLegacyDrain(stream);
    const marked = await storageView(stub);
    expect(marked.parked).toEqual([parked]);
    expect(marked.drained).toMatchObject({ stream });
  });

  it('parks a hot-copy row acked with different content instead of re-posting it every alarm', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-hot-conflict');
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(1, 2, stream);
    // The range was already acked in the registry with a different content digest, so the
    // legacy row's Axiom post lands but its ack note conflicts.
    await runInDurableObject(getRegistryDOStub(env), async (_instance, state) => {
      await state.storage.put(`axiom_receipt:${stream}:1:2`, {
        digest: '0'.repeat(64),
        key: archiveObjectKey(stream, 2),
        ackedAt: Date.now(),
      });
    });
    await seedHotCopy(stub, batch);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.hot).toEqual([]);
    expect(view.parked).toEqual([
      {
        stream,
        fromSeq: 1,
        toSeq: 2,
        reason: 'axiom_unavailable',
        recordedAt: expect.any(String),
      },
    ]);
    expect(logs.events()).toContain('audit_relay.legacy_hot_copy_ack_conflict');
    expect(logs.events()).not.toContain('audit_relay.legacy_hot_copy_failed');
    // Axiom saw the conflicting post exactly once; a later alarm must not post it again.
    expect(axiomRequests(http.requests)).toHaveLength(1);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() - 1_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(axiomRequests(http.requests)).toHaveLength(1);
    expect((await storageView(stub)).parked).toHaveLength(1);
  });

  it('parks a pending row acked with different content instead of retrying it every alarm', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-pending-conflict');
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(5, 6, stream);
    // The range was already acked in the registry with a different content digest, so the
    // pending row's delivery lands at both sinks but its ack note conflicts.
    await runInDurableObject(getRegistryDOStub(env), async (_instance, state) => {
      await state.storage.put(`axiom_receipt:${stream}:5:6`, {
        digest: '0'.repeat(64),
        key: archiveObjectKey(stream, 6),
        ackedAt: Date.now(),
      });
    });
    await seedPending(stub, [batch]);
    const heldBefore = await runInDurableObject(
      stub,
      async (_instance, state) =>
        await state.storage.get<NonNullable<StorageView['pendingParked']>[number]>(
          `pending:${String(batch.fromSeq).padStart(12, '0')}`
        )
    );

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    // Parked byte for byte under the non-retried key, gone from the live pending lane,
    // its counters cleared with the lane bookkeeping, and no legacy work left: the
    // drained marker is only written once `hasLegacyWork` is false.
    expect(view.pending).toEqual([]);
    expect(view.pendingParked).toEqual([heldBefore]);
    expect(view.counters).toBeUndefined();
    expect(view.drained).toMatchObject({ stream });
    await expect(stub.custodyCounts()).resolves.toEqual({ hotCopyParked: 1, axiomOwed: 0 });
    expect(logs.events()).toContain('audit_relay.legacy_pending_ack_conflict_parked');
    expect(logs.events()).not.toContain('audit_relay.legacy_pending_failed');
    expect(logs.lines).toContain(
      JSON.stringify({
        event: 'audit_relay.legacy_pending_ack_conflict_parked',
        stream,
        fromSeq: 5,
        toSeq: 6,
      })
    );
    // Axiom saw the conflicting delivery exactly once; a later alarm must not resend it.
    expect(axiomRequests(http.requests)).toHaveLength(1);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() - 1_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(axiomRequests(http.requests)).toHaveLength(1);
    const after = await storageView(stub);
    expect(after.pending).toEqual([]);
    expect(after.pendingParked).toEqual([heldBefore]);
  });

  it('resumeLegacyDrain re-arms an actor whose alarm was lost, and is a no-op once drained', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-resume');
    let stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(3, 3, stream)], false);
    await abortAllDurableObjects();
    stub = getStreamDOStub(env, stream);
    await runInDurableObject(stub, async (_instance, state) => state.storage.deleteAlarm());
    expect((await storageView(stub)).alarm).toBeNull();

    await stub.resumeLegacyDrain();
    expect((await storageView(stub)).alarm).not.toBeNull();

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await storageView(stub)).pending).toEqual([]);

    await runInDurableObject(stub, async (_instance, state) => state.storage.deleteAlarm());
    await stub.resumeLegacyDrain();
    expect((await storageView(stub)).alarm).toBeNull();
  });

  it('resumeLegacyDrain replaces a stale past alarm instead of keeping it armed', async () => {
    const stream = uniqueStream('legacy-resume-stale');
    let stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(3, 3, stream)], false);
    await abortAllDurableObjects();
    stub = getStreamDOStub(env, stream);
    const stale = Date.now() - STALE_ALARM_GRACE_MS - 1_000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(stale));

    const before = Date.now();
    await stub.resumeLegacyDrain();
    const alarm = (await storageView(stub)).alarm;
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeGreaterThanOrEqual(before);
  });

  it('preserves delivery backoff when the wake reply is lost and the call repeats', async () => {
    const http = recordingFetch(() => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-lost-wake-reply');
    let stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(3, 3, stream)], false);
    await abortAllDurableObjects();
    stub = getStreamDOStub(env, stream);

    await stub.resumeLegacyDrain(stream);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const backoff = (await storageView(stub)).alarm;
    expect(backoff).toBeGreaterThan(Date.now());

    // The caller never saw the first answer and repeats the unmarked call: the failed
    // delivery's backoff stays, and nothing is sent a second time.
    await getStreamDOStub(env, stream).resumeLegacyDrain(stream);

    const after = await storageView(stub);
    expect(after.pending).toHaveLength(1);
    expect(after.alarm).toBe(backoff);
    expect(axiomRequests(http.requests)).toHaveLength(1);
  });

  it('serialises resumeLegacyDrain alarm arming with backup state writes', async () => {
    const stream = uniqueStream('legacy-resume-alarm-lock');
    let stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(3, 3, stream)], false);
    await abortAllDurableObjects();
    stub = getStreamDOStub(env, stream);

    await runInDurableObject(stub, async (instance, state) => {
      // Register the stream once so the measured resume path reaches the alarm write directly.
      await instance.resumeLegacyDrain();
      await state.storage.deleteAlarm();

      const blockerEntered = deferred<void>();
      const releaseBlocker = deferred<void>();
      let alarmReadDuringBlock = false;
      let getOwner: object | undefined;
      let getDesc: PropertyDescriptor | undefined;
      let alarmOwner: object | undefined;
      let alarmDesc: PropertyDescriptor | undefined;
      let patchedGet = false;
      let patchedGetAlarm = false;
      let blocker: Promise<unknown> | undefined;
      let resume: Promise<void> | undefined;
      let resumed = false;

      try {
        getOwner = state.storage;
        while (!Object.prototype.hasOwnProperty.call(getOwner, 'get')) {
          const parent = Object.getPrototypeOf(getOwner) as object | null;
          if (parent === null) break;
          getOwner = parent;
        }
        getDesc = Object.getOwnPropertyDescriptor(getOwner, 'get');
        const originalGet = state.storage.get as unknown as (
          this: unknown,
          ...args: unknown[]
        ) => Promise<unknown>;
        alarmOwner = state.storage;
        while (!Object.prototype.hasOwnProperty.call(alarmOwner, 'getAlarm')) {
          const parent = Object.getPrototypeOf(alarmOwner) as object | null;
          if (parent === null) break;
          alarmOwner = parent;
        }
        alarmDesc = Object.getOwnPropertyDescriptor(alarmOwner, 'getAlarm');
        const originalGetAlarm = state.storage.getAlarm as unknown as (
          this: unknown,
          ...args: unknown[]
        ) => Promise<number | null>;

        let blockedOnce = false;
        Object.defineProperty(getOwner, 'get', {
          configurable: true,
          value: async function (this: unknown, ...args: unknown[]) {
            if (!blockedOnce && args[0] === 'dead_letter_backup_counters') {
              blockedOnce = true;
              blockerEntered.resolve();
              await releaseBlocker.promise;
            }
            return originalGet.apply(this, args);
          },
        });
        patchedGet = true;
        Object.defineProperty(alarmOwner, 'getAlarm', {
          configurable: true,
          value: function (this: unknown, ...args: unknown[]) {
            alarmReadDuringBlock = true;
            return originalGetAlarm.apply(this, args);
          },
        });
        patchedGetAlarm = true;

        const enqueuedAt = Date.now();
        blocker = instance.holdDeadLetterBackup({
          key: deadLetterKey(stream, new Date(enqueuedAt), 'test-msg'),
          owner: stream,
          enqueuedAt,
          messageId: 'test-msg',
          queue: 'audit-relay-dlq',
          bytes: new Uint8Array([1, 2, 3]),
          disposition: {
            fate: 'waiting',
            reason: 'test',
            attempts: 1,
            final: false,
            stream,
            fromSeq: null,
            toSeq: null,
          },
        });
        await blockerEntered.promise;

        resume = instance.resumeLegacyDrain().then(() => {
          resumed = true;
        });
        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect(alarmReadDuringBlock).toBe(false);
        expect(resumed).toBe(false);
      } finally {
        if (patchedGetAlarm && alarmOwner !== undefined) {
          if (alarmDesc === undefined) Reflect.deleteProperty(alarmOwner, 'getAlarm');
          else Object.defineProperty(alarmOwner, 'getAlarm', alarmDesc);
        }
        if (patchedGet && getOwner !== undefined) {
          if (getDesc === undefined) Reflect.deleteProperty(getOwner, 'get');
          else Object.defineProperty(getOwner, 'get', getDesc);
        }
        releaseBlocker.resolve();
      }
      await blocker;
      await resume;
      expect(resumed).toBe(true);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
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

  it('lists each wake planning prefix once across a cold start and immediate resume', async () => {
    const stream = uniqueStream('legacy-wake-work-count');
    const stub = getStreamDOStub(env, stream);
    const admittedAt = Date.now() - 30_000;
    const counts = new Map<string, number>();
    let restore: (() => void) | undefined;
    try {
      await runInDurableObject(stub, async (_instance, state) => {
        await Promise.all([
          state.storage.put('pending_parked:000000000001', {
            fromSeq: 1,
            toSeq: 1,
            stream,
            digest: '0'.repeat(64),
            envelope: new Uint8Array([1, 2, 3]),
            admittedAt,
          }),
          state.storage.put('dead_letter_backup:row-1', { heldAt: admittedAt }),
          state.storage.put('dead_letter_backup_conflict:row-1', { heldAt: admittedAt }),
        ]);

        const storage = state.storage;
        const originalList = storage.list as unknown as (
          this: unknown,
          ...args: unknown[]
        ) => Promise<unknown>;
        let owner: object = storage;
        while (!Object.prototype.hasOwnProperty.call(owner, 'list')) {
          const parent = Object.getPrototypeOf(owner) as object | null;
          if (parent === null) break;
          owner = parent;
        }
        const descriptor = Object.getOwnPropertyDescriptor(owner, 'list');
        Object.defineProperty(owner, 'list', {
          configurable: true,
          value: function (this: unknown, ...args: unknown[]) {
            const prefix = (args[0] as { prefix?: string } | undefined)?.prefix ?? '';
            counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
            return originalList.apply(this, args);
          },
        });
        restore = () => {
          if (descriptor === undefined) Reflect.deleteProperty(owner, 'list');
          else Object.defineProperty(owner, 'list', descriptor);
        };
      });

      await abortAllDurableObjects();
      const restarted = getStreamDOStub(env, stream);
      await restarted.resumeLegacyDrain(stream);
    } finally {
      restore?.();
    }

    expect(counts.get('pending:')).toBe(1);
    expect(counts.get('hot_copy:')).toBe(1);
    expect(counts.get('pending_parked:')).toBe(1);
    expect(counts.get('dead_letter_backup:')).toBe(1);
    expect(counts.get('dead_letter_backup_conflict:')).toBe(1);
    expect(counts.get('dead_letter_backup_expiry:')).toBe(1);
  });

  it('does not reuse a negative cold-wake snapshot after parked rows arrive', async () => {
    const stream = uniqueStream('legacy-wake-negative-snapshot');
    const stub = getStreamDOStub(env, stream);
    const admittedAt = Date.now() - 30_000;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_parked:000000000001', {
        fromSeq: 1,
        toSeq: 1,
        stream,
        digest: '0'.repeat(64),
        envelope: new Uint8Array([1, 2, 3]),
        admittedAt,
      });
    });

    await stub.resumeLegacyDrain(stream);

    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(
      admittedAt + ARCHIVE_RETENTION_MS
    );
  });

  it('surfaces a failed wake probe through the awaited path and recovers afterwards', async () => {
    const stream = uniqueStream('legacy-wake-probe-failure');
    const stub = getStreamDOStub(env, stream);
    await runInDurableObject(stub, async (instance, state) => {
      // Detach the constructor's successful snapshot before installing the failing list.
      await instance.resumeLegacyDrain(stream);
      let owner: object = state.storage;
      while (!Object.prototype.hasOwnProperty.call(owner, 'list')) {
        const parent = Object.getPrototypeOf(owner) as object | null;
        if (parent === null) break;
        owner = parent;
      }
      const descriptor = Object.getOwnPropertyDescriptor(owner, 'list');
      Object.defineProperty(owner, 'list', {
        configurable: true,
        value: () => Promise.reject(new Error('storage list failed')),
      });
      try {
        await expect(instance.resumeLegacyDrain(stream)).rejects.toThrow('storage list failed');
      } finally {
        if (descriptor === undefined) Reflect.deleteProperty(owner, 'list');
        else Object.defineProperty(owner, 'list', descriptor);
      }
      await expect(instance.resumeLegacyDrain(stream)).resolves.toBeUndefined();
    });
  });

  it('discards a stale wake snapshot when a concurrent hold adds legacy work during resume', async () => {
    const stream = uniqueStream('legacy-wake-concurrent-hold');
    const stub = getStreamDOStub(env, stream);
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    await abortAllDurableObjects();
    const restarted = getStreamDOStub(env, stream);

    await runInDurableObject(restarted, async (instance, state) => {
      const blockerEntered = deferred<void>();
      const releaseBlocker = deferred<void>();
      let armed = false;
      let blockedOnce = false;
      let getOwner: object = state.storage;
      while (!Object.prototype.hasOwnProperty.call(getOwner, 'get')) {
        const parent = Object.getPrototypeOf(getOwner) as object | null;
        if (parent === null) break;
        getOwner = parent;
      }
      const descriptor = Object.getOwnPropertyDescriptor(getOwner, 'get');
      const originalGet = state.storage.get as unknown as (
        this: unknown,
        ...args: unknown[]
      ) => Promise<unknown>;
      Object.defineProperty(getOwner, 'get', {
        configurable: true,
        value: async function (this: unknown, ...args: unknown[]) {
          if (armed && !blockedOnce && args[0] === 'legacy_stream') {
            blockedOnce = true;
            blockerEntered.resolve();
            await releaseBlocker.promise;
          }
          return originalGet.apply(this, args);
        },
      });
      try {
        armed = true;
        const resumed = instance.resumeLegacyDrain(stream);
        await blockerEntered.promise;
        const enqueuedAt = Date.now();
        await instance.holdDeadLetterBackup({
          key: deadLetterKey(stream, new Date(enqueuedAt), 'concurrent'),
          owner: stream,
          enqueuedAt,
          messageId: 'concurrent',
          queue: 'audit-relay-dlq',
          bytes: new Uint8Array([1, 2, 3]),
          disposition: {
            fate: 'waiting',
            reason: 'test',
            attempts: 1,
            final: false,
            stream,
            fromSeq: null,
            toSeq: null,
          },
        });
        releaseBlocker.resolve();
        await resumed;
      } finally {
        releaseBlocker.resolve();
        if (descriptor === undefined) Reflect.deleteProperty(getOwner, 'get');
        else Object.defineProperty(getOwner, 'get', descriptor);
      }

      expect(await state.storage.get('legacy_drained')).toBeUndefined();
      expect(await state.storage.get('dead_letter_backup_counters')).toBeDefined();
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it('a full slice of rejected pending rows never starves the healthy row behind them', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-cursor-pending');
    const stub = getStreamDOStub(env, stream);
    const rejected = Array.from({ length: 10 }, (_, index) =>
      auditBatch(index + 1, index + 1, stream)
    );
    const healthy = auditBatch(11, 11, stream);
    await seedPending(stub, [...rejected, healthy]);
    for (const batch of rejected) await corruptPendingDigest(stub, batch.fromSeq);

    // First alarm: the whole 10-row slice is rejected; the cursor persists past it.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    let view = await storageView(stub);
    expect(view.pending).toHaveLength(11);
    expect(view.cursor).toMatchObject({ pending: 'pending:000000000010' });
    expect(axiomRequests(http.requests)).toEqual([]);

    // Next alarm starts after the cursor and reaches the healthy 11th row.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    view = await storageView(stub);
    expect(view.pending).toHaveLength(10);
    expect(axiomRequests(http.requests).flatMap(eventIds)).toEqual(
      healthy.events.map(event => event.id)
    );

    // The following alarm wraps and retries the rejected rows; they stay byte for byte.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    view = await storageView(stub);
    expect(view.pending).toHaveLength(10);
    expect(view.cursor).toMatchObject({ pending: 'pending:000000000010' });
    expect(axiomRequests(http.requests)).toHaveLength(1);
    expect(view.drained).toBeUndefined();
  });

  it('a full slice of rejected hot-copy rows never starves the healthy row behind them', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('legacy-cursor-hot');
    const stub = getStreamDOStub(env, stream);
    await seedRejectedHotRows(stub, stream, 10);
    const healthy = auditBatch(11, 11, stream);
    await seedHotCopy(stub, healthy);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    let view = await storageView(stub);
    expect(view.hot).toHaveLength(11);
    expect(view.cursor).toMatchObject({ hot: 'hot_copy:000000000010' });
    expect(axiomRequests(http.requests)).toEqual([]);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    view = await storageView(stub);
    expect(view.hot).toHaveLength(10);
    expect(view.hot.every(row => row.toSeq <= 10)).toBe(true);
    expect(axiomRequests(http.requests).flatMap(eventIds)).toEqual(
      healthy.events.map(event => event.id)
    );
    expect(view.drained).toBeUndefined();
  });

  it('writes the drained marker once, after a pending-only actor reaches zero', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-drained-pending');
    const stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(4, 4, stream)]);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const view = await storageView(stub);
    expect(view.pending).toEqual([]);
    expect(view.drained).toMatchObject({ stream });
    const drainedLines = (): string[] =>
      logs.lines.filter(line => line.includes('audit_relay.legacy_drained'));
    expect(drainedLines()).toHaveLength(1);
    expect(drainedLines()[0]).toContain('"count":0');
    expect(drainedLines()[0]).toContain(stream);

    // A later wake and a coordinator resume never write or log it a second time.
    await runDurableObjectAlarm(stub);
    await stub.resumeLegacyDrain(stream);
    expect(drainedLines()).toHaveLength(1);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('serves custody counts and backup admissions while an alarm is suspended on network I/O', async () => {
    const stream = uniqueStream('decoupled-custody');
    const stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(1, 1, stream)]);
    const inputs = Array.from({ length: 4 }, (_, index) => {
      const enqueuedAt = Date.now() + index;
      const messageId = crypto.randomUUID();
      return {
        key: deadLetterKey(stream, new Date(enqueuedAt), messageId),
        owner: stream,
        enqueuedAt,
        messageId,
        queue: 'kilo-audit-dlq',
        bytes: new Uint8Array(new TextEncoder().encode(`held body ${index}`)),
        disposition: {
          fate: 'waiting' as const,
          reason: 'final_dlq_attempt' as const,
          attempts: 101,
          final: true,
          stream,
          fromSeq: index + 1,
          toSeq: index + 1,
        },
      };
    });

    // Run the alarm and the concurrent calls in the object's own I/O context: workerd rejects
    // overlapping stub RPCs to the same Durable Object while one request is suspended on I/O.
    await runInDurableObject(stub, async (instance, state) => {
      const gate = deferred<Response>();
      const fetchStarted = deferred<void>();
      let released = false;
      let gatedRequest: Parameters<typeof axiomOk>[0];
      const http = recordingFetch(request => {
        if (!released && request.url.startsWith('https://axiom.test/')) {
          gatedRequest = request;
          fetchStarted.resolve();
          return gate.promise;
        }
        return axiomOk(request);
      });
      vi.stubGlobal('fetch', http.impl);

      await state.storage.deleteAlarm();
      const alarmRun = instance.alarm();
      await fetchStarted.promise;
      try {
        const admissions = await within(
          Promise.all(inputs.map(input => instance.holdDeadLetterBackup(input)))
        );
        expect(admissions).toEqual(inputs.map(() => ({ kind: 'held' })));
        await expect(within(instance.custodyCounts())).resolves.toEqual({
          hotCopyParked: 0,
          axiomOwed: 5,
        });
      } finally {
        released = true;
        gate.resolve(axiomOk(gatedRequest));
        await alarmRun;
      }
    });

    for (const input of inputs) {
      const object = await env.AUDIT_ARCHIVE.get(input.key);
      expect(await object?.text()).toBe(new TextDecoder().decode(input.bytes));
    }
    await expect(stub.custodyCounts()).resolves.toEqual({ hotCopyParked: 0, axiomOwed: 0 });
  });

  it('purges an expired pending row instead of delivering it and logs only metadata', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-pending-expired');
    const stub = getStreamDOStub(env, stream);
    const canary = 'CANARY_PII_MARKER_PENDING_9b21';
    const batch = auditBatch(1, 1, stream);
    batch.events[0].data.attributes = { ...batch.events[0].data.attributes, canary };
    const admittedAt = Date.now() - ARCHIVE_RETENTION_MS - 60_000;
    await seedPending(stub, [batch], true, admittedAt);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.pending).toEqual([]);
    expect(view.counters).toBeUndefined();
    expect(view.alarm).toBeNull();
    expect(axiomRequests(http.requests)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([]);
    expect(logs.events()).toContain('audit_relay.legacy_pending_expired');
    expect(logs.lines.join('\n')).not.toContain(canary);
    await expect(stub.custodyCounts()).resolves.toEqual({ hotCopyParked: 0, axiomOwed: 0 });
  });

  it('purges expired parked pending rows and arms the earliest expiry for unexpired ones', async () => {
    const stream = uniqueStream('legacy-pending-parked-expired');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const expiredCanary = 'CANARY_PII_MARKER_PARKED_4d08';
    const expiredEnvelope = new TextEncoder().encode(expiredCanary);
    const heldEnvelope = new TextEncoder().encode('parked pending held');
    const expiredAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const heldAt = now - 30_000;
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put('pending_parked:000000000001', {
          fromSeq: 1,
          toSeq: 1,
          stream,
          digest: '0'.repeat(64),
          envelope: expiredEnvelope,
          admittedAt: expiredAt,
        }),
        state.storage.put('pending_parked:000000000002', {
          fromSeq: 2,
          toSeq: 2,
          stream,
          digest: '0'.repeat(64),
          envelope: heldEnvelope,
          admittedAt: heldAt,
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });
    const logs = captureLogs();

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.pendingParked.map(row => row.fromSeq)).toEqual([2]);
    expect(view.alarm).toBe(heldAt + ARCHIVE_RETENTION_MS);
    expect(logs.events()).toContain('audit_relay.legacy_pending_parked_expired');
    expect(logs.lines.join('\n')).not.toContain(expiredCanary);
  });

  it('arms the earliest retention expiry on resume and cold start for parked-only rows', async () => {
    const stream = uniqueStream('legacy-parked-expiry-wake');
    const stub = getStreamDOStub(env, stream);
    const admittedAt = Date.now() - 30_000;
    const expected = admittedAt + ARCHIVE_RETENTION_MS;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_parked:000000000003', {
        fromSeq: 3,
        toSeq: 3,
        stream,
        digest: '0'.repeat(64),
        envelope: new Uint8Array([1, 2, 3]),
        admittedAt,
      });
    });
    await abortAllDurableObjects();
    const restarted = getStreamDOStub(env, stream);
    await runInDurableObject(restarted, async (_instance, state) => state.storage.deleteAlarm());

    await restarted.resumeLegacyDrain(stream);
    expect((await storageView(restarted)).alarm).toBe(expected);

    await runInDurableObject(restarted, async (_instance, state) => state.storage.deleteAlarm());
    await abortAllDurableObjects();
    expect((await storageView(getStreamDOStub(env, stream))).alarm).toBe(expected);
  });

  it('stamps malformed legacy parked rows without admittedAt on first sweep', async () => {
    const stream = uniqueStream('legacy-parked-malformed');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put('pending_parked:000000000004', {
          fromSeq: 4,
          toSeq: 4,
          stream,
          digest: '0'.repeat(64),
          envelope: new Uint8Array([4, 5, 6]),
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.pendingParked).toHaveLength(1);
    expect(view.alarm).toBe(now + ARCHIVE_RETENTION_MS);
  });

  it('finishes a bounded pending sweep past one page and arms the real earliest expiry', async () => {
    const stream = uniqueStream('legacy-pending-sweep-cursor');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const admittedAt = now - 30_000;
    const expected = admittedAt + ARCHIVE_RETENTION_MS;
    const count = RETENTION_SWEEP_ROWS + 1;
    await runInDurableObject(stub, async (_instance, state) => {
      const entries: Record<string, unknown> = {};
      for (let seq = 1; seq <= count; seq += 1) {
        entries[`pending_parked:${String(seq).padStart(12, '0')}`] = {
          fromSeq: seq,
          toSeq: seq,
          stream,
          digest: '0'.repeat(64),
          envelope: new TextEncoder().encode(`held-${seq}`),
          admittedAt,
        };
      }
      await state.storage.put(entries);
      await state.storage.setAlarm(now - 1_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const afterFirst = await storageView(stub);
    expect(afterFirst.alarm).toBe(now);
    expect(afterFirst.keys).toContain('pending_sweep_cursor');

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const afterSecond = await storageView(stub);
    expect(afterSecond.pendingParked).toHaveLength(count);
    expect(afterSecond.keys).not.toContain('pending_sweep_cursor');
    expect(afterSecond.alarm).toBe(expected);
  });

  it('purges an expired pending row past the bounded sweep page instead of delivering it', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-pending-past-page-expired');
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(65, 65, stream);
    const envelope = await encodeAuditBatch(batch);
    const digest = await sha256Hex(canonicalJson(batch));
    const expiredAt = Date.now() - ARCHIVE_RETENTION_MS - 60_000;
    const entries: Record<string, unknown> = {};
    let bytes = 0;
    for (let seq = 1; seq <= RETENTION_SWEEP_ROWS; seq += 1) {
      const old = new TextEncoder().encode(`expired-${seq}`);
      entries[`pending:${String(seq).padStart(12, '0')}`] = {
        fromSeq: seq,
        toSeq: seq,
        stream,
        digest: '0'.repeat(64),
        envelope: old,
        admittedAt: expiredAt,
      };
      bytes += old.byteLength;
    }
    entries[`pending:${String(65).padStart(12, '0')}`] = {
      fromSeq: 65,
      toSeq: 65,
      stream,
      digest,
      envelope,
      admittedAt: expiredAt,
    };
    bytes += envelope.byteLength;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(entries);
      await state.storage.put('pending_counters', { rows: 65, bytes });
      await state.storage.put('pending_state', { expectedSeq: 1, since: Date.now(), retry: null });
      await state.storage.setAlarm(Date.now() - 1_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.pending).toEqual([]);
    expect(view.counters).toBeUndefined();
    expect(axiomRequests(http.requests)).toEqual([]);
    expect(await listObjectKeys(directBatchPrefix(stream))).toEqual([]);
    expect(logs.events()).toContain('audit_relay.legacy_pending_expired');
  });

  it('keeps the drain watchdog armed before the sweep can fail', async () => {
    const stream = uniqueStream('legacy-watchdog-before-sweep');
    const stub = getStreamDOStub(env, stream);
    await seedPending(stub, [auditBatch(1, 1, stream)], false);

    await runInDurableObject(stub, async (instance, state) => {
      let getOwner: object = state.storage;
      while (!Object.prototype.hasOwnProperty.call(getOwner, 'get')) {
        const parent = Object.getPrototypeOf(getOwner) as object | null;
        if (parent === null) break;
        getOwner = parent;
      }
      const getDesc = Object.getOwnPropertyDescriptor(getOwner, 'get');
      const originalGet = state.storage.get as unknown as (
        this: unknown,
        ...args: unknown[]
      ) => Promise<unknown>;
      Object.defineProperty(getOwner, 'get', {
        configurable: true,
        value: async function (this: unknown, ...args: unknown[]) {
          if (args[0] === 'pending_sweep_cursor') throw new Error('sweep failed');
          return originalGet.apply(this, args);
        },
      });
      const expected = Date.now() + LEGACY_DRAIN_WATCHDOG_MS;
      try {
        await expect(instance.alarm()).rejects.toThrow('sweep failed');
      } finally {
        if (getDesc === undefined) Reflect.deleteProperty(getOwner, 'get');
        else Object.defineProperty(getOwner, 'get', getDesc);
      }
      expect(await state.storage.getAlarm()).toBe(expected);
    });
  });

  it('arms an immediate wake for malformed or unstamped parked pending rows', async () => {
    const stream = uniqueStream('legacy-parked-planner-malformed');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put('pending_parked:000000000001', {
          fromSeq: 1,
          toSeq: 1,
          stream,
          digest: '0'.repeat(64),
          envelope: new Uint8Array([1, 2, 3]),
        }),
        state.storage.put('pending_parked:000000000002', 'not-an-object'),
      ]);
    });

    await abortAllDurableObjects();
    const restarted = getStreamDOStub(env, stream);
    expect((await storageView(restarted)).alarm).toBe(now);

    expect(await runDurableObjectAlarm(restarted)).toBe(true);
    const view = await storageView(restarted);
    expect(view.pendingParked).toHaveLength(1);
    expect(view.pendingParked[0].fromSeq).toBe(1);
    expect(view.alarm).toBe(now + ARCHIVE_RETENTION_MS);
  });

  it('arms a newly parked pending row expiry when the sweep ended with no next expiry', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-parked-after-sweep');
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(5, 6, stream);
    await runInDurableObject(getRegistryDOStub(env), async (_instance, state) => {
      await state.storage.put(`axiom_receipt:${stream}:5:6`, {
        digest: '0'.repeat(64),
        key: archiveObjectKey(stream, 6),
        ackedAt: Date.now(),
      });
    });
    const admittedAt = Date.now() - 30_000;
    await seedPending(stub, [batch], true, admittedAt);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_sweep_cursor', {
        pending: null,
        pendingDone: true,
        parked: null,
        parkedDone: true,
        nextExpiry: null,
      });
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const view = await storageView(stub);
    expect(view.pending).toEqual([]);
    expect(view.pendingParked).toHaveLength(1);
    expect(view.alarm).toBe(admittedAt + ARCHIVE_RETENTION_MS);
    expect(logs.events()).toContain('audit_relay.legacy_pending_ack_conflict_parked');
  });

  it('resumeLegacyDrain(stream) marks a zero-row actor found only by its old R2 keys', async () => {
    vi.stubGlobal('fetch', recordingFetch(request => axiomOk(request)).impl);
    const logs = captureLogs();
    const stream = uniqueStream('legacy-drained-r2');
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(1, 1, stream);
    await env.AUDIT_ARCHIVE.put(
      archiveObjectKey(stream, batch.toSeq),
      await gzipJson({ batch, prevHash: '0'.repeat(64), hash: '1'.repeat(64) })
    );

    // A misrouted resume (this object does not own that stream) marks nothing.
    await stub.resumeLegacyDrain(uniqueStream('legacy-drained-other'));
    expect((await storageView(stub)).drained).toBeUndefined();

    await stub.resumeLegacyDrain(stream);
    const view = await storageView(stub);
    expect(view.drained).toMatchObject({ stream });
    expect(view.alarm).toBeNull();
    expect(logs.events().filter(event => event === 'audit_relay.legacy_drained')).toHaveLength(1);

    await stub.resumeLegacyDrain(stream);
    expect(logs.events().filter(event => event === 'audit_relay.legacy_drained')).toHaveLength(1);
  });
});
