import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import { checkpointKey, createHourlyCheckpoint, readCheckpointFile } from '../src/checkpoint';
import { getStreamDOStub } from '../src/dos/StreamDO';
import {
  CHECKPOINT_MAX_AGE_MS,
  FULL_PASS_DEADLINE_MS,
  MAX_SLICE_ERRORS,
  getVerifierDOStub,
  type VerifierDO,
} from '../src/dos/VerifierDO';
import { archiveObjectKey, CHECKPOINT_PREFIX, gzipJson } from '../src/relay/archive';
import type { Env } from '../src/env';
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
  listObjectKeys,
  page,
  pageTexts,
  readArchived,
  recordingFetch,
  SLACK_WEBHOOK,
  uniqueStream,
  verifierStatus,
  type CapturedRequest,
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

/**
 * One Slack reply the test releases later. The reply is built inside the Durable Object's request
 * context, after the gate: a Response built in the test context cannot be consumed by the DO, so
 * its body cancel aborts the page as undelivered instead of measuring the reply.
 */
function heldSlackReply(
  hold: (request: CapturedRequest) => boolean,
  answer: () => Response
): {
  respond: (request: CapturedRequest) => Response | Promise<Response>;
  release: () => void;
} {
  const released = Promise.withResolvers<void>();
  let holding = false;
  return {
    respond: request => {
      if (holding || !hold(request)) return axiomOk();
      holding = true;
      return released.promise.then(answer);
    },
    release: () => released.resolve(),
  };
}

/**
 * The newest signed checkpoint in the shared archive, as the verifier lists it. Tests in this
 * file share one bucket, so a fresh episode starts from whichever hour an earlier test left.
 */
async function newestCheckpoint(): Promise<{ key: string; at: number }> {
  const key = (await listObjectKeys(CHECKPOINT_PREFIX)).sort().at(-1);
  if (key === undefined) throw new Error('no checkpoint exists');
  const file = await readCheckpointFile(env.AUDIT_ARCHIVE, key);
  if (!file) throw new Error(`checkpoint ${key} is missing`);
  return { key, at: Date.parse(file.time) };
}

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

/** A pass record that makes a start skip its preflight, so a test drives only the page paths. */
function runningDailyPass(at: number) {
  return {
    kind: 'daily' as const,
    startedAt: at,
    anchorKey: null,
    targetKey: null,
    from: {},
    checkpoint: {},
    cursor: null,
    objects: 0,
    errors: 0,
  };
}

/**
 * A fake STS whose first bundle waits for the test, so a page's secret read is a real pending
 * await. The bundle is plain data, so any request may resume it.
 */
