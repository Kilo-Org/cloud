import { encodeAuditBatch } from '@kilocode/sts-contracts';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GAP_PAGE_AFTER_MS,
  GAP_PAGE_ATTEMPTS,
  HOT_COPY_DRAIN_BUDGET_MS,
  PENDING_MAX_BYTES,
  PENDING_MAX_ROWS,
  PENDING_MISSING_PAGE_AFTER_MS,
  PENDING_ROW_OVERHEAD_BYTES,
  PENDING_WARN_PERCENT,
  StreamDO,
  getStreamDOStub,
} from '../src/dos/StreamDO';
import { AXIOM_INGEST_TIMEOUT_MS } from '../src/relay/axiom';
import type { StreamOutcome } from '../src/dos/StreamDO';
import { archiveObjectKey, writeArchivedBatch } from '../src/relay/archive';
import * as archive from '../src/relay/archive';
import { GENESIS_HASH, chainHash } from '../src/relay/chain';
import {
  SLACK_WEBHOOK,
  auditBatch,
  axiomOk,
  axiomRequests,
  env,
  eventIds,
  freezeClock,
  listObjectKeys,
  hotRows,
  pageTexts,
  pendingRows,
  readArchived,
  recordingFetch,
  requestBodyOf,
  seedPendingRows,
  uniqueStream,
} from './helpers';

type CustodyRetry = {
  fromSeq: number;
  digest: string;
  attempts: number;
  since: number;
  notBefore: number;
  reason: string;
};

function pendingRetry(stub: DurableObjectStub<StreamDO>): Promise<CustodyRetry | null> {
  return runInDurableObject(stub, async (_instance, state) => {
    const pending = await state.storage.get<{ retry: CustodyRetry | null }>('pending_state');
    return pending?.retry ?? null;
  });
}

function accepted(outcome: StreamOutcome): Extract<StreamOutcome, { kind: 'accepted' }> {
  if (outcome.kind !== 'accepted') throw new Error(`expected accepted, got ${outcome.kind}`);
  return outcome;
}

/**
 * Runs the next alarm at the persisted hot-copy deadline, so a retry the test means to happen is
 * not refused as early by the lane gate. Tests of an early wake call runDurableObjectAlarm itself.
 */
async function runAtHotDeadline(stub: DurableObjectStub<StreamDO>): Promise<boolean> {
  const hot = await runInDurableObject(stub, async (_instance, state) =>
    state.storage.get<{ notBefore: number | null }>('hot_state')
  );
  if (hot?.notBefore != null) vi.setSystemTime(hot.notBefore + 1);
  return runDurableObjectAlarm(stub);
}

/** The persisted hot-copy retry deadline, which an intended retry run has to start at. */
async function hotDeadline(stub: DurableObjectStub<StreamDO>): Promise<number> {
  const hot = await runInDurableObject(stub, async (_instance, state) =>
    state.storage.get<{ notBefore: number | null }>('hot_state')
  );
  if (hot?.notBefore == null) throw new Error('hot copy has no retry deadline');
  return hot.notBefore;
}

