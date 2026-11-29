import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkpointKey, createHourlyCheckpoint, readCheckpointFile } from '../src/checkpoint';
import { getStreamDOStub } from '../src/dos/StreamDO';
import {
  CHECKPOINT_MAX_AGE_MS,
  FULL_PASS_DEADLINE_MS,
  MAX_SLICE_ERRORS,
  getVerifierDOStub,
  type VerifierDO,
} from '../src/dos/VerifierDO';
import { archiveObjectKey, gzipJson } from '../src/relay/archive';
import {
  NEXT_STEP_VERIFY,
  NEXT_STEP_VERIFY_OVERDUE,
  NEXT_STEP_VERIFY_RESOLVED,
  PAGE_RETRY_MS,
} from '../src/page';
import {
  auditBatch,
  axiomOk,
  env,
  freezeClock,
  page,
  pageTexts,
  readArchived,
  recordingFetch,
  SLACK_WEBHOOK,
  uniqueStream,
  verifierStatus,
  type VerifierState,
} from './helpers';

const HALF_HOUR = 30 * 60 * 1000;

const hour = (h: number) => Date.UTC(2026, 10, 25, h, 0, 0);
const hourKey = (h: number) => checkpointKey(new Date(hour(h)).toISOString());

async function archive(stream: string, fromSeq: number, toSeq: number): Promise<void> {
  const outcome = await getStreamDOStub(env, stream).acceptBatch(
    auditBatch(fromSeq, toSeq, stream)
  );
  if (outcome.kind !== 'accepted') throw new Error(`expected accepted, got ${outcome.kind}`);
}

/** Rewrites one archived event's optional field and returns a function that restores it. */
async function tamper(stream: string, toSeq: number): Promise<() => Promise<void>> {
  const key = archiveObjectKey(stream, toSeq);
  const original = await env.AUDIT_ARCHIVE.get(key);
  if (!original) throw new Error(`archive object ${key} missing`);
  const bytes = new Uint8Array(await original.arrayBuffer());
  const stored = await readArchived(stream, toSeq);
  const [first, ...rest] = stored.batch.events;
  await env.AUDIT_ARCHIVE.put(
    key,
    await gzipJson({
      ...stored,
      batch: {
        ...stored.batch,
        events: [{ ...first, data: { ...first.data, outcomeDetail: 'tampered' } }, ...rest],
      },
    })
  );
  return async () => {
    await env.AUDIT_ARCHIVE.put(key, bytes);
  };
}

const verifier = () => getVerifierDOStub(env);

/** Waits until the alarm-driven slices finish every running pass. */
async function settled(): Promise<VerifierState> {
  return vi.waitFor(
    async () => {
      const status = await verifierStatus(verifier());
      if (status.running.length > 0) throw new Error(`still running: ${status.running}`);
      return status;
    },
    { timeout: 10_000, interval: 20 }
  );
}

