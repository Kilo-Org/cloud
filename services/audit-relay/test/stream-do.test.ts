import { encodeAuditBatch } from '@kilocode/sts-contracts';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GAP_EPISODE_SETTLE_MS,
  GAP_PAGE_AFTER_MS,
  GAP_PAGE_ATTEMPTS,
  HOT_COPY_DRAIN_BUDGET_MS,
  PAGE_CLAIM_INTERVAL_MS,
  PENDING_MAX_BYTES,
  PENDING_MAX_ROWS,
  PENDING_MISSING_PAGE_AFTER_MS,
  PENDING_ROW_ALARM_MS,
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
  page,
  pageAction,
  pageTexts,
  pendingRows,
  readArchived,
  recordingFetch,
  requestBodyOf,
  seedPendingRows,
  uniqueStream,
} from './helpers';
import {
  NEXT_STEP_CUSTODY_PRESSURE,
  NEXT_STEP_CUSTODY_RETRY,
  NEXT_STEP_CUSTODY_STOP,
  NEXT_STEP_GAP,
  NEXT_STEP_HOT_COPY,
  NEXT_STEP_HOT_COPY_PARKED,
  NEXT_STEP_RESOLVED,
  PAGE_RETRY_MS,
} from '../src/page';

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

/** Ages the stream's current gap watch past the page's age threshold, keeping its attempt count. */
async function ageGapWatch(stub: DurableObjectStub<StreamDO>): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const watch = await state.storage.get<{ since: number }>('gap');
    if (!watch) throw new Error('gap watch missing');
    await state.storage.put('gap', { ...watch, since: Date.now() - GAP_PAGE_AFTER_MS });
  });
}