describe('StreamDO', () => {
  beforeEach(() => {
    freezeClock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('accepts contiguous batches and links each one to the previous hash', async () => {
    const stream = uniqueStream('ordering');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    const first = accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    const second = accepted(await stub.acceptBatch(auditBatch(3, 5, stream)));

    expect(first).toMatchObject({ fromSeq: 1, toSeq: 2, archive: 'written' });
    expect(second).toMatchObject({ fromSeq: 3, toSeq: 5, archive: 'written' });
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 5),
    ]);

    const stored = await readArchived(stream, 5);
    expect(stored.prevHash).toBe(first.hash);
    expect(stored.hash).toBe(second.hash);

    expect(http.requests).toHaveLength(2);
    expect(requestBodyOf(http.requests[0])).toHaveLength(2);
    expect(requestBodyOf(http.requests[1])).toHaveLength(3);
    expect(http.requests[0].url).toBe('https://api.axiom.co/v1/datasets/kilo-audit-test/ingest');
  });

  it('acks a batch that is fully at or below the head without writing again', async () => {
    const stream = uniqueStream('duplicate');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    const batch = auditBatch(1, 2, stream);
    accepted(await stub.acceptBatch(batch));
    const duplicate = await stub.acceptBatch(batch);

    expect(duplicate).toMatchObject({ kind: 'duplicate', toSeq: 2, headSeq: 2 });
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([archiveObjectKey(stream, 2)]);
    expect(http.requests).toHaveLength(1);
  });

  it('accepts a redelivered suffix of an archived batch that matches it', async () => {
    const stream = uniqueStream('duplicate-suffix');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(1, 4, stream);
    accepted(await stub.acceptBatch(batch));

    const suffix = { ...batch, fromSeq: 3, events: batch.events.slice(2) };
    expect(await stub.acceptBatch(suffix)).toMatchObject({ kind: 'duplicate', toSeq: 4 });
  });

  it('reports a duplicate whose content differs from the archive and never replays it', async () => {
    const stream = uniqueStream('duplicate-forged');
    let reject = true;
    const http = recordingFetch(request =>
      reject && request.url !== SLACK_WEBHOOK ? new Response('invalid', { status: 400 }) : axiomOk()
    );
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(1, 2, stream);
    expect(await stub.acceptBatch(batch)).toMatchObject({ kind: 'accepted', hotCopy: 'owed' });
    reject = false;

    const forged = auditBatch(1, 2, stream);
    expect(await stub.acceptBatch(forged)).toEqual({
      kind: 'duplicate_mismatch',
      stream,
      fromSeq: 1,
      toSeq: 2,
      reason: 'content',
    });
    const suffix = { ...forged, fromSeq: 2, events: forged.events.slice(1) };
    expect(await stub.acceptBatch(suffix)).toMatchObject({
      kind: 'duplicate_mismatch',
      reason: 'content',
    });
    expect(axiomRequests(http.requests)).toHaveLength(1);
    expect(await hotRows(stub)).toHaveLength(1);
  });

  it('compares a shorter redelivery with the longer archived batch that covers it', async () => {
    const stream = uniqueStream('duplicate-shorter');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);
    const batch = auditBatch(1, 4, stream);
    accepted(await stub.acceptBatch(batch));

    // No object ends at 2: the redelivery of 1..2 is compared with the object 1..4 covering it.
    const prefix = { ...batch, toSeq: 2, events: batch.events.slice(0, 2) };
    expect(await stub.acceptBatch(prefix)).toMatchObject({ kind: 'duplicate', toSeq: 2 });
    const middle = { ...batch, fromSeq: 2, toSeq: 3, events: batch.events.slice(1, 3) };
    expect(await stub.acceptBatch(middle)).toMatchObject({ kind: 'duplicate', toSeq: 3 });

    const forged = auditBatch(1, 2, stream);
    expect(await stub.acceptBatch(forged)).toMatchObject({
      kind: 'duplicate_mismatch',
      reason: 'content',
    });
  });

  it('reports a duplicate no archived object covers', async () => {
    const stream = uniqueStream('duplicate-unaligned');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    accepted(await stub.acceptBatch(auditBatch(3, 4, stream)));
    await env.AUDIT_ARCHIVE.delete(archiveObjectKey(stream, 2));

    // The object for 1..2 is gone, so the next object (3..4) does not cover seq 2.
    expect(await stub.acceptBatch(auditBatch(1, 2, stream))).toMatchObject({
      kind: 'duplicate_mismatch',
      reason: 'unaligned',
    });
  });

  it('retries a gap and accepts the batch once the missing range arrives', async () => {
    const stream = uniqueStream('gap');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    const gap = await stub.acceptBatch(auditBatch(3, 5, stream));
    expect(gap).toMatchObject({
      kind: 'retry',
      reason: 'gap',
      delaySeconds: 30,
      headAdvancedAt: null,
    });
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);

    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    const before = Date.now();
    expect(await stub.acceptBatch(auditBatch(6, 7, stream))).toMatchObject({ reason: 'gap' });
    const later = await stub.acceptBatch(auditBatch(6, 7, stream));
    if (later.kind !== 'retry') throw new Error(`expected retry, got ${later.kind}`);
    // The head just advanced, so a dead letter behind this gap can tell its backlog is draining.
    expect(later.headAdvancedAt).toBeGreaterThanOrEqual(before - 60_000);
    const filled = accepted(await stub.acceptBatch(auditBatch(3, 5, stream)));
    expect(filled).toMatchObject({ fromSeq: 3, toSeq: 5 });
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 5),
    ]);
  });

  it('pages once when a gap outlasts both thresholds, and watches the next gap afresh', async () => {
    const stream = uniqueStream('gap-stalled');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);
    const later = auditBatch(3, 5, stream);

    // A burst of batches past the gap reaches the attempt count at once, but not the age.
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    }

    // The same gap, first seen past the age threshold: the next batch pages, later ones do not.
    await runInDurableObject(stub, async (_instance, state) => {
      const watch = await state.storage.get<{ since: number }>('gap');
      if (!watch) throw new Error('gap watch missing');
      await state.storage.put('gap', { ...watch, since: Date.now() - GAP_PAGE_AFTER_MS });
    });
    expect(await stub.acceptBatch(later)).toMatchObject({
      kind: 'gap_stalled',
      expectedSeq: 1,
      attempts: GAP_PAGE_ATTEMPTS + 1,
      delaySeconds: 30,
    });
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });

    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    expect(await stub.acceptBatch(auditBatch(4, 6, stream))).toMatchObject({
      kind: 'retry',
      reason: 'gap',
    });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('gap')).toMatchObject({
        expectedSeq: 3,
        attempts: 1,
        paged: false,
      });
    });
  });

  it('accepts only the new suffix of a partially overlapping batch', async () => {
    const stream = uniqueStream('overlap');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    const head = accepted(await stub.acceptBatch(auditBatch(1, 3, stream)));
    const overlap = accepted(await stub.acceptBatch(auditBatch(2, 5, stream)));

    expect(overlap).toMatchObject({ fromSeq: 4, toSeq: 5 });
    const stored = await readArchived(stream, 5);
    expect(stored.prevHash).toBe(head.hash);
    expect(stored.batch.fromSeq).toBe(4);
    expect(stored.batch.events.map(event => event.data.attributes.seq)).toEqual([4, 5]);
    expect(requestBodyOf(http.requests[1])).toHaveLength(2);
  });

  it('acks an archived batch during an Axiom outage and delivers it from the alarm', async () => {
    const stream = uniqueStream('axiom-outage');
    let failing = true;
    const http = recordingFetch(request => {
      if (request.url === SLACK_WEBHOOK) return axiomOk();
      return failing ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const first = auditBatch(1, 2, stream);
    const second = auditBatch(3, 5, stream);

    expect(await stub.acceptBatch(first)).toMatchObject({
      kind: 'accepted',
      archive: 'written',
      hotCopy: 'owed',
    });
    // The whole hot copy is failing, so the next batch is archived without its own Axiom call.
    expect(await stub.acceptBatch(second)).toMatchObject({ kind: 'accepted', hotCopy: 'owed' });
    expect(axiomRequests(http.requests)).toHaveLength(1);
    expect((await hotRows(stub)).map(row => [row.fromSeq, row.toSeq, row.reason])).toEqual([
      [1, 2, 'axiom_unavailable'],
      [3, 5, 'pending'],
    ]);

    // Still down for two alarm runs in a row: that is a real failure, so the second run pages.
    expect(await runAtHotDeadline(stub)).toBe(true);
    expect(axiomRequests(http.requests)).toHaveLength(2);
    expect(pageTexts(http.requests)).toEqual([]);
    expect(await runAtHotDeadline(stub)).toBe(true);
    expect(axiomRequests(http.requests)).toHaveLength(3);
    expect(await hotRows(stub)).toHaveLength(2);

    failing = false;
    expect(await runAtHotDeadline(stub)).toBe(true);
    expect(await hotRows(stub)).toEqual([]);
    const delivered = axiomRequests(http.requests).slice(-2).map(eventIds);
    expect(delivered).toEqual([first.events.map(e => e.id), second.events.map(e => e.id)]);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 5),
    ]);
    const failingPage = new RegExp(
      `^bot: audit stream ${stream}: the Axiom hot copy is failing \\(axiom_unavailable\\) since `
    );
    const recoveredPage = new RegExp(
      `^bot: audit stream ${stream}: the Axiom hot copy recovered from axiom_unavailable`
    );
    expect(pageTexts(http.requests)).toEqual([
      expect.stringMatching(failingPage),
      expect.stringMatching(recoveredPage),
    ]);

    // A second real failure inside the hour is retried and logged, but pages nothing.
    failing = true;
    expect(await stub.acceptBatch(auditBatch(6, 7, stream))).toMatchObject({ hotCopy: 'owed' });
    expect(await runAtHotDeadline(stub)).toBe(true);
    expect(await runAtHotDeadline(stub)).toBe(true);
    failing = false;
    expect(await runAtHotDeadline(stub)).toBe(true);
    expect(await hotRows(stub)).toEqual([]);
    expect(pageTexts(http.requests)).toHaveLength(2);
  });

  it('pages nothing for failures the next alarm run clears', async () => {
    const stream = uniqueStream('axiom-sporadic');
    let failing = false;
    const http = recordingFetch(request => {
      if (request.url === SLACK_WEBHOOK) return axiomOk();
      return failing ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    for (let round = 0; round < 3; round += 1) {
      failing = true;
      const batch = auditBatch(round * 2 + 1, round * 2 + 2, stream);
      expect(await stub.acceptBatch(batch)).toMatchObject({ hotCopy: 'owed' });
      failing = false;
      expect(await runAtHotDeadline(stub)).toBe(true);
      expect(await hotRows(stub)).toEqual([]);
    }
    expect(axiomRequests(http.requests)).toHaveLength(6);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('parks a rejected row once a later row is delivered', async () => {
    const stream = uniqueStream('axiom-reject');
    const http = recordingFetch(request => {
      if (request.url === SLACK_WEBHOOK) return axiomOk();
      return requestBodyOf(request).length === 2
        ? new Response('invalid', { status: 400 })
        : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    // One rejection proves nothing yet: the row stays owed and the next batch waits for the alarm.
    expect(await stub.acceptBatch(auditBatch(1, 2, stream))).toMatchObject({ hotCopy: 'owed' });
    expect(await stub.acceptBatch(auditBatch(3, 5, stream))).toMatchObject({ hotCopy: 'owed' });
    expect(axiomRequests(http.requests)).toHaveLength(1);

    // The run rejects 1..2 again, delivers 3..5 after it, and only then parks 1..2.
    expect(await runAtHotDeadline(stub)).toBe(true);
    expect(axiomRequests(http.requests)).toHaveLength(3);
    expect((await hotRows(stub)).map(row => [row.fromSeq, row.reason])).toEqual([
      [1, 'axiom_rejected'],
    ]);
    expect(pageTexts(http.requests)).toEqual([
      `bot: audit stream ${stream}: parked seq 1..2 (axiom_rejected); Axiom refused this payload while later rows were delivered, so the archive keeps it and the hot copy will not have it`,
    ]);

    // The stream is healthy again, so the next batch is ingested inline.
    expect(await stub.acceptBatch(auditBatch(6, 8, stream))).toMatchObject({
      hotCopy: 'delivered',
    });
  });

  it.each([
    ['a missing dataset (404)', 404],
    ['a payload every row fails (400)', 400],
  ])(
    'keeps every row owed through %s and delivers them all once it is fixed',
    async (_, status) => {
      const stream = uniqueStream(`axiom-${status}`);
      let broken = true;
      const http = recordingFetch(request => {
        if (request.url === SLACK_WEBHOOK) return axiomOk();
        return broken ? new Response('broken', { status }) : axiomOk();
      });
      vi.stubGlobal('fetch', http.impl);
      const stub = getStreamDOStub(env, stream);
      const batches = [
        auditBatch(1, 2, stream),
        auditBatch(3, 4, stream),
        auditBatch(5, 6, stream),
      ];

      for (const batch of batches) {
        expect(await stub.acceptBatch(batch)).toMatchObject({ hotCopy: 'owed' });
      }
      expect(await runAtHotDeadline(stub)).toBe(true);
      expect(await runAtHotDeadline(stub)).toBe(true);
      expect((await hotRows(stub)).map(row => row.fromSeq)).toEqual([1, 3, 5]);
      expect(pageTexts(http.requests)).toEqual([
        expect.stringContaining('the Axiom hot copy is failing'),
      ]);

      broken = false;
      expect(await runAtHotDeadline(stub)).toBe(true);
      expect(await hotRows(stub)).toEqual([]);
      expect(axiomRequests(http.requests).slice(-3).map(eventIds)).toEqual(
        batches.map(batch => batch.events.map(event => event.id))
      );
      expect(pageTexts(http.requests)).toEqual([
        expect.stringContaining('the Axiom hot copy is failing'),
        expect.stringContaining('the Axiom hot copy recovered'),
      ]);
    }
  );

  it('parks 60 undeliverable rows without starving the row behind them', async () => {
    const stream = uniqueStream('poison-rows');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    // Rows 1..60 name archive objects that do not exist (archive_unreadable); 61..62 is genuine.
    const good = auditBatch(61, 62, stream);
    await writeArchivedBatch(env.AUDIT_ARCHIVE, {
      batch: good,
      prevHash: GENESIS_HASH,
      hash: await chainHash(GENESIS_HASH, good),
    });
    const recordedAt = new Date().toISOString();
    await runInDurableObject(stub, async (_instance, state) => {
      const rows: Record<string, unknown> = {};
      for (let seq = 1; seq <= 60; seq += 1) {
        rows[`hot_copy:${String(seq).padStart(12, '0')}`] = {
          stream,
          fromSeq: seq,
          toSeq: seq,
          reason: 'pending',
          recordedAt,
        };
      }
      rows['hot_copy:000000000062'] = {
        stream,
        fromSeq: 61,
        toSeq: 62,
        reason: 'pending',
        recordedAt,
      };
      await state.storage.put(rows);
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    // The first run parks 50 rows and, having listed a full page, re-arms at once; the second
    // parks the other 10 and delivers the genuine row.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(axiomRequests(http.requests).map(eventIds)).toEqual([good.events.map(e => e.id)]);
    const gaps = await hotRows(stub, 100);
    expect(gaps).toHaveLength(60);
    expect(gaps.every(row => row.reason === 'archive_unreadable')).toBe(true);
    // An archive that changed under the relay pages outside the hourly cap: at once for the first
    // run, then a summary once 10 minutes have passed, whatever else the alarm does.
    let pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain(
      '50 archive objects missing, undecodable or changed under the relay'
    );
    expect(pages[0]).toContain('(seq 1..50; 50 so far)');

    await runInDurableObject(stub, async (_instance, state) => {
      const watch = await state.storage.get<{ lastPageAt: number }>('unreadable');
      if (!watch) throw new Error('unreadable watch missing');
      await state.storage.put('unreadable', { ...watch, lastPageAt: Date.now() - 10 * 60_000 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('10 archive objects missing');
    expect(pages[1]).toContain('(seq 51..60; 60 so far)');
  });

  it('re-ingests an owed row from the archive, never from a redelivered message', async () => {
    const stream = uniqueStream('hot-pending');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    // What the commit write leaves if the instance dies before the ingest: archive objects for
    // 1..2 and 3..4, the head, the pending row for 1..2 and the safety-net alarm.
    const genuine = auditBatch(1, 4, stream);
    const low = { ...genuine, toSeq: 2, events: genuine.events.slice(0, 2) };
    const high = { ...genuine, fromSeq: 3, events: genuine.events.slice(2) };
    const lowHash = await chainHash(GENESIS_HASH, low);
    const highHash = await chainHash(lowHash, high);
    await writeArchivedBatch(env.AUDIT_ARCHIVE, {
      batch: low,
      prevHash: GENESIS_HASH,
      hash: lowHash,
    });
    await writeArchivedBatch(env.AUDIT_ARCHIVE, { batch: high, prevHash: lowHash, hash: highHash });
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put({
        head: { seq: 4, hash: highHash },
        'hot_copy:000000000002': {
          stream,
          fromSeq: 1,
          toSeq: 2,
          reason: 'pending',
          recordedAt: new Date().toISOString(),
        },
      });
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    // A redelivery whose prefix is forged ends in the genuine object 3..4, so it compares equal
    // there; its events for the owed row 1..2 are never sent to Axiom.
    const forged = { ...genuine, events: [...auditBatch(1, 2, stream).events, ...high.events] };
    expect(await stub.acceptBatch(forged)).toMatchObject({ kind: 'duplicate', toSeq: 4 });
    expect(http.requests).toEqual([]);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(axiomRequests(http.requests).map(eventIds)).toEqual([low.events.map(e => e.id)]);
    expect(http.requests[0].url).toBe('https://api.axiom.co/v1/datasets/kilo-audit-test/ingest');
    expect(await hotRows(stub)).toEqual([]);
  });

  it(
    'treats an Axiom ingest that times out as unavailable and skips the next inline post',
    async () => {
      const stream = uniqueStream('axiom-timeout');
      const http = recordingFetch(request => {
        if (request.url === SLACK_WEBHOOK) return axiomOk();
        // Never answers: only the ingest's own timeout ends the call.
        return Promise.withResolvers<Response>().promise;
      });
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        return Promise.race([http.impl(input, init), promise]);
      });
      const stub = getStreamDOStub(env, stream);

      const started = performance.now();
      expect(await stub.acceptBatch(auditBatch(1, 2, stream))).toMatchObject({
        kind: 'accepted',
        archive: 'written',
        hotCopy: 'owed',
      });
      expect(performance.now() - started).toBeGreaterThanOrEqual(AXIOM_INGEST_TIMEOUT_MS);
      // The stream is failing now, so the next batch is archived without its own Axiom call.
      expect(await stub.acceptBatch(auditBatch(3, 3, stream))).toMatchObject({ hotCopy: 'owed' });
      expect(axiomRequests(http.requests)).toHaveLength(1);
      expect((await hotRows(stub)).map(row => [row.fromSeq, row.reason])).toEqual([
        [1, 'axiom_unavailable'],
        [3, 'pending'],
      ]);
    },
    AXIOM_INGEST_TIMEOUT_MS + 10_000
  );

  /**
   * A fake clock that each Axiom ingest advances by `postMs`, so a catch-up's duration is exact.
   * Every ingest fails while `failing` is set. `posts` counts the ingests, and `holdNextPost()`
   * keeps the next one open until the test releases it.
   */
  function slowAxiom(postMs: number) {
    let held: { started: () => void; released: Promise<void> } | null = null;
    const control = {
      failing: true,
      posts: 0,
      now: () => Date.now(),
      advanceTo(ms: number) {
        vi.setSystemTime(ms);
      },
      holdNextPost() {
        const started = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        held = { started: started.resolve, released: released.promise };
        return { started: started.promise, release: released.resolve };
      },
    };
    const answer = () =>
      control.failing ? new Response('unavailable', { status: 503 }) : axiomOk();
    const http = recordingFetch(request => {
      if (!request.url.startsWith('https://api.axiom.co/')) return axiomOk();
      vi.setSystemTime(Date.now() + postMs);
      control.posts += 1;
      const hold = held;
      held = null;
      if (hold === null) return answer();
      hold.started();
      return hold.released.then(answer);
    });
    vi.stubGlobal('fetch', http.impl);
    return control;
  }

  it('stops starting new rows after about 5 s and re-arms at once', async () => {
    const stream = uniqueStream('drain-budget');
    const postMs = 2_000;
    const axiom = slowAxiom(postMs);
    const stub = getStreamDOStub(env, stream);
    // The first inline ingest fails, so the stream is failing and the later batches skip theirs.
    for (let seq = 1; seq <= 10; seq += 1) {
      expect(await stub.acceptBatch(auditBatch(seq, seq, stream))).toMatchObject({
        hotCopy: 'owed',
      });
    }
    axiom.failing = false;
    // The inline failure saved a hot-copy retry deadline: the run has to start at it.
    axiom.advanceTo(await hotDeadline(stub));

    // A run starts rows until about 5 s have passed: 0 s, 2 s and 4 s in, then it stops.
    const perRun = Math.ceil(HOT_COPY_DRAIN_BUDGET_MS / postMs);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await hotRows(stub)).toHaveLength(10 - perRun);
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm).toBeLessThanOrEqual(axiom.now());

    const expectedRuns = Math.ceil(10 / perRun);
    for (let runs = 1; runs < expectedRuns; runs += 1) {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    }
    expect(await hotRows(stub)).toEqual([]);
  });

  it('stops starting new rows after about 5 s, so a waiting batch goes first', async () => {
    const stream = uniqueStream('drain-budget-batch');
    const postMs = 2_000;
    const axiom = slowAxiom(postMs);
    const stub = getStreamDOStub(env, stream);
    for (let seq = 1; seq <= 20; seq += 1) {
      expect(await stub.acceptBatch(auditBatch(seq, seq, stream))).toMatchObject({
        hotCopy: 'owed',
      });
    }
    axiom.failing = false;
    // The run can only start at the saved deadline, so advance it before the held handshake:
    // otherwise no ingest starts and the handshake never completes.
    axiom.advanceTo(await hotDeadline(stub));

    // The run holds its first ingest open; the batch enters the object only once that ingest has
    // started, so the run provably holds the stream, and the ingest finishes only once the batch
    // has queued behind the run. Both hand-offs happen inside the object, not in the test.
    const firstPost = axiom.holdNextPost();
    const postsBefore = axiom.posts;
    let postsWhenAnswered: number | null = null;
    const acceptBatch = StreamDO.prototype.acceptBatch;
    vi.spyOn(StreamDO.prototype, 'acceptBatch').mockImplementation(async function (
      this: StreamDO,
      next
    ) {
      await firstPost.started;
      const outcome = acceptBatch.call(this, next);
      firstPost.release();
      const answered = () => {
        postsWhenAnswered = axiom.posts - postsBefore;
      };
      void outcome.then(answered, answered);
      return outcome;
    });
    const run = runDurableObjectAlarm(stub);
    const batch = stub.acceptBatch(auditBatch(21, 21, stream));

    expect(await run).toBe(true);
    expect(await batch).toMatchObject({ kind: 'accepted', fromSeq: 21, toSeq: 21 });
    // It was answered after the rows the run started in its first 5 s (0 s, 2 s and 4 s in), not
    // after all 20 (40 s), and before the catch-up resumes: the run re-armed at once, but no
    // later run has delivered a row yet.
    const perRun = Math.ceil(HOT_COPY_DRAIN_BUDGET_MS / postMs);
    expect(postsWhenAnswered).toBe(perRun);
    expect(await hotRows(stub)).toHaveLength(21 - perRun);
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm).toBeLessThanOrEqual(axiom.now());
  });

  it('probes the next row after a slow rejection past 5 s, and parks the reject', async () => {
    const stream = uniqueStream('drain-budget-reject');
    const bad = auditBatch(1, 1, stream);
    const healthy = auditBatch(2, 2, stream);
    let failing = true;
    const http = recordingFetch(request => {
      if (!request.url.startsWith('https://api.axiom.co/')) return axiomOk();
      if (failing) return new Response('unavailable', { status: 503 });
      if (eventIds(request).includes(bad.events[0].id)) {
        // The oldest row takes past 5 s, then Axiom refuses its payload.
        vi.setSystemTime(Date.now() + HOT_COPY_DRAIN_BUDGET_MS + 1_000);
        return new Response('too large', { status: 413 });
      }
      vi.setSystemTime(Date.now() + 100);
      return axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    expect(await stub.acceptBatch(bad)).toMatchObject({ hotCopy: 'owed' });
    expect(await stub.acceptBatch(healthy)).toMatchObject({ hotCopy: 'owed' });
    failing = false;
    // The inline failure saved a hot-copy retry deadline: the run has to start at it.
    vi.setSystemTime(await hotDeadline(stub));

    // One run: the reject is probed with the next row, which is delivered, so only the reject
    // is parked; the healthy row is never held behind it.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(axiomRequests(http.requests).map(eventIds).at(-1)).toEqual(
      healthy.events.map(event => event.id)
    );
    expect((await hotRows(stub)).map(row => [row.fromSeq, row.reason])).toEqual([
      [1, 'axiom_rejected'],
    ]);
    // Not a stream-wide failure: no "hot copy is failing" page, and the next batch posts inline.
    expect(pageTexts(http.requests).some(text => text.includes('hot copy is failing'))).toBe(false);
    expect(await stub.acceptBatch(auditBatch(3, 3, stream))).toMatchObject({
      hotCopy: 'delivered',
    });
  });
});

describe('StreamDO pending custody', () => {
  beforeEach(() => {
    freezeClock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** The queue's RPC when this build's consumer opts into custody. */
  function hold(stub: DurableObjectStub<StreamDO>, batch: AuditBatch): Promise<StreamOutcome> {
    return stub.acceptBatch(batch, true);
  }

  it('admits custody only for a caller that opts in, and keeps the old gap outcome otherwise', async () => {
    const stream = uniqueStream('custody-opt-in');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);
    const later = auditBatch(3, 5, stream);

    // An older caller (no capability argument) gets exactly the previous gap retry.
    expect(await stub.acceptBatch(later)).toMatchObject({
      kind: 'retry',
      reason: 'gap',
      delaySeconds: 30,
    });
    expect(await pendingRows(stub)).toEqual([]);

    // This deployment's consumer opts in and gets custody.
    expect(await stub.acceptBatch(later, true)).toMatchObject({ kind: 'pending', held: 'new' });
    expect(await pendingRows(stub)).toMatchObject([{ fromSeq: 3, toSeq: 5 }]);
  });

  it('refuses custody for a sequence the zero-padded key cannot order', async () => {
    const stream = uniqueStream('custody-seq-bound');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);

    expect(
      await hold(stub, auditBatch(1_000_000_000_000, 1_000_000_000_000, stream))
    ).toMatchObject({ kind: 'retry', reason: 'gap' });
    expect(await pendingRows(stub)).toEqual([]);
  });

  it('does not ack a reoffer as held when the stored bytes no longer match their metadata', async () => {
    const stream = uniqueStream('custody-bytes');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);
    const later = auditBatch(3, 4, stream);
    expect(await hold(stub, later)).toMatchObject({ kind: 'pending', held: 'new' });
    // Keep the metadata digest, replace the bytes with another valid batch of the same range.
    await runInDurableObject(stub, async (_instance, state) => {
      const key = 'pending:000000000003';
      const stored = await state.storage.get<Record<string, unknown>>(key);
      if (!stored) throw new Error('row missing');
      await state.storage.put(key, {
        ...stored,
        envelope: await encodeAuditBatch(auditBatch(3, 4, stream)),
      });
    });

    expect(await hold(stub, later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    expect(await pendingRows(stub)).toHaveLength(1);
  });

  it('waits for the durable retry deadline before custody archive work, whatever woke it', async () => {
    const stream = uniqueStream('custody-not-before');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 4, stream);
    const low = { ...log, toSeq: 2, events: log.events.slice(0, 2) };
    const high = { ...log, fromSeq: 3, events: log.events.slice(2) };

    expect(await hold(stub, high)).toMatchObject({ kind: 'pending' });
    accepted(await stub.acceptBatch(low));
    const [row] = await pendingRows(stub);
    const rewind = async (notBefore: number) => {
      await runInDurableObject(stub, async (_instance, state) => {
        const pending = await state.storage.get<Record<string, unknown>>('pending_state');
        if (!pending) throw new Error('pending state missing');
        await state.storage.put('pending_state', {
          ...pending,
          retry: {
            fromSeq: row.fromSeq,
            digest: row.digest,
            attempts: 1,
            since: Date.now(),
            notBefore,
            reason: 'archive',
          },
        });
        await state.storage.setAlarm(Date.now() - 1_000);
      });
    };

    // A wake that is not the custody retry must not do its archive work early.
    await rewind(Date.now() + 60_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([archiveObjectKey(stream, 2)]);
    expect(await pendingRows(stub)).toHaveLength(1);

    await rewind(Date.now() - 1_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 4),
    ]);
    expect(await pendingRows(stub)).toEqual([]);
  });

  it('keeps retry age through head progress and starts the successor at its first attempt', async () => {
    const stream = uniqueStream('custody-retry-row');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 8, stream);
    const range = (fromSeq: number, toSeq: number) => ({
      ...log,
      fromSeq,
      toSeq,
      events: log.events.slice(fromSeq - 1, toSeq),
    });
    expect(await hold(stub, range(3, 6))).toMatchObject({ kind: 'pending' });
    expect(await hold(stub, range(7, 8))).toMatchObject({ kind: 'pending' });
    const [firstRow, secondRow] = await pendingRows(stub);
    accepted(await stub.acceptBatch(range(1, 2)));

    let failFirst = true;
    const writes: number[] = [];
    const write = archive.writeArchivedBatch;
    vi.spyOn(archive, 'writeArchivedBatch').mockImplementation(async (bucket, object, strict) => {
      if (strict) {
        writes.push(object.batch.toSeq);
        if (failFirst || object.batch.toSeq === 8) throw new Error('R2 unavailable');
      }
      return write(bucket, object, strict);
    });

    const since = Date.now();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const first = await pendingRetry(stub);
    if (!first) throw new Error('first row has no retry');
    expect(first).toMatchObject({ fromSeq: 3, digest: firstRow.digest, attempts: 1, since });

    accepted(await stub.acceptBatch(range(3, 4)));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(writes).toEqual([6]);
    expect(await pendingRetry(stub)).toEqual(first);

    vi.setSystemTime(since + PENDING_MISSING_PAGE_AFTER_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const aged = await pendingRetry(stub);
    if (!aged) throw new Error('first row has no aged retry');
    expect(aged).toMatchObject({ fromSeq: 3, digest: firstRow.digest, attempts: 2, since });
    expect(pageTexts(http.requests)).toEqual([
      expect.stringContaining(
        `pending seq 3..6 has failed to archive since ${new Date(since).toISOString()}`
      ),
    ]);

    // A second head advance extends the unfinished proof; no write is allowed on that slice.
    accepted(await stub.acceptBatch(range(5, 5)));
    failFirst = false;
    vi.setSystemTime(aged.notBefore);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(writes).toEqual([6, 6]);
    expect(await pendingRetry(stub)).toEqual(aged);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(writes).toEqual([6, 6, 6, 8]);
    expect(await pendingRows(stub)).toMatchObject([{ fromSeq: 7, toSeq: 8 }]);
    expect(await pendingRetry(stub)).toMatchObject({
      fromSeq: 7,
      digest: secondRow.digest,
      attempts: 1,
      since: aged.notBefore,
      reason: 'archive',
    });
    expect(pageTexts(http.requests)).toHaveLength(1);
  });

  it.each([
    { nextSeq: 1, prior: 'none' },
    { nextSeq: 5, prior: 'terminal' },
    { nextSeq: 3, prior: 'none' },
    { nextSeq: 2, prior: 'terminal' },
    { nextSeq: 3, prior: 'invalid' },
  ])(
    'rejects a saved cursor with nextSeq $nextSeq and prior hash $prior',
    async ({ nextSeq, prior }) => {
      const stream = uniqueStream('custody-invalid-cursor');
      const http = recordingFetch(axiomOk);
      vi.stubGlobal('fetch', http.impl);
      const stub = getStreamDOStub(env, stream);
      const log = auditBatch(1, 6, stream);
      expect(await hold(stub, { ...log, fromSeq: 2, events: log.events.slice(1) })).toMatchObject({
        kind: 'pending',
      });
      const [row] = await pendingRows(stub);
      const { hash } = accepted(
        await stub.acceptBatch({ ...log, toSeq: 4, events: log.events.slice(0, 4) })
      );
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.put('pending_cursor', {
          stream,
          fromSeq: row.fromSeq,
          digest: row.digest,
          anchorSeq: 4,
          anchorHash: hash,
          nextSeq,
          previousHash: prior === 'none' ? null : prior === 'terminal' ? hash : 'invalid',
        });
      });

      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await pendingRows(stub)).toMatchObject([{ fromSeq: 2, toSeq: 6 }]);
      expect(await listObjectKeys(`streams/${stream}/`)).toEqual([archiveObjectKey(stream, 4)]);
      expect(pageTexts(http.requests)).toEqual([
        expect.stringContaining('pending seq 2..6 cannot be archived (unaligned)'),
      ]);
    }
  );

  it('keeps a held row when a self-hashed object is not linked to the committed head', async () => {
    const stream = uniqueStream('custody-orphan');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 2, stream);
    const held = { ...log, fromSeq: 2, toSeq: 2, events: log.events.slice(1) };

    expect(await hold(stub, held)).toMatchObject({ kind: 'pending' });
    accepted(await stub.acceptBatch(log));
    // Replace the committed object with one whose own hash is valid but whose predecessor is not
    // the chain the head commits to: only anchoring at head.hash can refuse it.
    await env.AUDIT_ARCHIVE.delete(archiveObjectKey(stream, 2));
    const orphanPrev = 'f'.repeat(64);
    await writeArchivedBatch(env.AUDIT_ARCHIVE, {
      batch: log,
      prevHash: orphanPrev,
      hash: await chainHash(orphanPrev, log),
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await pendingRows(stub)).toHaveLength(1);
    expect(pageTexts(http.requests)).toEqual([
      `bot: audit stream ${stream}: pending seq 2..2 cannot be archived (content); its bytes are kept and the stream stops draining pending custody`,
    ]);
    const head = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ seq: number }>('head')
    );
    expect(head).toMatchObject({ seq: 2 });
  });

  it('delivers a due cap warning while a gap and a retry deadline hold the drain', async () => {
    const stream = uniqueStream('custody-pressure-gap');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    expect(await hold(stub, auditBatch(3, 4, stream))).toMatchObject({ kind: 'pending' });
    const [row] = await pendingRows(stub);

    await runInDurableObject(stub, async (_instance, state) => {
      const pending = await state.storage.get<Record<string, unknown>>('pending_state');
      if (!pending) throw new Error('pending state missing');
      await state.storage.put('pending_state', {
        ...pending,
        retry: {
          fromSeq: row.fromSeq,
          digest: row.digest,
          attempts: 4,
          since: Date.now(),
          notBefore: Date.now() + 60_000,
          reason: 'archive',
        },
        // The pressure window is open; the gap's missing page is not due yet.
        pressureAt: Date.now() - 2 * 60 * 60 * 1000,
      });
      await state.storage.put('pending_counters', {
        rows: Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100) + 1,
        bytes: 0,
      });
      await state.storage.setAlarm(Date.now() - 1_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toEqual([expect.stringContaining('pending custody holds')]);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);
    expect(await pendingRows(stub)).toHaveLength(1);
  });

  it('does not retry the hot copy ahead of its backoff when a custody wake fires', async () => {
    const stream = uniqueStream('custody-hot-backoff');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    expect(await hold(stub, auditBatch(3, 4, stream))).toMatchObject({ kind: 'pending' });

    const recordedAt = new Date().toISOString();
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('hot_copy:000000000004', {
        stream,
        fromSeq: 3,
        toSeq: 4,
        reason: 'axiom_unavailable',
        recordedAt,
      });
      await state.storage.put('hot_state', {
        stream,
        attempts: 3,
        failing: { reason: 'axiom_unavailable', since: recordedAt, paged: false, agePaged: false },
        lastPageAt: null,
        notBefore: Date.now() + 10 * 60_000,
      });
      await state.storage.setAlarm(Date.now() - 1_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(axiomRequests(http.requests)).toHaveLength(0);
    expect(await hotRows(stub)).toHaveLength(1);
    expect(await pendingRows(stub)).toHaveLength(1);
  });

  it('keeps the earliest hot-copy retry when ordinary ingress keeps failing', async () => {
    const stream = uniqueStream('hot-inline-repeat');
    const http = recordingFetch(() => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const earlier = Date.now() + 10 * 60_000;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('hot_state', {
        stream,
        attempts: 0,
        failing: null,
        lastPageAt: null,
        notBefore: earlier,
      });
    });

    // An ordinary accepted batch whose inline ingest fails must leave the earlier gate in place.
    expect(await stub.acceptBatch(auditBatch(1, 2, stream))).toMatchObject({ hotCopy: 'owed' });
    const gate = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ notBefore: number | null }>('hot_state')
    );
    expect(gate?.notBefore).toBe(earlier);

    // The alarm gate therefore still blocks the retry before that due.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(axiomRequests(http.requests)).toHaveLength(1);
  });

  it('proves a duplicate many objects behind the head over bounded slices', async () => {
    const stream = uniqueStream('custody-cursor');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 30, stream);
    const duplicate = { ...log, fromSeq: 2, toSeq: 3, events: log.events.slice(1, 3) };
    const later = { ...log, fromSeq: 21, toSeq: 22, events: log.events.slice(20, 22) };

    expect(await hold(stub, duplicate)).toMatchObject({ kind: 'pending' });
    expect(await hold(stub, later)).toMatchObject({ kind: 'pending' });
    // Ten objects put the head at least nine objects past the held row's start.
    for (let from = 1; from <= 19; from += 2) {
      accepted(
        await stub.acceptBatch({
          ...log,
          fromSeq: from,
          toSeq: from + 1,
          events: log.events.slice(from - 1, from + 1),
        })
      );
    }
    const before = await listObjectKeys(`streams/${stream}/`);
    expect(before).toHaveLength(10);

    // The first alarm proves one bounded slice and keeps both rows: no deletion and no rewrite.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await pendingRows(stub)).map(row => row.fromSeq)).toEqual([2, 21]);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual(before);

    // The next wake finishes the fixed target, releases the duplicate, then drains the later row.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await pendingRows(stub)).toEqual([]);
    const after = await listObjectKeys(`streams/${stream}/`);
    expect(after).toHaveLength(11);
    expect(after).toContain(archiveObjectKey(stream, 22));
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('holds an out-of-order batch, acks it, and archives it once the gap fills', async () => {
    const stream = uniqueStream('custody-fill');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 5, stream);
    const low = { ...log, toSeq: 2, events: log.events.slice(0, 2) };
    const high = { ...log, fromSeq: 3, events: log.events.slice(2) };

    expect(await hold(stub, high)).toMatchObject({
      kind: 'pending',
      fromSeq: 3,
      toSeq: 5,
      expectedSeq: 1,
      held: 'new',
      rows: 1,
    });
    expect(await pendingRows(stub)).toMatchObject([{ fromSeq: 3, toSeq: 5, stream }]);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);
    // The wake is durable before the ack: the missing sequence's page is due an hour out.
    const alarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).toBeGreaterThanOrEqual(Date.now() + PENDING_MISSING_PAGE_AFTER_MS - 5_000);

    // No new traffic: the alarm runs, but with seq 1 still missing it archives nothing.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);
    expect(await pendingRows(stub)).toHaveLength(1);

    const first = accepted(await stub.acceptBatch(low));
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 5),
    ]);
    const stored = await readArchived(stream, 5);
    expect(stored.prevHash).toBe(first.hash);
    expect(stored.batch.fromSeq).toBe(3);
    expect(await pendingRows(stub)).toEqual([]);
    expect(await hotRows(stub)).toEqual([]);
    expect(axiomRequests(http.requests).map(eventIds)).toEqual([
      low.events.map(event => event.id),
      high.events.map(event => event.id),
    ]);
  });

  it('acks an identical reoffer without a second row or a second ingest', async () => {
    const stream = uniqueStream('custody-reoffer');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 6, stream);
    const low = { ...log, toSeq: 2, events: log.events.slice(0, 2) };
    const high = { ...log, fromSeq: 3, events: log.events.slice(2) };

    expect(await hold(stub, high)).toMatchObject({ kind: 'pending', held: 'new' });
    expect(await hold(stub, high)).toMatchObject({ kind: 'pending', held: 'existing' });
    expect(await pendingRows(stub)).toHaveLength(1);

    accepted(await stub.acceptBatch(low));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await pendingRows(stub)).toEqual([]);
    expect(axiomRequests(http.requests).map(eventIds)).toEqual([
      low.events.map(event => event.id),
      high.events.map(event => event.id),
    ]);
  });

  it('never replaces accepted bytes when the same key arrives with different content', async () => {
    const stream = uniqueStream('custody-conflict');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const original = auditBatch(3, 4, stream);
    expect(await hold(stub, original)).toMatchObject({ kind: 'pending', held: 'new' });
    const digest = (await pendingRows(stub))[0]?.digest;

    // Same key, different events: no custody, today's gap path, and the stored bytes stand.
    expect(await hold(stub, auditBatch(3, 4, stream))).toMatchObject({
      kind: 'retry',
      reason: 'gap',
      delaySeconds: 30,
    });
    expect(await pendingRows(stub)).toMatchObject([{ fromSeq: 3, toSeq: 4, digest }]);

    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const stored = await readArchived(stream, 4);
    expect(stored.batch.events.map(event => event.id)).toEqual(
      original.events.map(event => event.id)
    );
  });

  it('drains held rows in order and keeps a divergent held row instead of dropping it', async () => {
    const stream = uniqueStream('custody-overlap');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 9, stream);
    const low = { ...log, toSeq: 2, events: log.events.slice(0, 2) };
    const middle = { ...log, fromSeq: 3, toSeq: 6, events: log.events.slice(2, 6) };
    const overlapping = { ...log, fromSeq: 4, toSeq: 9, events: log.events.slice(3, 9) };
    // A held row for one committed sequence, with different events than the archive will hold.
    const divergent = auditBatch(5, 5, stream);

    expect(await hold(stub, middle)).toMatchObject({ kind: 'pending' });
    expect(await hold(stub, overlapping)).toMatchObject({ kind: 'pending' });
    expect(await hold(stub, divergent)).toMatchObject({ kind: 'pending' });
    expect((await pendingRows(stub)).map(row => row.fromSeq)).toEqual([3, 4, 5]);

    accepted(await stub.acceptBatch(low));
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    // 3..6 archives exactly and 4..9 takes the existing suffix path (7..9); the divergent row at
    // a committed sequence keeps its bytes and is paged instead of being dropped.
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 6),
      archiveObjectKey(stream, 9),
    ]);
    const tail = await readArchived(stream, 9);
    expect(tail.batch.fromSeq).toBe(7);
    expect(tail.batch.events.map(event => event.data.attributes.seq)).toEqual([7, 8, 9]);
    expect(await pendingRows(stub)).toMatchObject([{ fromSeq: 5, toSeq: 5 }]);
    expect(pageTexts(http.requests)).toEqual([
      `bot: audit stream ${stream}: pending seq 5..5 cannot be archived (content); its bytes are kept and the stream stops draining pending custody`,
    ]);
  });

  it('keeps a held batch and its wake across an eviction, then drains it after restart', async () => {
    const stream = uniqueStream('custody-restart');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 4, stream);
    const low = { ...log, toSeq: 2, events: log.events.slice(0, 2) };
    const high = { ...log, fromSeq: 3, events: log.events.slice(2) };

    expect(await hold(stub, high)).toMatchObject({ kind: 'pending', held: 'new' });
    await abortAllDurableObjects();

    const restarted = getStreamDOStub(env, stream);
    expect(await pendingRows(restarted)).toMatchObject([{ fromSeq: 3, toSeq: 4 }]);
    const alarm = await runInDurableObject(restarted, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).not.toBeNull();

    accepted(await restarted.acceptBatch(low));
    expect(await runDurableObjectAlarm(restarted)).toBe(true);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 4),
    ]);
    expect(await pendingRows(restarted)).toEqual([]);
  });

  it('refuses custody past the row cap and takes the gap path without evicting rows', async () => {
    const stream = uniqueStream('custody-row-cap');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);
    await seedPendingRows(stub, stream, PENDING_MAX_ROWS);

    expect(await hold(stub, auditBatch(3, 4, stream))).toMatchObject({
      kind: 'retry',
      reason: 'gap',
      delaySeconds: 30,
    });
    expect(await pendingRows(stub)).toHaveLength(PENDING_MAX_ROWS);
  });

  it('refuses custody past the byte cap while it still has rows', async () => {
    const stream = uniqueStream('custody-byte-cap');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stub = getStreamDOStub(env, stream);
    // With 60 KB envelopes the row cap binds first, so the fixture places the charged bytes on
    // the line directly; the byte cap is the guard for a future envelope-size change.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', {
        rows: 2,
        bytes: PENDING_MAX_BYTES - 2 * PENDING_ROW_OVERHEAD_BYTES,
      });
    });

    expect(await hold(stub, auditBatch(3, 4, stream))).toMatchObject({
      kind: 'retry',
      reason: 'gap',
    });
    expect(await pendingRows(stub)).toEqual([]);
  });

  it('adopts an archive object a crashed drain already wrote instead of writing it twice', async () => {
    const stream = uniqueStream('custody-adopt');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 4, stream);
    const low = { ...log, toSeq: 2, events: log.events.slice(0, 2) };
    const high = { ...log, fromSeq: 3, events: log.events.slice(2) };
    const lowHash = await chainHash(GENESIS_HASH, low);
    const highHash = await chainHash(lowHash, high);

    expect(await hold(stub, high)).toMatchObject({ kind: 'pending' });
    // What a crash between the object write and the head commit leaves: both objects and the row.
    await writeArchivedBatch(env.AUDIT_ARCHIVE, {
      batch: low,
      prevHash: GENESIS_HASH,
      hash: lowHash,
    });
    await writeArchivedBatch(env.AUDIT_ARCHIVE, { batch: high, prevHash: lowHash, hash: highHash });

    accepted(await hold(stub, low));
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await pendingRows(stub)).toEqual([]);
    const stored = await readArchived(stream, 4);
    expect(stored.hash).toBe(highHash);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 4),
    ]);
    expect(axiomRequests(http.requests).map(eventIds)).toEqual([
      low.events.map(event => event.id),
      high.events.map(event => event.id),
    ]);
  });

  it('keeps a held batch and pages when the archive object for its key already diverges', async () => {
    const stream = uniqueStream('custody-archive-conflict');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const log = auditBatch(1, 4, stream);
    const low = { ...log, toSeq: 2, events: log.events.slice(0, 2) };
    const high = { ...log, fromSeq: 3, events: log.events.slice(2) };
    const divergent = auditBatch(3, 4, stream);
    await writeArchivedBatch(env.AUDIT_ARCHIVE, {
      batch: divergent,
      prevHash: GENESIS_HASH,
      hash: await chainHash(GENESIS_HASH, divergent),
    });

    expect(await hold(stub, high)).toMatchObject({ kind: 'pending', held: 'new' });
    accepted(await stub.acceptBatch(low));
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await pendingRows(stub)).toMatchObject([{ fromSeq: 3, toSeq: 4 }]);
    const head = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ seq: number }>('head')
    );
    expect(head).toMatchObject({ seq: 2 });
    const stored = await readArchived(stream, 4);
    expect(stored.batch.events.map(event => event.id)).toEqual(
      divergent.events.map(event => event.id)
    );
    expect(pageTexts(http.requests)).toEqual([
      `bot: audit stream ${stream}: pending seq 3..4 cannot be archived (archive_conflict); its bytes are kept and the stream stops draining pending custody`,
    ]);
    // Stopped: the bytes stay, and only the watchdog re-check remains (no immediate re-arm).
    const alarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).toBeGreaterThan(Date.now());
  });

  it('keeps an undecodable held row, pages, and stops that stream', async () => {
    const stream = uniqueStream('custody-undecodable');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const high = auditBatch(3, 4, stream);
    expect(await hold(stub, high)).toMatchObject({ kind: 'pending' });
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending:000000000003', {
        stream,
        fromSeq: 3,
        toSeq: 4,
        digest: 'corrupt',
        envelope: new TextEncoder().encode('not a gzip frame'),
        admittedAt: Date.now(),
      });
    });

    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await pendingRows(stub)).toHaveLength(1);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([archiveObjectKey(stream, 2)]);
    expect(pageTexts(http.requests)).toEqual([
      `bot: audit stream ${stream}: pending seq 3..4 cannot be archived (undecodable); its bytes are kept and the stream stops draining pending custody`,
    ]);
  });

  it('pages a sequence missing for an hour with no new traffic and keeps the bytes', async () => {
    const stream = uniqueStream('custody-missing');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    expect(await hold(stub, auditBatch(3, 4, stream))).toMatchObject({ kind: 'pending' });

    await runInDurableObject(stub, async (_instance, state) => {
      const pending = await state.storage.get<{ since: number }>('pending_state');
      if (!pending) throw new Error('pending state missing');
      await state.storage.put('pending_state', {
        ...pending,
        since: Date.now() - PENDING_MISSING_PAGE_AFTER_MS - 60_000,
      });
      await state.storage.setAlarm(Date.now() - 1_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await pendingRows(stub)).toHaveLength(1);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([
      `bot: audit stream ${stream}: sequence 1 has been missing for 61 min while 1 later batches (from seq 3) wait in custody; the stream cannot archive them until it arrives`,
    ]);
    // The next page waits for the durable window; the wake stays armed.
    const alarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).not.toBeNull();
  });

  it('warns once at the cap warning line and not again inside the page window', async () => {
    const stream = uniqueStream('custody-pressure');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const seeded = Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100);
    await runInDurableObject(stub, async (_instance, state) => {
      // The counters place the store just under the row cap; the next admission trips the warning.
      await state.storage.put('pending_counters', { rows: seeded, bytes: seeded });
    });

    expect(await hold(stub, auditBatch(3, 4, stream))).toMatchObject({
      kind: 'pending',
      held: 'new',
    });
    expect(pageTexts(http.requests)).toEqual([expect.stringContaining('pending custody holds')]);
    expect(await hold(stub, auditBatch(5, 6, stream))).toMatchObject({
      kind: 'pending',
      held: 'new',
    });
    expect(pageTexts(http.requests)).toHaveLength(1);
  });
});