describe('VerifierDO', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // One scenario: the verifier, the registry and the checkpoints are singletons shared by every
  // test in this file, so each step depends on the anchor and archive the previous step left.
  it('anchors daily passes on the last verified checkpoint and pages every failure', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const alpha = uniqueStream('verify-alpha');
    const beta = uniqueStream('verify-beta');

    // First daily pass: no anchor yet, so every stream is walked from genesis to the newest
    // checkpoint. Two objects per slice force the cursor across slices and across streams.
    await archive(alpha, 1, 2);
    await archive(alpha, 3, 4);
    await archive(alpha, 5, 5);
    await archive(beta, 1, 3);
    await createHourlyCheckpoint(env, hour(1));
    expect(await verifier().startPass('daily', hour(1) + HALF_HOUR)).toEqual({
      kind: 'started',
      pass: 'daily',
      anchorKey: null,
      targetKey: hourKey(1),
    });
    let status = await settled();
    expect(status.lastVerifiedCheckpoint).toBe(hourKey(1));
    expect(status.daily).toMatchObject({ outcome: 'completed', objects: 4, anchorKey: null });

    // An object below the anchor is the full pass's job: the daily pass starts after the anchor
    // and reads only the objects archived since.
    await archive(alpha, 6, 7);
    await archive(beta, 4, 4);
    await createHourlyCheckpoint(env, hour(2));
    const restoreAlpha2 = await tamper(alpha, 2);
    expect(await verifier().startPass('daily', hour(2) + HALF_HOUR)).toMatchObject({
      kind: 'started',
      anchorKey: hourKey(1),
      targetKey: hourKey(2),
    });
    status = await settled();
    expect(status.daily).toMatchObject({ outcome: 'completed', objects: 2 });
    expect(status.lastVerifiedCheckpoint).toBe(hourKey(2));

    expect(await verifier().startPass('full')).toMatchObject({ kind: 'started', anchorKey: null });
    status = await settled();
    expect(status.full).toMatchObject({ outcome: 'failed', reason: 'chain' });
    expect(pageTexts(http.requests).at(-1)).toMatch(
      /^bot: audit-relay full chain verification failed \(chain\): stream .*verify-alpha/
    );
    await restoreAlpha2();
    await verifier().startPass('full');
    status = await settled();
    expect(status.full).toMatchObject({ outcome: 'completed', objects: 6 });

    // An object above the anchor fails the daily pass, and the anchor stays where it was.
    await archive(alpha, 8, 9);
    const restoreAlpha9 = await tamper(alpha, 9);
    await verifier().startPass('daily', hour(2) + HALF_HOUR);
    status = await settled();
    expect(status.daily).toMatchObject({ outcome: 'failed', reason: 'chain' });
    expect(status.lastVerifiedCheckpoint).toBe(hourKey(2));
    await restoreAlpha9();

    // A forged newest checkpoint fails before any object is read.
    await createHourlyCheckpoint(env, hour(3));
    const signed = await readCheckpointFile(env.AUDIT_ARCHIVE, hourKey(3));
    if (!signed) throw new Error('checkpoint missing');
    await env.AUDIT_ARCHIVE.put(
      hourKey(3),
      JSON.stringify({ ...signed, streams: [{ stream: alpha, seq: 9, hash: 'a'.repeat(64) }] })
    );
    expect(await verifier().startPass('daily', hour(3) + HALF_HOUR)).toMatchObject({
      kind: 'failed',
      reason: 'checkpoint_signature',
    });
    expect((await verifierStatus(verifier())).lastVerifiedCheckpoint).toBe(hourKey(2));
    expect(pageTexts(http.requests).at(-1)).toMatch(
      /^bot: audit-relay daily chain verification failed \(checkpoint_signature\)/
    );

    // The daily cron pages while no full pass has completed inside the deadline.
    const pagesBefore = pageTexts(http.requests).length;
    // The last full pass completed moments ago (real clock), so measure from now.
    await verifier().startPass('daily', Date.now() + FULL_PASS_DEADLINE_MS + 86_400_000);
    const [overdue] = pageTexts(http.requests).slice(pagesBefore);
    expect(overdue).toBe(
      page(
        'audit-relay full chain verification has not completed for 36 days',
        NEXT_STEP_VERIFY_OVERDUE,
        'on-call-runbook-verification'
      )
    );
    // The same overdue episode does not page again on the next daily cron.
    await verifier().startPass('daily', Date.now() + FULL_PASS_DEADLINE_MS + 2 * 86_400_000);
    expect(pageTexts(http.requests)).toHaveLength(pagesBefore + 1);
  });
});