function heldSecrets(): { binding: BundleBinding; reached: Promise<void>; release: () => void } {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    binding: {
      getBundle: () => {
        reached.resolve();
        return release.promise.then((): BundleResult => ({
          status: 'ok',
          workload: 'audit-relay',
          environment: 'production',
          etag: `"${'b'.repeat(20)}"`,
          stale: false,
          fetchedAt: new Date().toISOString(),
          secrets: { AUDIT_RELAY_SLACK_WEBHOOK_PAGE: { value: SLACK_WEBHOOK, version: 1 } },
          missing: [],
        }));
      },
    },
    reached: reached.promise,
    release: () => release.resolve(),
  };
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

  it('keeps one confirmed late reply for a page a completion retired', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('same-failure-page');
    const reply = heldSlackReply(request => request.url === SLACK_WEBHOOK, axiomOk);
    const http = recordingFetch(reply.respond);
    vi.stubGlobal('fetch', http.impl);
    await createHourlyCheckpoint(env, hour(6));

    const first = stub.startPass('daily', hour(9));
    const episode = await (async () => {
      try {
        await vi.waitFor(() => expect(pageTexts(http.requests)).toHaveLength(1));
        const stored = await runInDurableObject(stub, async (_, state) =>
          state.storage.get<{ since: number; reason: string }>('failure_episode:daily')
        );
        expect(stored).toMatchObject({
          reason: 'checkpoint_stale',
          delivery: { kind: 'posting', token: expect.any(String) },
        });
        if (stored === undefined) throw new Error('failure episode missing');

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
        // The completion retires the in-flight claim rather than restoring the deleted episode.
        await runInDurableObject(stub, async (_, state) => {
          expect(await state.storage.get('failure_episode:daily')).toBeUndefined();
          expect(await state.storage.get('retired_episode:failure_episode:daily')).toMatchObject({
            token: expect.any(String),
            kind: 'daily',
            slot: 'failure',
            message: expect.stringContaining('passed again after failing'),
          });
        });
        expect(pageTexts(http.requests)).toHaveLength(1);
        return stored;
      } finally {
        reply.release();
        await first;
      }
    })();

    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.get('failure_episode:daily')).toBeUndefined();
      expect(await state.storage.get('retired_episode:failure_episode:daily')).toBeUndefined();
    });
    expect(pageTexts(http.requests)).toEqual([
      page(
        `audit-relay daily chain verification failed (checkpoint_stale): newest checkpoint ${hourKey(6)} is 3 h old`,
        NEXT_STEP_VERIFY,
        'on-call-runbook-verification'
      ),
      page(
        `audit-relay daily chain verification passed again after failing since ${new Date(episode.since).toISOString()} (checkpoint_stale)`,
        NEXT_STEP_VERIFY_RESOLVED,
        'on-call-runbook-resolution'
      ),
    ]);

    await expect(stub.startPass('daily', hour(12))).resolves.toMatchObject({ kind: 'failed' });
    expect(pageTexts(http.requests)).toHaveLength(3);
  });

  it('keeps one overdue resolution after a full pass clears its in-flight page', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('overdue-page-recovery');
    const reply = heldSlackReply(
      request =>
        request.url === SLACK_WEBHOOK && request.body?.includes('has not completed') === true,
      axiomOk
    );
    const http = recordingFetch(reply.respond);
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
      reply.release();
      await daily;
    }

    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.get('full_pass_overdue')).toBeUndefined();
    });
    // The confirmed late answer owes the episode's one resolution and nothing reopens it.
    expect(pageTexts(http.requests).filter(text => text.includes('completed again'))).toEqual([
      page(
        'audit-relay full chain verification completed again, so the monthly deadline is met',
        NEXT_STEP_VERIFY_RESOLVED,
        'on-call-runbook-resolution'
      ),
    ]);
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
    const reply = heldSlackReply(
      request => request.body?.includes('passed again after failing') === true,
      () => new Response('unavailable', { status: 503 })
    );
    const http = recordingFetch(reply.respond);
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
      reply.release();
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

  it('owes no resolution when Slack rejects the failure page a completion retired', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('late-rejected-failure');
    const reply = heldSlackReply(
      request => request.url === SLACK_WEBHOOK,
      () => new Response('unavailable', { status: 503 })
    );
    const http = recordingFetch(reply.respond);
    vi.stubGlobal('fetch', http.impl);
    const newest = await newestCheckpoint();
    const failedAt = newest.at + CHECKPOINT_MAX_AGE_MS + 60 * 60 * 1000;

    const first = stub.startPass('daily', failedAt);
    try {
      await vi.waitFor(() => expect(pageTexts(http.requests)).toHaveLength(1));
      await createHourlyCheckpoint(env, failedAt);
      const overlap = env.AUDIT_VERIFIER.getByName('late-rejected-failure');
      await expect(overlap.startPass('daily', failedAt + HALF_HOUR)).resolves.toMatchObject({
        kind: 'started',
      });
      expect((await finishPass(overlap)).daily).toMatchObject({ outcome: 'completed' });
      await runInDurableObject(stub, async (_, state) => {
        expect(await state.storage.get('retired_episode:failure_episode:daily')).toMatchObject({
          token: expect.any(String),
        });
      });
      expect(pageTexts(http.requests)).toHaveLength(1);
    } finally {
      reply.release();
      await first;
    }

    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.get('failure_episode:daily')).toBeUndefined();
      expect(await state.storage.get('retired_episode:failure_episode:daily')).toBeUndefined();
      expect(
        Array.from((await state.storage.list({ prefix: 'verification_resolution:' })).values())
      ).toEqual([]);
    });
    expect(pageTexts(http.requests)).toHaveLength(1);

    // The old deadline passes with nothing owed: the rejected answer created no debt.
    vi.setSystemTime(Date.now() + 2 * PAGE_RETRY_MS);
    await stub.startPass('daily', failedAt);
    await finishPass(stub);
    expect(pageTexts(http.requests)).toHaveLength(1);
  });

  it('voids a rejected resolution when a newer failure of the kind pages', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('resolution-superseded');
    const http = recordingFetch(request => {
      if (request.body?.includes('passed again after failing')) {
        return new Response('unavailable', { status: 503 });
      }
      return axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);
    const newest = await newestCheckpoint();
    const failedAt = newest.at + CHECKPOINT_MAX_AGE_MS + 60 * 60 * 1000;
    const failures = () =>
      pageTexts(http.requests).filter(text => text.includes('chain verification failed'));
    const resolutions = () =>
      pageTexts(http.requests).filter(text => text.includes('passed again after failing'));
    type Debt = { delivery: { kind: string; at: number | null } };
    const debts = () =>
      runInDurableObject(stub, async (_, state) =>
        Array.from(
          (await state.storage.list<Debt>({ prefix: 'verification_resolution:' })).entries()
        ).map(([key, debt]) => ({ key, ...debt }))
      );

    await expect(stub.startPass('daily', failedAt)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'checkpoint_stale',
    });
    expect(failures()).toHaveLength(1);

    // A fresh pass completes and owes the resolution; Slack rejects that page.
    await createHourlyCheckpoint(env, failedAt);
    await expect(stub.startPass('daily', failedAt + HALF_HOUR)).resolves.toMatchObject({
      kind: 'started',
    });
    await finishPass(stub);
    expect(resolutions()).toHaveLength(1);
    const [debt] = await debts();
    if (debt === undefined || debt.delivery.kind !== 'pending' || debt.delivery.at === null) {
      throw new Error('resolution debt missing');
    }
    const retryAt = debt.delivery.at + PAGE_RETRY_MS;
    expect(debt.key).toBe('verification_resolution:daily:failure');

    // A newer failure of the kind voids the older debt in the same turn it pages.
    const staleNow = failedAt + 3 * 60 * 60 * 1000;
    await expect(stub.startPass('daily', staleNow)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'checkpoint_stale',
    });
    expect(failures()).toHaveLength(2);
    expect(await debts()).toEqual([]);

    // The old retry deadline passes: the newer failure owns the episode, so nothing is posted.
    vi.setSystemTime(retryAt);
    await expect(stub.startPass('daily', staleNow)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'checkpoint_stale',
    });
    expect(resolutions()).toHaveLength(1);
    expect(failures()).toHaveLength(2);
  });

  it('fences a stale preflight failure behind the completion that overtook it', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('stale-preflight');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const newest = await newestCheckpoint();
    const anchorAt = newest.at + 60 * 60 * 1000;
    const targetAt = anchorAt + 60 * 60 * 1000;
    await createHourlyCheckpoint(env, anchorAt);
    await createHourlyCheckpoint(env, targetAt);
    const anchorKey = checkpointKey(new Date(anchorAt).toISOString());
    const targetKey = checkpointKey(new Date(targetAt).toISOString());
    await runInDurableObject(stub, async (_, state) => {
      await state.storage.put('verified_checkpoint', anchorKey);
    });

    // Hold the first checkpoint listing the old preflight makes, and only that one.
    const realArchive = env.AUDIT_ARCHIVE;
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let heldOnce = false;
    const archive = new Proxy(realArchive, {
      get(target, property) {
        if (property === 'list') {
          return async (options?: R2ListOptions) => {
            if (!heldOnce) {
              heldOnce = true;
              reached.resolve();
              await release.promise;
            }
            return realArchive.list(options);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const patchedEnv = new Proxy(env, {
      get(target, property) {
        if (property === 'AUDIT_ARCHIVE') return archive;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const stale = await runInDurableObject(stub, async (instance, state) => {
      // The runtime keeps `env` as an instance property; shadow it for this object only so the
      // held checkpoint read belongs to the stale invocation and to nothing after it.
      const host = instance as unknown as { env: Env };
      Object.defineProperty(host, 'env', { value: patchedEnv, configurable: true });
      const pending = instance.startPass('daily', targetAt + HALF_HOUR);
      await reached.promise;
      // A newer pass of the kind completes while the old read is still pending.
      await expect(instance.startPass('daily', targetAt + HALF_HOUR)).resolves.toMatchObject({
        kind: 'started',
        anchorKey,
        targetKey,
      });
      for (let slices = 0; slices < 20; slices += 1) {
        if ((await state.storage.get('pass:daily')) === undefined) break;
        await instance.alarm();
      }
      expect(await state.storage.get('verified_checkpoint')).toBe(targetKey);
      // The old read's anchor disappears, so its preflight would fail and page; it must not.
      await env.AUDIT_ARCHIVE.delete(anchorKey);
      release.resolve();
      return pending;
    });
    expect(stale).toEqual({ kind: 'superseded', pass: 'daily' });

    const status = await verifierStatus(stub);
    expect(status.daily).toMatchObject({ outcome: 'completed', targetKey });
    expect(status.lastVerifiedCheckpoint).toBe(targetKey);
    expect(pageTexts(http.requests)).toEqual([]);
    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.get('failure_episode:daily')).toBeUndefined();
    });
  });

  it('drops a resolution whose slot was retired while its secret read was pending', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('resolution-claim-retired');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const completedAt = now - 60 * 60 * 1000;
    const deadlineMet =
      'audit-relay full chain verification completed again, so the monthly deadline is met';
    const secrets = heldSecrets();

    await runInDurableObject(stub, async (instance, state) => {
      const host = instance as unknown as { env: Env };
      const real = host.env;
      // This instance reads its secret over the held STS, so the claim can be superseded while
      // its read is pending; the real bindings stay in place for the archive and alarms.
      Object.defineProperty(host, 'env', {
        value: new Proxy(real, {
          get(target, property) {
            if (property === 'AUDIT_ENVIRONMENT') return 'production';
            if (property === 'AUDIT_RELAY_LOCAL_SECRETS') return undefined;
            if (property === 'STS') return secrets.binding;
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
        configurable: true,
      });
      await state.storage.put('full_completed_at', completedAt);
      await state.storage.put('verification_resolution:full:overdue', {
        message: deadlineMet,
        delivery: { kind: 'pending', at: now - PAGE_RETRY_MS },
      });
      await state.storage.put('pass:daily', runningDailyPass(now));

      const claimed = instance.startPass('daily', now);
      await secrets.reached;
      expect(await state.storage.get('verification_resolution:full:overdue')).toMatchObject({
        delivery: { kind: 'posting', token: expect.any(String) },
      });

      // The next deadline passes while that secret read is still pending: the daily start retires
      // the now-false notice and pages the overdue episode, which waits on the same read.
      const overdue = instance.startPass('daily', completedAt + FULL_PASS_DEADLINE_MS + day);
      expect(await state.storage.get('verification_resolution:full:overdue')).toBeUndefined();
      secrets.release();

      await expect(claimed).resolves.toEqual({ kind: 'running', pass: 'daily' });
      await expect(overdue).resolves.toEqual({ kind: 'running', pass: 'daily' });
    });

    // The retired notice never reached Slack; the overdue episode is the only page.
    expect(pageTexts(http.requests)).toEqual([
      page(
        'audit-relay full chain verification has not completed for 36 days',
        NEXT_STEP_VERIFY_OVERDUE,
        'on-call-runbook-verification'
      ),
    ]);
  });

  it('retires an owed deadline-met resolution before the new overdue episode pages', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('overdue-resolution-deadline');
    const http = recordingFetch(request =>
      request.body?.includes('completed again')
        ? new Response('unavailable', { status: 503 })
        : axiomOk()
    );
    vi.stubGlobal('fetch', http.impl);
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const completedAt = now - 60 * 60 * 1000;
    const deadlineMet = page(
      'audit-relay full chain verification completed again, so the monthly deadline is met',
      NEXT_STEP_VERIFY_RESOLVED,
      'on-call-runbook-resolution'
    );
    const overdueNotice = page(
      'audit-relay full chain verification has not completed for 36 days',
      NEXT_STEP_VERIFY_OVERDUE,
      'on-call-runbook-verification'
    );

    await runInDurableObject(stub, async (_, state) => {
      await state.storage.put('full_completed_at', completedAt);
      await state.storage.put('verification_resolution:full:overdue', {
        message:
          'audit-relay full chain verification completed again, so the monthly deadline is met',
        delivery: { kind: 'pending', at: now - PAGE_RETRY_MS },
      });
      await state.storage.put('pass:daily', runningDailyPass(now));
    });

    // Inside the deadline the notice is still true, so the daily start retries it.
    await expect(stub.startPass('daily', completedAt + FULL_PASS_DEADLINE_MS)).resolves.toEqual({
      kind: 'running',
      pass: 'daily',
    });
    expect(pageTexts(http.requests)).toEqual([deadlineMet]);

    // The next deadline passes with that rejected notice still owed and its retry window over.
    vi.setSystemTime(now + PAGE_RETRY_MS);
    await runInDurableObject(stub, async (_, state) => {
      await state.storage.put('verification_resolution:daily:failure', {
        message: 'audit-relay daily chain verification failed (chain): untouched',
        delivery: { kind: 'pending', at: Date.now() },
      });
    });
    await expect(
      stub.startPass('daily', completedAt + FULL_PASS_DEADLINE_MS + day)
    ).resolves.toEqual({ kind: 'running', pass: 'daily' });

    expect(pageTexts(http.requests)).toEqual([deadlineMet, overdueNotice]);
    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.get('verification_resolution:full:overdue')).toBeUndefined();
      expect(await state.storage.get('verification_resolution:daily:failure')).toBeDefined();
    });
  });

  it('drops an overdue page a completion retired before its secret read resolved', async () => {
    freezeClock();
    const stub = env.AUDIT_VERIFIER.getByName('overdue-page-unissued');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const logs: string[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    try {
      const day = 24 * 60 * 60 * 1000;
      const now = Date.now();
      const completedAt = now - 60 * 60 * 1000;
      const secrets = heldSecrets();
      const pass = runningDailyPass(now);
      // An empty archive and registry complete the full pass in one slice that walks no stream,
      // so the retirement lands well inside the unissued page's deadline.
      const emptyArchive = {
        list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
      };
      const emptyRegistry = {
        idFromName: () => 'registry',
        get: () => ({ listStreams: async () => [] }),
      };

      await runInDurableObject(stub, async (instance, state) => {
        const host = instance as unknown as { env: Env };
        const real = host.env;
        Object.defineProperty(host, 'env', {
          value: new Proxy(real, {
            get(target, property) {
              if (property === 'AUDIT_ENVIRONMENT') return 'production';
              if (property === 'AUDIT_RELAY_LOCAL_SECRETS') return undefined;
              if (property === 'STS') return secrets.binding;
              if (property === 'AUDIT_ARCHIVE') return emptyArchive;
              if (property === 'AUDIT_REGISTRY') return emptyRegistry;
              const value = Reflect.get(target, property, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          }),
          configurable: true,
        });
        await state.storage.put('full_completed_at', completedAt);
        await state.storage.put('pass:daily', pass);

        // The daily cron claims the overdue page, but its secret read is still pending: nothing
        // has reached Slack, so a completion can still retire it.
        const daily = instance.startPass('daily', completedAt + FULL_PASS_DEADLINE_MS + day);
        await secrets.reached;
        expect(await state.storage.get('full_pass_overdue')).toMatchObject({
          delivery: { kind: 'posting', token: expect.any(String) },
        });

        // A full pass completes while that read is pending and retires the unissued page.
        await state.storage.delete('pass:daily');
        await expect(instance.startPass('full', Date.now())).resolves.toEqual({
          kind: 'started',
          pass: 'full',
          anchorKey: null,
          targetKey: null,
        });
        await instance.alarm();
        expect(await state.storage.get('pass:full')).toBeUndefined();
        expect(await state.storage.get('full_pass_overdue')).toBeUndefined();
        expect(await state.storage.get('retired_episode:full_pass_overdue')).toMatchObject({
          token: expect.any(String),
        });

        // Released inside the deadline, the retired page is dropped before it can post, and a
        // page that was never issued owes no "completed again" resolution.
        await state.storage.put('pass:daily', pass);
        secrets.release();
        await expect(daily).resolves.toEqual({ kind: 'running', pass: 'daily' });
      });

      await runInDurableObject(stub, async (_, state) => {
        expect(await state.storage.get('retired_episode:full_pass_overdue')).toBeUndefined();
        expect(
          Array.from((await state.storage.list({ prefix: 'verification_resolution:' })).keys())
        ).toEqual([]);
      });
      expect(pageTexts(http.requests)).toEqual([]);
      expect(
        logs.filter(line => line.includes('page_undelivered') || line.includes('page_failed'))
      ).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});