/** Ages the stream's open episode past the missing-sequence threshold and arms the alarm. */
async function ageEpisode(stub: DurableObjectStub<StreamDO>): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const episode = await state.storage.get<{ openedAt: number; lastEvidenceAt: number }>(
      'gap_episode'
    );
    if (!episode) throw new Error('gap episode missing');
    const aged = Date.now() - PENDING_MISSING_PAGE_AFTER_MS - 60_000;
    await state.storage.put('gap_episode', {
      ...episode,
      openedAt: aged,
      lastEvidenceAt: aged,
      clearSince: null,
    });
    await state.storage.setAlarm(Date.now() - 1_000);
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

  it('pages a stalled gap once, and keeps that page while the head moves to a new gap', async () => {
    const stream = uniqueStream('gap-stalled');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const later = auditBatch(3, 5, stream);

    // A burst of batches past the gap reaches the attempt count at once, but not the age.
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    }

    // The same gap, first seen past the age threshold: the next batch pages, later ones do not.
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(later)).toMatchObject({
      kind: 'gap_stalled',
      expectedSeq: 1,
      attempts: GAP_PAGE_ATTEMPTS + 1,
      delaySeconds: 30,
    });
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatch(
      new RegExp(
        `^bot: audit stream ${stream}: sequence 1 has waited \\d+ s for a batch and turned away ${GAP_PAGE_ATTEMPTS + 1} later ones`
      )
    );
    expect(pages[0].endsWith(pageAction(NEXT_STEP_GAP, 'on-call-runbook-gap'))).toBe(true);

    // The head moves (the missing batch arrives) and a later gap re-forms: a new gap record, but
    // the stream never left the episode, so it pages nothing.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(auditBatch(4, 6, stream))).toMatchObject({
        kind: 'retry',
        reason: 'gap',
      });
    }
    await ageGapWatch(stub);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('gap')).toMatchObject({ expectedSeq: 3, paged: false });
      expect(await state.storage.get('gap_episode')).toMatchObject({
        paged: ['missing_sequence'],
      });
    });
    expect(await stub.acceptBatch(auditBatch(4, 6, stream))).toMatchObject({
      kind: 'gap_stalled',
    });
    expect(pageTexts(http.requests)).toHaveLength(1);
  });

  it('pages one resolution after the episode settles, then a new episode pages again', async () => {
    const stream = uniqueStream('gap-episode');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const later = auditBatch(3, 5, stream);
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      await stub.acceptBatch(later);
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'gap_stalled' });
    expect(pageTexts(http.requests)).toHaveLength(1);

    // Both missing batches arrive. The episode then needs ten genuinely gap-free minutes: the
    // first observation with no pressure starts that window.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    accepted(await stub.acceptBatch(later));
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS + 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(
      pages[1].startsWith(`bot: audit stream ${stream}: the gap/custody episode opened at `)
    ).toBe(true);
    expect(pages[1].endsWith(pageAction(NEXT_STEP_RESOLVED, 'on-call-runbook-resolution'))).toBe(
      true
    );
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toBeUndefined();

    // A later gap is a new episode, so it pages again once it outlasts both thresholds.
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(auditBatch(7, 9, stream))).toMatchObject({
        kind: 'retry',
        reason: 'gap',
      });
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(auditBatch(7, 9, stream))).toMatchObject({
      kind: 'gap_stalled',
    });
    expect(pageTexts(http.requests)).toHaveLength(3);
  });

  it('keeps an owed resolution through a failed webhook, then sends it once and pages a new episode', async () => {
    const stream = uniqueStream('gap-resolution-owed');
    let slackDown = false;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const later = auditBatch(3, 5, stream);
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      await stub.acceptBatch(later);
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'gap_stalled' });
    expect(pageTexts(http.requests)).toHaveLength(1);

    // Both missing batches arrive; the first no-pressure observation starts the clear window.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    accepted(await stub.acceptBatch(later));
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS + 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);

    // The window passes while Slack is down: the owed resolution is durable before its send.
    slackDown = true;
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(2);
    const owed = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ closing: { at: number; headSeq: number } | null; paged: string[] }>(
        'gap_episode'
      )
    );
    if (!owed?.closing) throw new Error('resolution not owed');
    expect(owed.paged).toEqual(['missing_sequence']);
    // No busy loop: the one wake is the resolution's retry deadline, not now.
    const retryAt = owed.closing.at + PAGE_RETRY_MS;
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
    ).toBe(retryAt);

    // Slack recovers; the retry sends the identical resolution and deletes the episode.
    slackDown = false;
    vi.setSystemTime(retryAt);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(3);
    expect(pages[2]).toBe(pages[1]);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toBeUndefined();

    // A later stall is a new, independent episode and pages again.
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(auditBatch(7, 9, stream))).toMatchObject({
        kind: 'retry',
        reason: 'gap',
      });
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(auditBatch(7, 9, stream))).toMatchObject({
      kind: 'gap_stalled',
    });
    expect(pageTexts(http.requests)).toHaveLength(4);
  });

  it('closes an unpaged gap silently at settle, then a later gap opens a fresh episode', async () => {
    const stream = uniqueStream('gap-unpaged-settle');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    // Two turn-aways, far short of the page thresholds: the episode exists but never pages.
    expect(await stub.acceptBatch(auditBatch(3, 5, stream))).toMatchObject({
      kind: 'retry',
      reason: 'gap',
    });
    expect(await stub.acceptBatch(auditBatch(3, 5, stream))).toMatchObject({
      kind: 'retry',
      reason: 'gap',
    });
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toMatchObject({ paged: [] });

    // The gap closes; the first no-pressure observation starts the clear window, and the unpaged
    // record is discarded after it, never resolved.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    accepted(await stub.acceptBatch(auditBatch(3, 5, stream)));
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS + 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toMatchObject({ paged: [], clearSince: expect.any(Number) });
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toEqual([]);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toBeUndefined();

    // A later stall starts a fresh episode and pages, so the discarded record cannot suppress it.
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(auditBatch(7, 9, stream))).toMatchObject({
        kind: 'retry',
        reason: 'gap',
      });
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(auditBatch(7, 9, stream))).toMatchObject({
      kind: 'gap_stalled',
    });
    expect(pageTexts(http.requests)).toHaveLength(1);
  });

  it('never resends a failed page after the range is archived, and closes the unpaged episode silently', async () => {
    const stream = uniqueStream('gap-no-resend');
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const later = auditBatch(3, 5, stream);
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      await stub.acceptBatch(later);
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'gap_stalled' });
    expect(pageTexts(http.requests)).toHaveLength(1);
    const failedAt = await runInDurableObject(stub, async (_instance, state) => {
      const episode = await state.storage.get<{ attempts: Record<string, { at: number }> }>(
        'gap_episode'
      );
      return episode?.attempts['missing_sequence']?.at ?? null;
    });
    if (failedAt === null) throw new Error('failed page not recorded');

    // The whole gap archives while Slack is down. Slack recovers before the page's own retry
    // deadline, but the page describes a gap the archive now has: it is never sent.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    accepted(await stub.acceptBatch(later));
    slackDown = false;
    vi.setSystemTime(failedAt + PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const cleared = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ attempts: Record<string, unknown>; clearSince: number | null }>(
        'gap_episode'
      )
    );
    if (!cleared) throw new Error('episode closed before its clear window');
    expect(cleared.attempts).toEqual({});
    expect(cleared.clearSince).toBe(failedAt + PAGE_RETRY_MS);

    // Nothing was ever paged, so the clear window ends in silence instead of a resolution.
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toBeUndefined();
  });

  it('keeps the episode open across a partial head and long dead-letter retries, then counts clear minutes', async () => {
    const stream = uniqueStream('gap-partial-head');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    accepted(await stub.acceptBatch(auditBatch(1, 1, stream)));
    const later = auditBatch(3, 5, stream);
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    for (let attempt = 1; attempt < GAP_PAGE_ATTEMPTS - 1; attempt += 1) {
      expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'gap_stalled', expectedSeq: 2 });
    expect(pageTexts(http.requests)).toHaveLength(1);

    // During the simulated DLQ retry intervals, the head does not move. The one page stays open
    // and the episode remembers the range it turned away.
    for (let retry = 0; retry < 3; retry += 1) {
      vi.setSystemTime(Date.now() + 15 * 60_000);
      expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
      expect(
        await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
      ).toMatchObject({ blockedToSeq: 5, paged: ['missing_sequence'] });
    }
    expect(pageTexts(http.requests)).toHaveLength(1);

    // The head advances one sequence into the same episode. Many quiet minutes have passed, but
    // seq 3..5 is still not archived, so the episode must not resolve.
    accepted(await stub.acceptBatch(auditBatch(2, 2, stream)));
    vi.setSystemTime(Date.now() + 3 * GAP_EPISODE_SETTLE_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toMatchObject({ blockedToSeq: 5, paged: ['missing_sequence'], clearSince: null });

    // The range archives. The ten gap-free minutes then start at the first observation that finds
    // no pressure: one millisecond before that window ends, nothing is closed.
    accepted(await stub.acceptBatch(later));
    vi.setSystemTime(Date.now() + PENDING_ROW_ALARM_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const cleared = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ clearSince: number | null }>('gap_episode')
    );
    if (cleared?.clearSince == null) throw new Error('clear window not started');
    const settledAt = cleared.clearSince + GAP_EPISODE_SETTLE_MS;
    vi.setSystemTime(settledAt - 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toMatchObject({ clearSince: cleared.clearSince });
    expect(pageTexts(http.requests)).toHaveLength(1);
    vi.setSystemTime(settledAt);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toBeUndefined();
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('is over; the head is at seq 5');
  });

  it('carries a legacy gap page, a legacy dead-letter hour and a legacy page attempt forward', async () => {
    const stream = uniqueStream('legacy-episode');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const since = Date.now() - GAP_PAGE_AFTER_MS;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('gap', {
        expectedSeq: 1,
        since,
        attempts: GAP_PAGE_ATTEMPTS,
        paged: true,
      });
    });

    // The previous build already paged this gap: the first episode this build records keeps that
    // history, so the same gap never pages twice.
    expect(await stub.acceptBatch(auditBatch(3, 5, stream))).toMatchObject({
      kind: 'retry',
      reason: 'gap',
    });
    expect(pageTexts(http.requests)).toEqual([]);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toMatchObject({ paged: ['missing_sequence'], openedAt: since });

    // The previous build's dead-letter timestamp is the current hour's budget.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('dead_letter_paged_at', Date.now() - 60_000);
    });
    expect(await stub.claimOperatorPage('dead_letter')).toBe(false);
    expect(await stub.claimOperatorPage('dead_letter', Date.now() + PAGE_CLAIM_INTERVAL_MS)).toBe(
      true
    );

    // A single stored attempt from the previous build keeps its own deadline and exact text.
    const attemptAt = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('gap_episode', {
        stream,
        openedAt: since,
        lastEvidenceAt: attemptAt,
        paged: [],
        attempt: {
          issue: 'missing_sequence',
          at: attemptAt,
          page: {
            message: `audit stream ${stream}: stored page`,
            nextStep: NEXT_STEP_GAP,
            anchor: 'on-call-runbook-gap',
          },
        },
        closing: null,
      });
      await state.storage.setAlarm(attemptAt + PAGE_RETRY_MS);
    });
    vi.setSystemTime(attemptAt + PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain(`audit stream ${stream}: stored page`);
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get<{ attempts: Record<string, unknown>; paged: string[] }>('gap_episode')
      )
    ).toMatchObject({ attempts: {}, paged: ['missing_sequence'] });
  });

  it('pages a sustained cap warning once per episode and resolves after it drains', async () => {
    const stream = uniqueStream('custody-pressure-once');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stub = getStreamDOStub(env, stream);
    const seeded = Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', { rows: seeded, bytes: seeded });
    });

    expect(await stub.acceptBatch(auditBatch(3, 4, stream), true)).toMatchObject({
      kind: 'pending',
    });
    expect(pageTexts(http.requests)).toHaveLength(1);

    // Two later wakes, still over the cap and still the same episode: logged, never paged again.
    // Two wakes inside the missing-page hour: the pressure warning must not repeat, while the
    // missing-sequence page is not due yet.
    for (const advance of [20 * 60_000, 20 * 60_000]) {
      vi.setSystemTime(Date.now() + advance);
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.setAlarm(Date.now() - 1_000);
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(pageTexts(http.requests)).toHaveLength(1);
    }
    const pressureLogs = errors.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { event?: string; suppressed?: string | null })
      .filter(entry => entry.event === 'audit_relay.pending_pressure');
    expect(pressureLogs).toEqual([
      expect.objectContaining({ suppressed: null }),
      expect.objectContaining({ suppressed: 'already_paged' }),
      expect.objectContaining({ suppressed: 'already_paged' }),
    ]);
    errors.mockRestore();

    // The store drains. The fixture seeds counters without rows (production writes them
    // atomically), so empty them before the first wake that can see no pressure; the episode then
    // pages its one resolution after the ten gap-free minutes.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', { rows: 0, bytes: 0 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS + 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(2);
  });

  it('suppresses the cap warning while the missing-sequence page is active', async () => {
    const stream = uniqueStream('custody-pressure-suppressed');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stub = getStreamDOStub(env, stream);

    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    expect(await stub.acceptBatch(auditBatch(9, 10, stream), true)).toMatchObject({
      kind: 'pending',
    });
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', {
        rows: Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100) + 1,
        bytes: 0,
      });
    });
    await ageEpisode(stub);

    // The alarm path: the missing page is delivered, and the pressure observation is logged but
    // suppressed by it in the same wake.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toEqual([
      expect.stringContaining('sequence 3 has been missing'),
    ]);
    // The admission path: another held row over the warning line pages nothing either.
    expect(await stub.acceptBatch(auditBatch(11, 12, stream), true)).toMatchObject({
      kind: 'pending',
    });
    expect(pageTexts(http.requests)).toHaveLength(1);
    const suppressions = errors.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { event?: string; suppressed?: string | null })
      .filter(entry => entry.event === 'audit_relay.pending_pressure')
      .map(entry => entry.suppressed);
    expect(suppressions.length).toBeGreaterThanOrEqual(1);
    expect(suppressions.every(value => value === 'missing_sequence')).toBe(true);
    errors.mockRestore();
  });

  it('suppresses the custody missing page while a moving head keeps the episode open', async () => {
    const stream = uniqueStream('custody-moving-head');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    // Rows held beyond a missing range: the head can advance into the gap while custody remains.
    expect(await stub.acceptBatch(auditBatch(9, 10, stream), true)).toMatchObject({
      kind: 'pending',
    });
    await ageEpisode(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toEqual([
      expect.stringContaining(
        `sequence 3 has been missing for 61 min while 1 later batches (from seq 9) wait in custody`
      ),
    ]);

    // The head advances part of the way in: the missing range is now 7..8 and the stream is still
    // inside the same episode, so nothing pages a second time.
    accepted(await stub.acceptBatch(auditBatch(3, 6, stream)));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);

    // The rest arrives, custody drains, and the settled episode resolves once.
    accepted(await stub.acceptBatch(auditBatch(7, 8, stream)));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await pendingRows(stub)).toEqual([]);
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS + 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(
      pages[1].startsWith(`bot: audit stream ${stream}: the gap/custody episode opened at `)
    ).toBe(true);
  });

  it('sends one opening page when a stalled gap follows a custody pressure warning', async () => {
    const stream = uniqueStream('custody-pressure-gap');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const seeded = Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', { rows: seeded, bytes: seeded });
    });

    // Custody pressure is the episode's first confirmed page, and it already asks the operator to
    // have the missing range re-sent.
    expect(await stub.acceptBatch(auditBatch(3, 4, stream), true)).toMatchObject({
      kind: 'pending',
    });
    let pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain(`audit stream ${stream}: pending custody holds`);
    expect(
      pages[0].endsWith(pageAction(NEXT_STEP_CUSTODY_PRESSURE, 'on-call-runbook-custody'))
    ).toBe(true);

    // The same episode then has a genuinely eligible stalled gap: enough turn-aways past an aged
    // watch. The batch still retries exactly as before, but the operator already has that action.
    const later = auditBatch(9, 10, stream);
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(later)).toMatchObject({
      kind: 'gap_stalled',
      expectedSeq: 1,
      attempts: GAP_PAGE_ATTEMPTS + 1,
      delaySeconds: 30,
    });
    pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain('pending custody holds');

    // The range arrives and custody drains: the one confirmed page still resolves once.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    accepted(await stub.acceptBatch(auditBatch(5, 8, stream)));
    accepted(await stub.acceptBatch(auditBatch(9, 10, stream)));
    // The fixture seeds counters without rows, so empty them before the first wake that can see
    // no pressure.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', { rows: 0, bytes: 0 });
      await state.storage.setAlarm(Date.now() - 1_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    vi.setSystemTime(Date.now() + GAP_EPISODE_SETTLE_MS + 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(
      pages[1].startsWith(`bot: audit stream ${stream}: the gap/custody episode opened at `)
    ).toBe(true);
    expect(pages[1].endsWith(pageAction(NEXT_STEP_RESOLVED, 'on-call-runbook-resolution'))).toBe(
      true
    );
  });

  it('pages no missing sequence when a custody pressure warning covers it', async () => {
    const stream = uniqueStream('custody-pressure-aged-wake');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const seeded = Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', { rows: seeded, bytes: seeded });
    });
    expect(await stub.acceptBatch(auditBatch(3, 4, stream), true)).toMatchObject({
      kind: 'pending',
    });
    expect(pageTexts(http.requests)).toHaveLength(1);

    // Past the hour a missing sequence would page on, the alarm neither sends the resend the
    // confirmed pressure page already asked for nor re-arms on the covered deadline.
    await ageEpisode(stub);
    const woke = Date.now();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const next = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    if (next === null) throw new Error('no wake armed');
    expect(next).toBeGreaterThan(woke);
  });

  it('lets the missing page post when Slack rejected the pressure warning', async () => {
    const stream = uniqueStream('custody-pressure-rejected');
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const seeded = Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', { rows: seeded, bytes: seeded });
    });

    // Slack refuses the cap warning, so the operator never received the resend action: the
    // missing-sequence page must still go out for the same episode.
    expect(await stub.acceptBatch(auditBatch(3, 4, stream), true)).toMatchObject({
      kind: 'pending',
    });
    expect(pageTexts(http.requests)).toEqual([expect.stringContaining('pending custody holds')]);

    slackDown = false;
    const later = auditBatch(9, 10, stream);
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    }
    await ageGapWatch(stub);
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'gap_stalled' });
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('sequence 1 has waited');
    expect(pages[1].endsWith(pageAction(NEXT_STEP_GAP, 'on-call-runbook-gap'))).toBe(true);
  });

  it('retries a page Slack did not accept, and never repeats a delivered one', async () => {
    const stream = uniqueStream('gap-page-retry');
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const later = auditBatch(3, 5, stream);
    for (let attempt = 1; attempt <= GAP_PAGE_ATTEMPTS; attempt += 1) {
      await stub.acceptBatch(later);
    }
    await ageGapWatch(stub);

    // The page is due but the webhook rejects it: the episode keeps it owing and arms a retry.
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'gap_stalled' });
    expect(pageTexts(http.requests)).toHaveLength(1);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('gap_episode')).toMatchObject({
        paged: [],
        attempts: { missing_sequence: { seq: 1 } },
      });
    });

    slackDown = false;
    vi.setSystemTime(Date.now() + PAGE_RETRY_MS + 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toBe(pages[0]);

    // Delivered once: the same issue is not sent again in this episode.
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('gap_episode')).toMatchObject({
        paged: ['missing_sequence'],
      });
    });
    expect(await stub.acceptBatch(later)).toMatchObject({ kind: 'retry', reason: 'gap' });
    expect(pageTexts(http.requests)).toHaveLength(2);
  });

  it('recovers the gap page a crash left between the paged watch and Slack', async () => {
    const stream = uniqueStream('gap-page-checkpoint');
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const since = Date.now() - GAP_PAGE_AFTER_MS;
    await runInDurableObject(stub, async (_instance, state) => {
      // The checkpoint the old write order left: the gap watch already says paged, the episode
      // holds neither the delivered page nor an attempt, and no wake is armed.
      await state.storage.put('gap', {
        expectedSeq: 1,
        since,
        attempts: GAP_PAGE_ATTEMPTS,
        paged: true,
      });
      await state.storage.put('gap_episode', {
        stream,
        openedAt: since,
        lastEvidenceAt: since,
        clearSince: null,
        paged: [],
        attempts: {},
        blockedToSeq: 0,
        closing: null,
      });
    });

    // The range is still waiting. The paged bit cannot cancel a page the episode never sent: the
    // rejected post keeps its bound sequence and arms the retry it owes.
    expect(await stub.acceptBatch(auditBatch(3, 5, stream))).toMatchObject({
      kind: 'retry',
      reason: 'gap',
    });
    expect(pageTexts(http.requests)).toHaveLength(1);
    const owed = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{
        paged: string[];
        attempts: Record<string, { at: number; seq?: number }>;
      }>('gap_episode')
    );
    const attempt = owed?.attempts['missing_sequence'];
    if (attempt === undefined) throw new Error('recovered page not recorded');
    expect(owed?.paged).toEqual([]);
    expect(attempt.seq).toBe(1);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
    ).toBe(attempt.at + PAGE_RETRY_MS);

    slackDown = false;
    vi.setSystemTime(attempt.at + PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toBe(pages[0]);
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get<{ paged: string[] }>('gap_episode')
      )
    ).toMatchObject({ paged: ['missing_sequence'] });
  });

  it('keeps the missing page cooldown when a moved head makes its text stale', async () => {
    const stream = uniqueStream('custody-page-retarget');
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    // A held batch past seq 1, over the cap warning line, so a warning would page if the missing
    // page stopped owing.
    expect(await stub.acceptBatch(auditBatch(3, 5, stream), true)).toMatchObject({
      kind: 'pending',
    });
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', {
        rows: Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100) + 1,
        bytes: 0,
      });
    });
    await ageEpisode(stub);

    // The missing page for seq 1 is due; Slack rejects it and it keeps its retry deadline.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toEqual([
      expect.stringContaining('sequence 1 has been missing'),
    ]);
    const failedAt = await runInDurableObject(stub, async (_instance, state) => {
      const episode = await state.storage.get<{ attempts: Record<string, { at: number }> }>(
        'gap_episode'
      );
      return episode?.attempts['missing_sequence']?.at ?? null;
    });
    if (failedAt === null) throw new Error('failed page not recorded');

    // The head moves one sequence on. The stored text names seq 1, which the archive now has, but
    // the issue is unchanged: the early wake pages nothing, keeps the cooldown and the deadline,
    // and replaces the text with the sequence the stream waits for now.
    accepted(await stub.acceptBatch(auditBatch(1, 1, stream)));
    vi.setSystemTime(failedAt + 1_000);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() - 1_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const retargeted = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{
        attempts: Record<string, { at: number; seq?: number; page: { message: string } }>;
      }>('gap_episode')
    );
    expect(retargeted?.attempts['missing_sequence']).toMatchObject({ at: failedAt, seq: 2 });
    expect(retargeted?.attempts['missing_sequence']?.page.message).toContain(
      'sequence 2 has been missing'
    );
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
    ).toBe(failedAt + PAGE_RETRY_MS);

    // The original deadline sends the text for the sequence the stream waits for now, never the
    // stale one. A rejected post of that text is retried byte-identically.
    vi.setSystemTime(failedAt + PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    let pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('sequence 2 has been missing');
    expect(pages[1]).not.toContain('sequence 1');
    expect(pages[1].endsWith(pageAction(NEXT_STEP_GAP, 'on-call-runbook-gap'))).toBe(true);

    vi.setSystemTime(failedAt + 2 * PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    pages = pageTexts(http.requests);
    expect(pages).toHaveLength(3);
    expect(pages[2]).toBe(pages[1]);

    slackDown = false;
    vi.setSystemTime(failedAt + 3 * PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    pages = pageTexts(http.requests);
    expect(pages).toHaveLength(4);
    expect(pages[3]).toBe(pages[2]);
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get<{ paged: string[] }>('gap_episode')
      )
    ).toMatchObject({ paged: ['missing_sequence'] });
    // The cap warning never replaced or followed the missing page while it was owed.
    expect(pages.every(text => text.includes('has been missing'))).toBe(true);
  });

  it('keeps the gap page cooldown through a partial advance with no held row', async () => {
    const stream = uniqueStream('gap-page-blocked');
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    // Enough turned-away batches past an aged watch make the seq-1 page due; Slack rejects it.
    expect(await stub.acceptBatch(auditBatch(3, 5, stream))).toMatchObject({ kind: 'retry' });
    await ageGapWatch(stub);
    for (let attempt = 2; attempt < GAP_PAGE_ATTEMPTS; attempt += 1) {
      expect(await stub.acceptBatch(auditBatch(3, 5, stream))).toMatchObject({ kind: 'retry' });
    }
    expect(await stub.acceptBatch(auditBatch(3, 5, stream))).toMatchObject({
      kind: 'gap_stalled',
    });
    expect(pageTexts(http.requests)).toEqual([expect.stringContaining('sequence 1 has waited')]);
    const failedAt = await runInDurableObject(stub, async (_instance, state) => {
      const episode = await state.storage.get<{ attempts: Record<string, { at: number }> }>(
        'gap_episode'
      );
      return episode?.attempts['missing_sequence']?.at ?? null;
    });
    if (failedAt === null) throw new Error('failed page not recorded');

    // Seq 1-2 arrive and no new batch arrives for the turned-away range: the head is at 2, the old
    // watch still names seq 1, and only the episode's turned-away range proves a gap remains. The
    // early wake pages nothing, keeps the deadline, and replaces the text with a page that names
    // the missing sequence and the range without inventing a count.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    vi.setSystemTime(failedAt + 1_000);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() - 1_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const retargeted = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{
        attempts: Record<string, { at: number; seq?: number; page: { message: string } }>;
      }>('gap_episode')
    );
    expect(retargeted?.attempts['missing_sequence']).toMatchObject({ at: failedAt, seq: 3 });
    expect(retargeted?.attempts['missing_sequence']?.page.message).toBe(
      `audit stream ${stream}: sequence 3 is missing and the stream already turned away batches up to seq 5`
    );
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
    ).toBe(failedAt + PAGE_RETRY_MS);

    // The original deadline sends exactly one page, the retargeted text, never a stale resend.
    slackDown = false;
    vi.setSystemTime(failedAt + PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('sequence 3 is missing');
    expect(pages[1]).not.toContain('sequence 1');
  });

  it('adopts a live legacy gap page when the first post-upgrade archive covers it', async () => {
    const stream = uniqueStream('gap-legacy-adopt');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const since = Date.now() - GAP_PAGE_AFTER_MS;
    await runInDurableObject(stub, async (_instance, state) => {
      // The previous build paged seq 1 and kept no episode: only the watch remembers that page.
      await state.storage.put('gap', {
        expectedSeq: 1,
        since,
        attempts: GAP_PAGE_ATTEMPTS,
        paged: true,
      });
    });

    // The missing range arrives, so no gap retry ever runs: the archive advance itself has to keep
    // the delivered page and the resolution it owes. The adopted range stays unknown, so nothing
    // claims a turned-away range is archived.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    const adopted = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{
        paged: string[];
        openedAt: number;
        blockedToSeq: number;
        clearSince: number | null;
      }>('gap_episode')
    );
    expect(adopted).toMatchObject({
      paged: ['missing_sequence'],
      openedAt: since,
      blockedToSeq: 0,
      clearSince: null,
    });

    // Only known evidence settles it: the first gap-free wake starts the window and pages nothing.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toEqual([]);
    const cleared = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ clearSince: number | null }>('gap_episode')
    );
    if (cleared?.clearSince == null) throw new Error('clear window not started');

    vi.setSystemTime(cleared.clearSince + GAP_EPISODE_SETTLE_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain('the head is at seq 2');
    // The copy names only what the relay observed: a native watch carried no turned-away range.
    expect(pages[0]).toContain('no row is held and no known gap remains');
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toBeUndefined();

    // The native migration is consumed by the first committed head advance: the watch is not read
    // again on this instance, so seeding it anew cannot create a second delivered history.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('gap', {
        expectedSeq: 3,
        since: Date.now() - GAP_PAGE_AFTER_MS,
        attempts: GAP_PAGE_ATTEMPTS,
        paged: true,
      });
    });
    accepted(await stub.acceptBatch(auditBatch(3, 4, stream)));
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toBeUndefined();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
  });

  it('carries a legacy gap page into the episode a custody hold records', async () => {
    const stream = uniqueStream('gap-legacy-hold');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    const since = Date.now() - GAP_PAGE_AFTER_MS;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('gap', {
        expectedSeq: 1,
        since,
        attempts: GAP_PAGE_ATTEMPTS,
        paged: true,
      });
    });

    // The first episode of this build is recorded by a hold, not a gap retry, and still carries
    // the page the previous build delivered: the gap neither pages twice nor closes silently.
    expect(await stub.acceptBatch(auditBatch(3, 5, stream), true)).toMatchObject({
      kind: 'pending',
    });
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get<{ paged: string[]; openedAt: number }>('gap_episode')
      )
    ).toMatchObject({ paged: ['missing_sequence'], openedAt: since });
    expect(pageTexts(http.requests)).toEqual([]);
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
    // A recovery needs no action, so it is logged and never paged: one page for the failure.
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(
      pages[0].startsWith(
        `bot: audit stream ${stream}: the Axiom hot copy is failing (axiom_unavailable) since `
      )
    ).toBe(true);
    expect(pages[0].endsWith(pageAction(NEXT_STEP_HOT_COPY, 'on-call-runbook-hot-copy'))).toBe(
      true
    );

    // A second real failure inside the hour is retried and logged, but pages nothing.
    failing = true;
    expect(await stub.acceptBatch(auditBatch(6, 7, stream))).toMatchObject({ hotCopy: 'owed' });
    expect(await runAtHotDeadline(stub)).toBe(true);
    expect(await runAtHotDeadline(stub)).toBe(true);
    failing = false;
    expect(await runAtHotDeadline(stub)).toBe(true);
    expect(await hotRows(stub)).toEqual([]);
    expect(pageTexts(http.requests)).toHaveLength(1);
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
      page(
        `audit stream ${stream}: parked seq 1..2 (axiom_rejected); Axiom refused this payload while later rows were delivered, so the archive keeps it and the hot copy will not have it`,
        NEXT_STEP_HOT_COPY_PARKED,
        'on-call-runbook-hot-copy'
      ),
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
      // The recovery is logged, not paged: the failure keeps its one page.
      expect(pageTexts(http.requests)).toHaveLength(1);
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
    expect(
      pageTexts(http.requests)[0].endsWith(
        pageAction(NEXT_STEP_CUSTODY_RETRY, 'on-call-runbook-custody')
      )
    ).toBe(true);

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
      page(
        `audit stream ${stream}: pending seq 2..2 cannot be archived (content); its bytes are kept and the stream stops draining pending custody`,
        NEXT_STEP_CUSTODY_STOP,
        'on-call-runbook-custody'
      ),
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
    // The wake is durable before the ack. With no due write or retry, it waits for the missing
    // sequence deadline instead of waking every five minutes before that deadline.
    const alarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).toBe(Date.now() + PENDING_MISSING_PAGE_AFTER_MS);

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
      page(
        `audit stream ${stream}: pending seq 5..5 cannot be archived (content); its bytes are kept and the stream stops draining pending custody`,
        NEXT_STEP_CUSTODY_STOP,
        'on-call-runbook-custody'
      ),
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
      page(
        `audit stream ${stream}: pending seq 3..4 cannot be archived (archive_conflict); its bytes are kept and the stream stops draining pending custody`,
        NEXT_STEP_CUSTODY_STOP,
        'on-call-runbook-custody'
      ),
    ]);
    // The stream stays stopped, and the watchdog re-check does not page the same row again.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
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
      page(
        `audit stream ${stream}: pending seq 3..4 cannot be archived (undecodable); its bytes are kept and the stream stops draining pending custody`,
        NEXT_STEP_CUSTODY_STOP,
        'on-call-runbook-custody'
      ),
    ]);
  });

  it('keeps a rejected missing page on its own deadline and lets no cap warning replace it', async () => {
    const stream = uniqueStream('custody-missing-retry');
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stub = getStreamDOStub(env, stream);
    expect(await hold(stub, auditBatch(9, 10, stream))).toMatchObject({ kind: 'pending' });
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pending_counters', {
        rows: Math.ceil((PENDING_MAX_ROWS * PENDING_WARN_PERCENT) / 100) + 1,
        bytes: 0,
      });
    });
    await ageEpisode(stub);

    // The missing page is rejected, and the cap warning over the line is suppressed by it. The
    // only wake is the page's own retry deadline, not the expired hour threshold.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const attemptAt = Date.now();
    const episode = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ attempts: Record<string, { at: number; seq?: number }> }>('gap_episode')
    );
    expect(episode?.attempts['missing_sequence']).toMatchObject({ at: attemptAt, seq: 1 });
    expect(episode?.attempts['custody_pressure']).toBeUndefined();
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
    ).toBe(attemptAt + PAGE_RETRY_MS);

    // An early wake sends nothing, and a second admission over the line leaves the missing
    // page's own attempt untouched.
    vi.setSystemTime(attemptAt + 1_000);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() - 1_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    expect(await hold(stub, auditBatch(11, 12, stream))).toMatchObject({ kind: 'pending' });
    expect(pageTexts(http.requests)).toHaveLength(1);
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get<{ attempts: Record<string, { at: number }> }>('gap_episode')
      )
    ).toMatchObject({ attempts: { missing_sequence: { at: attemptAt } } });

    // The retry sends the identical text at the deadline and records the delivery.
    slackDown = false;
    vi.setSystemTime(attemptAt + PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toBe(pages[0]);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get('gap_episode'))
    ).toMatchObject({ attempts: {}, paged: ['missing_sequence'] });
    errors.mockRestore();
  });

  it('keeps the missing page cooldown when the drain archives the sequence it named', async () => {
    const stream = uniqueStream('custody-page-drain');
    let slackDown = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return slackDown ? new Response('unavailable', { status: 503 }) : axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    // Rows 3 and 5 wait for seq 1, whose page Slack rejects at the aged episode's threshold.
    expect(await hold(stub, auditBatch(3, 3, stream))).toMatchObject({ kind: 'pending' });
    expect(await hold(stub, auditBatch(5, 5, stream))).toMatchObject({ kind: 'pending' });
    await ageEpisode(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toEqual([
      expect.stringContaining('sequence 1 has been missing'),
    ]);
    const failedAt = await runInDurableObject(stub, async (_instance, state) => {
      const episode = await state.storage.get<{ attempts: Record<string, { at: number }> }>(
        'gap_episode'
      );
      return episode?.attempts['missing_sequence']?.at ?? null;
    });
    if (failedAt === null) throw new Error('failed page not recorded');

    // Seq 1-2 arrive, so the alarm's drain archives held seq 3 and the stream waits for seq 4,
    // which row 5 still keeps missing. The stored text names seq 1, which the archive now has,
    // but the issue is unchanged: the early wake pages nothing, keeps the deadline, and replaces
    // the text with the sequence the post-drain head waits for.
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    vi.setSystemTime(failedAt + 1_000);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() - 1_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const retargeted = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{
        attempts: Record<string, { at: number; seq?: number; page: { message: string } }>;
      }>('gap_episode')
    );
    expect(retargeted?.attempts['missing_sequence']).toMatchObject({ at: failedAt, seq: 4 });
    expect(retargeted?.attempts['missing_sequence']?.page.message).toContain(
      'sequence 4 has been missing'
    );
    expect(retargeted?.attempts['missing_sequence']?.page.message).toContain(
      'from seq 5) wait in custody'
    );
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
    ).toBe(failedAt + PAGE_RETRY_MS);

    // The original deadline sends exactly one page, for seq 4, never the stale seq-1 text.
    slackDown = false;
    vi.setSystemTime(failedAt + PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('sequence 4 has been missing');
    expect(pages[1]).not.toContain('sequence 1');
  });

  it('keeps the missing page cooldown while a held row makes its text ineligible', async () => {
    const stream = uniqueStream('custody-page-eligible');
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK) return axiomOk();
      return new Response('unavailable', { status: 503 });
    });
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);

    expect(await hold(stub, auditBatch(3, 3, stream))).toMatchObject({ kind: 'pending' });
    expect(await hold(stub, auditBatch(5, 5, stream))).toMatchObject({ kind: 'pending' });
    await ageEpisode(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toEqual([
      expect.stringContaining('sequence 1 has been missing'),
    ]);
    const failedAt = await runInDurableObject(stub, async (_instance, state) => {
      const episode = await state.storage.get<{ attempts: Record<string, { at: number }> }>(
        'gap_episode'
      );
      return episode?.attempts['missing_sequence']?.at ?? null;
    });
    if (failedAt === null) throw new Error('failed page not recorded');

    // The first custody write of seq 3 fails, so the row that fills the expected sequence stays
    // held: no range is missing and the stale page must not be resent, but the issue keeps the
    // cooldown it already served instead of falling back to the episode's age threshold.
    const write = archive.writeArchivedBatch;
    let failed = false;
    vi.spyOn(archive, 'writeArchivedBatch').mockImplementation(async (bucket, object, strict) => {
      if (strict && !failed) {
        failed = true;
        throw new Error('R2 unavailable');
      }
      return write(bucket, object, strict);
    });
    accepted(await stub.acceptBatch(auditBatch(1, 2, stream)));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const blocked = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{ attempts: Record<string, unknown>; missingNotBefore: number | null }>(
        'gap_episode'
      )
    );
    expect(blocked?.attempts).toEqual({});
    expect(blocked?.missingNotBefore).toBe(failedAt + PAGE_RETRY_MS);
    expect(await pendingRows(stub)).toMatchObject([
      { fromSeq: 3, toSeq: 3 },
      { fromSeq: 5, toSeq: 5 },
    ]);
    const retry = await pendingRetry(stub);
    if (retry === null) throw new Error('held row has no retry');
    expect(retry.notBefore - failedAt).toBeLessThanOrEqual(30_000);
    // The held row's own retry is the next wake, never the suppressed page's earlier deadline.
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
    ).toBe(retry.notBefore);

    // The retry archives seq 3 and exposes seq 4, held back by row 5. The page is rebuilt for
    // seq 4 at the deadline the issue already served, and nothing posts before that deadline.
    vi.setSystemTime(retry.notBefore);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const restored = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get<{
        attempts: Record<string, { at: number; seq?: number }>;
        missingNotBefore: number | null;
      }>('gap_episode')
    );
    expect(restored?.attempts['missing_sequence']).toMatchObject({ at: failedAt, seq: 4 });
    expect(restored?.missingNotBefore).toBe(failedAt + PAGE_RETRY_MS);
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
    ).toBe(failedAt + PAGE_RETRY_MS);
    expect(await pendingRows(stub)).toMatchObject([{ fromSeq: 5, toSeq: 5 }]);

    // The original five minutes post exactly one page, for the sequence the stream waits for now.
    vi.setSystemTime(failedAt + PAGE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('sequence 4 has been missing');
    expect(pages[1]).not.toContain('sequence 1');
  });

  it('pages a sequence missing for an hour with no new traffic and keeps the bytes', async () => {
    const stream = uniqueStream('custody-missing');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = getStreamDOStub(env, stream);
    expect(await hold(stub, auditBatch(3, 4, stream))).toMatchObject({ kind: 'pending' });

    await ageEpisode(stub);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await pendingRows(stub)).toHaveLength(1);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([
      page(
        `audit stream ${stream}: sequence 1 has been missing for 61 min while 1 later batches (from seq 3) wait in custody; the stream cannot archive them until it arrives`,
        NEXT_STEP_GAP,
        'on-call-runbook-gap'
      ),
    ]);
    // The same episode never pages the missing sequence twice; the wake stays armed.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const alarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).not.toBeNull();
  });

  it('warns once at the cap warning line and not again inside the same episode', async () => {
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