describe('VerifierDO slices', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fails and pages a pass whose slices keep ending without finishing', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stub = verifier();
    // What five slices killed by the runtime (CPU limit, eviction) leave: each counted itself
    // before it walked and never saved progress.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('pass:full', {
        kind: 'full',
        startedAt: Date.now(),
        anchorKey: null,
        targetKey: null,
        from: {},
        checkpoint: {},
        cursor: null,
        objects: 0,
        errors: MAX_SLICE_ERRORS,
      });
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const status = await verifierStatus(stub);
    expect(status.running).toEqual([]);
    expect(status.full).toMatchObject({
      outcome: 'failed',
      reason: 'archive_read',
      detail: `${MAX_SLICE_ERRORS} slices in a row ended without finishing`,
    });
    expect(pageTexts(http.requests)).toEqual([
      page(
        `audit-relay full chain verification failed (archive_read): ${MAX_SLICE_ERRORS} slices in a row ended without finishing`,
        NEXT_STEP_VERIFY,
        'on-call-runbook-verification'
      ),
    ]);
  });

  it('fails and pages a daily pass whose newest checkpoint is too old', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    await createHourlyCheckpoint(env, hour(5));
    const now = hour(5) + CHECKPOINT_MAX_AGE_MS + 60 * 60 * 1000;

    expect(await verifier().startPass('daily', now)).toEqual({
      kind: 'failed',
      pass: 'daily',
      reason: 'checkpoint_stale',
      detail: `newest checkpoint ${hourKey(5)} is 3 h old`,
    });
    expect(pageTexts(http.requests)).toContain(
      page(
        `audit-relay daily chain verification failed (checkpoint_stale): newest checkpoint ${hourKey(5)} is 3 h old`,
        NEXT_STEP_VERIFY,
        'on-call-runbook-verification'
      )
    );
  });
});

describe('VerifierDO page ownership', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function finishPass(stub: DurableObjectStub<VerifierDO>): Promise<VerifierState> {
    for (let slices = 0; slices < 20; slices += 1) {
      const status = await verifierStatus(stub);
      if (status.running.length === 0) return status;
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    }
    throw new Error('verification did not finish within twenty slices');
  }

  it('reserves one same-reason page before Slack and discards its reply after recovery', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('same-failure-page');
    const held = Promise.withResolvers<Response>();
    let firstPost = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK || !firstPost) return axiomOk();
      firstPost = false;
      return held.promise;
    });
    vi.stubGlobal('fetch', http.impl);
    await createHourlyCheckpoint(env, hour(6));

    const first = stub.startPass('daily', hour(9));
    try {
      await vi.waitFor(() => expect(pageTexts(http.requests)).toHaveLength(1));
      await runInDurableObject(stub, async (_, state) => {
        expect(await state.storage.get('failure_episode:daily')).toMatchObject({
          reason: 'checkpoint_stale',
          delivery: { kind: 'posting', token: expect.any(String) },
        });
      });
      const overlap = env.AUDIT_VERIFIER.getByName('same-failure-page');
      await expect(overlap.startPass('daily', hour(9))).resolves.toMatchObject({
        kind: 'failed',
        reason: 'checkpoint_stale',
      });
      expect(pageTexts(http.requests)).toHaveLength(1);

      await createHourlyCheckpoint(env, hour(9));
      await expect(overlap.startPass('daily', hour(9) + HALF_HOUR)).resolves.toMatchObject({
        kind: 'started',
      });
      expect((await finishPass(overlap)).daily).toMatchObject({ outcome: 'completed' });
    } finally {
      held.resolve(axiomOk());
      await first;
    }
    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.get('failure_episode:daily')).toBeUndefined();
    });
    expect(pageTexts(http.requests)).toHaveLength(1);

    await expect(stub.startPass('daily', hour(12))).resolves.toMatchObject({ kind: 'failed' });
    expect(pageTexts(http.requests)).toHaveLength(2);
  });

  it('does not restore an overdue episode after a full pass clears its in-flight page', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('overdue-page-recovery');
    const held = Promise.withResolvers<Response>();
    let firstOverdue = true;
    const http = recordingFetch(request => {
      if (request.url !== SLACK_WEBHOOK || !request.body?.includes('has not completed')) {
        return axiomOk();
      }
      if (!firstOverdue) return axiomOk();
      firstOverdue = false;
      return held.promise;
    });
    vi.stubGlobal('fetch', http.impl);
    await createHourlyCheckpoint(env, hour(10));
    const day = 24 * 60 * 60 * 1000;
    const firstDue = hour(13);
    const overduePages = () =>
      pageTexts(http.requests).filter(text => text.includes('has not completed'));
    await runInDurableObject(stub, async (_, state) => {
      await state.storage.put('full_completed_at', firstDue - FULL_PASS_DEADLINE_MS - day);
    });

    const daily = stub.startPass('daily', firstDue);
    try {
      await vi.waitFor(() => expect(overduePages()).toHaveLength(1));
      await runInDurableObject(stub, async (_, state) => {
        expect(await state.storage.get('full_pass_overdue')).toMatchObject({
          delivery: { kind: 'posting', token: expect.any(String) },
        });
      });
      const overlap = env.AUDIT_VERIFIER.getByName('overdue-page-recovery');
      await expect(overlap.startPass('daily', firstDue)).resolves.toMatchObject({ kind: 'failed' });
      expect(overduePages()).toHaveLength(1);
      await expect(overlap.startPass('full')).resolves.toMatchObject({ kind: 'started' });
      expect((await finishPass(overlap)).full).toMatchObject({ outcome: 'completed' });
    } finally {
      held.resolve(axiomOk());
      await daily;
    }

    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.get('full_pass_overdue')).toBeUndefined();
    });
    const completed = (await verifierStatus(stub)).full;
    if (completed?.outcome !== 'completed') throw new Error('full pass did not complete');
    await stub.startPass('daily', completed.at + FULL_PASS_DEADLINE_MS);
    expect(overduePages()).toHaveLength(1);
    await stub.startPass('daily', completed.at + FULL_PASS_DEADLINE_MS + day);
    expect(overduePages()).toHaveLength(2);
  });

  it('persists resolution before Slack, retries a 503 with the same text and deletes on delivery', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('resolution-retry');
    const held = Promise.withResolvers<Response>();
    let firstResolution = true;
    const http = recordingFetch(request => {
      if (!firstResolution || !request.body?.includes('passed again after failing')) {
        return axiomOk();
      }
      firstResolution = false;
      return held.promise;
    });
    vi.stubGlobal('fetch', http.impl);
    const since = Date.now();
    const resolution = page(
      `audit-relay daily chain verification passed again after failing since ${new Date(since).toISOString()} (checkpoint_stale)`,
      NEXT_STEP_VERIFY_RESOLVED,
      'on-call-runbook-resolution'
    );
    const resolutions = () =>
      pageTexts(http.requests).filter(text => text.includes('passed again after failing'));
    type Debt = { delivery: { kind: 'pending' | 'posting'; at: number; token?: string } };
    const debts = () =>
      runInDurableObject(stub, async (_, state) =>
        Array.from(
          (await state.storage.list<Debt>({ prefix: 'verification_resolution:' })).values()
        )
      );

    await createHourlyCheckpoint(env, hour(15));
    await expect(stub.startPass('daily', hour(18))).resolves.toMatchObject({ kind: 'failed' });
    expect(pageTexts(http.requests)).toHaveLength(1);
    await createHourlyCheckpoint(env, hour(18));
    const now = hour(18) + HALF_HOUR;
    await expect(stub.startPass('daily', now)).resolves.toMatchObject({ kind: 'started' });

    const completion = finishPass(stub);
    let claimedAt: number;
    try {
      await vi.waitFor(() => expect(resolutions()).toEqual([resolution]));
      const [claim] = await debts();
      if (claim?.delivery.kind !== 'posting') throw new Error('resolution claim not found');
      expect(claim.delivery.token).toEqual(expect.any(String));
      claimedAt = claim.delivery.at;
    } finally {
      held.resolve(new Response('unavailable', { status: 503 }));
      await completion;
    }
    expect(await debts()).toEqual([
      expect.objectContaining({ delivery: { kind: 'pending', at: claimedAt } }),
    ]);

    vi.setSystemTime(claimedAt + PAGE_RETRY_MS - 1);
    await stub.startPass('daily', now);
    await finishPass(stub);
    expect(resolutions()).toEqual([resolution]);

    vi.setSystemTime(claimedAt + PAGE_RETRY_MS);
    await stub.startPass('daily', now);
    await finishPass(stub);
    expect(resolutions()).toEqual([resolution, resolution]);
    expect(await debts()).toEqual([]);

    vi.setSystemTime(claimedAt + 2 * PAGE_RETRY_MS);
    await stub.startPass('daily', now);
    await finishPass(stub);
    expect(resolutions()).toEqual([resolution, resolution]);
  });
});
