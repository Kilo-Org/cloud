import { DurableObject } from 'cloudflare:workers';
import { withDORetry } from '@kilocode/worker-utils';
import {
  checkpointSignatureValid,
  newestCheckpointKeyAfter,
  readCheckpointFile,
  readPublicKeys,
  type CheckpointFile,
} from '../checkpoint';
import type { Env } from '../env';
import {
  NEXT_STEP_VERIFY,
  NEXT_STEP_VERIFY_OVERDUE,
  NEXT_STEP_VERIFY_RESOLVED,
  PAGE_RETRY_MS,
  pageOperator,
} from '../page';
import { GENESIS_HASH } from '../relay/chain';
import { errorName } from '../relay/error-name';
import { walkStream, type ChainPosition, type VerifyFailureReason } from '../verify';
import { getRegistryDOStub } from './RegistryDO';

/** `daily`: from the last verified checkpoint. `full`: from the genesis hash of every stream. */
export type VerifyPassKind = 'daily' | 'full';

/**
 * What one alarm reads before it yields and re-arms. Each object is one R2 GET plus a gunzip, a
 * schema parse and a SHA-256 of its decompressed JSON, so CPU follows bytes, not objects: a
 * slice stops at 1,000 objects or after the object that passes 64 MiB decompressed, which keeps
 * it well inside an alarm's 30 s CPU and 10,000-subrequest limits even when every batch is a
 * full 500 events. `AUDIT_VERIFY_SLICE_OBJECTS` overrides the object count; only the test config
 * sets it, to force a pass across many slices.
 */
export const VERIFY_SLICE_OBJECTS = 1000;
export const VERIFY_SLICE_BYTES = 64 * 1024 * 1024;
/**
 * Slices of one pass that may end without finishing, then the pass fails and pages. A slice
 * counts itself before it walks, so one the runtime kills (CPU limit, eviction) is counted too.
 */
export const MAX_SLICE_ERRORS = 5;
const SLICE_ERROR_RETRY_MS = 60_000;
/** Design 8.1 runs the full pass monthly; it pages once one has not completed in this window. */
export const FULL_PASS_DEADLINE_MS = 35 * 24 * 60 * 60 * 1000;
/** A daily pass fails and pages when the newest signed checkpoint is older than this. */
export const CHECKPOINT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

const VERIFIED_CHECKPOINT_KEY = 'verified_checkpoint';
const FULL_COMPLETED_AT_KEY = 'full_completed_at';
const FULL_BASELINE_AT_KEY = 'full_baseline_at';
const FULL_OVERDUE_KEY = 'full_pass_overdue';
const VERIFICATION_RESOLUTION_PREFIX = 'verification_resolution:';
const RETIRED_EPISODE_PREFIX = 'retired_episode:';
const CHECKPOINT_STATE_KEY = 'checkpoint_state';

function failureEpisodeKey(kind: VerifyPassKind): string {
  return `failure_episode:${kind}`;
}

/**
 * Bumped by every pass start, completion and failure of the kind. A preflight that awaits R2
 * reads records it first and publishes only while it is unchanged, so an older invocation cannot
 * overwrite a newer outcome with its late result.
 */
function passRevisionKey(kind: VerifyPassKind): string {
  return `pass_revision:${kind}`;
}

function retiredEpisodeKey(episodeKey: string): string {
  return `${RETIRED_EPISODE_PREFIX}${episodeKey}`;
}

function lastResultKey(kind: VerifyPassKind): string {
  return `last:${kind}`;
}

function passKey(kind: VerifyPassKind): string {
  return `pass:${kind}`;
}

/**
 * One verification pass in progress. `from` holds the anchor checkpoint's entries (empty for a
 * full pass, so every stream starts at genesis) and `checkpoint` the newest checkpoint's entries,
 * which the chain must land on. `cursor` is the stream being walked and the last position it
 * verified; streams before it in name order are done.
 */
type VerifyPass = {
  kind: VerifyPassKind;
  startedAt: number;
  anchorKey: string | null;
  targetKey: string | null;
  from: Record<string, ChainPosition>;
  checkpoint: Record<string, ChainPosition>;
  cursor: { stream: string; position: ChainPosition } | null;
  objects: number;
  errors: number;
};

export type StartPassResult =
  | { kind: 'started'; pass: VerifyPassKind; anchorKey: string | null; targetKey: string | null }
  | { kind: 'running'; pass: VerifyPassKind }
  /** A newer pass of the kind started or finished while this preflight's reads were pending. */
  | { kind: 'superseded'; pass: VerifyPassKind }
  | { kind: 'failed'; pass: VerifyPassKind; reason: VerifyFailureReason; detail: string };

type SliceResult =
  | { kind: 'idle' }
  | { kind: 'progress'; pass: VerifyPassKind; objects: number }
  | { kind: 'retry'; pass: VerifyPassKind; errors: number }
  | { kind: 'completed'; pass: VerifyPassKind; objects: number; targetKey: string | null }
  | { kind: 'failed'; pass: VerifyPassKind; reason: VerifyFailureReason; detail: string };

/** The outcome of the last finished pass of a kind, kept in storage as its record. */
export type PassResult =
  | {
      outcome: 'completed';
      at: number;
      objects: number;
      anchorKey: string | null;
      targetKey: string | null;
    }
  | { outcome: 'failed'; at: number; reason: VerifyFailureReason; detail: string };

type PageAttempt = { kind: 'posting'; token: string; at: number };

type PageDelivery = { kind: 'pending'; at: number | null } | PageAttempt | { kind: 'delivered' };

type VerificationPage = { message: string; delivery: PageDelivery };
type VerifyFailureEpisode = VerificationPage & { reason: VerifyFailureReason; since: number };
type VerificationPageClaim = { key: string; message: string; token: string };

/** One failure report's atomic outcome: a stale preflight records nothing. */
type FailureRecord = { kind: 'stale' } | { kind: 'recorded'; page: VerificationPageClaim | null };

/** The two pages one pass kind can owe after recovering: its failure page and its deadline page. */
type ResolutionSlot = 'failure' | 'overdue';

/** Every resolution a pass kind can owe; each key holds at most one debt, so retries stay bounded. */
const RESOLUTION_SLOTS: ReadonlyArray<{ kind: VerifyPassKind; slot: ResolutionSlot }> = [
  { kind: 'daily', slot: 'failure' },
  { kind: 'full', slot: 'failure' },
  { kind: 'full', slot: 'overdue' },
];

function verificationResolutionKey(kind: VerifyPassKind, slot: ResolutionSlot): string {
  return `${VERIFICATION_RESOLUTION_PREFIX}${kind}:${slot}`;
}

/**
 * The episode a completion retired while its page was still posting. The late confirmation may
 * owe the same single resolution, but only while this token still owns the page and no newer
 * episode of the kind exists; any other answer deletes the record, so retries stay bounded.
 */
type RetiredEpisode = {
  token: string;
  kind: VerifyPassKind;
  slot: ResolutionSlot;
  message: string;
};

const VERIFICATION_PAGE_ACTION = {
  failure: NEXT_STEP_VERIFY,
  overdue: NEXT_STEP_VERIFY_OVERDUE,
  resolution: NEXT_STEP_VERIFY_RESOLVED,
};

/**
 * One persisted, tagged checkpoint outcome: the newest accepted scheduled time and whether it was
 * a failure or a success. A failure run keeps its first miss's page text until the page is
 * delivered; `claim` is the bounded ownership of an attempt that is posting right now (the post
 * itself happens outside this object), so only the holder may finalize its delivery and a newer
 * success can win without being overwritten by the late result.
 */
type CheckpointState =
  | { at: number; outcome: 'success' }
  | { at: number; outcome: 'failure'; message: string; delivery: PageDelivery };

/** A page attempt the caller must post; the token proves it still owns the outcome. */
export type CheckpointPage = { token: string; message: string };

/**
 * Owns archive verification (design 8.1). A cron starts a pass; the pass then walks the archive
 * in bounded slices, one per alarm, saving a per-stream cursor between slices, so neither a long
 * archive nor a large backlog ever has to fit one invocation.
 */
export class VerifierDO extends DurableObject<Env> {
  // Serialises the checkpoint page episode's read-modify-writes. The page post itself happens in
  // the scheduled handler, so no external I/O is ever awaited inside this chain.
  private checkpointTail: Promise<unknown> = Promise.resolve();

  async startPass(kind: VerifyPassKind, now: number = Date.now()): Promise<StartPassResult> {
    await this.retryVerificationResolutions(now);
    if (kind === 'daily') await this.pageIfFullPassOverdue(now);
    const storage = this.ctx.storage.kv;
    if (storage.get<VerifyPass>(passKey(kind))) {
      // The runtime drops an alarm after its own retries run out; the next cron re-arms it so a
      // running pass can never stall without a slice scheduled.
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
      return { kind: 'running', pass: kind };
    }

    // The reads below await R2. A newer pass of the kind may start and even complete while they
    // are pending, so every result this invocation publishes is fenced on this revision instead
    // of overwriting the newer completion, its page or the anchor it moved.
    const revision = storage.get<number>(passRevisionKey(kind)) ?? 0;
    const superseded: StartPassResult = { kind: 'superseded', pass: kind };
    const verified = storage.get<string>(VERIFIED_CHECKPOINT_KEY) ?? null;
    const anchorKey = kind === 'daily' ? verified : null;
    let targetKey: string | null;
    let anchor: CheckpointFile | null = null;
    let target: CheckpointFile | null = null;
    try {
      targetKey = (await newestCheckpointKeyAfter(this.env.AUDIT_ARCHIVE, verified)) ?? verified;
      if (anchorKey) anchor = await this.readSignedCheckpoint(anchorKey);
      if (targetKey) target = await this.readSignedCheckpoint(targetKey);
    } catch (error) {
      const failure =
        error instanceof CheckpointRejectedError
          ? { reason: error.reason, detail: error.message }
          : { reason: 'checkpoint_read' as const, detail: errorName(error) };
      if (!(await this.reportFailure(kind, failure.reason, failure.detail, revision))) {
        return superseded;
      }
      return { kind: 'failed', pass: kind, ...failure };
    }

    // The hourly job signs a checkpoint every hour; a daily pass that finds none recent would
    // only re-verify the old anchor and report success while checkpoints have stopped.
    if (kind === 'daily') {
      const newestAt = target ? Date.parse(target.time) : null;
      if (newestAt === null || now - newestAt > CHECKPOINT_MAX_AGE_MS) {
        const detail =
          newestAt === null
            ? 'no signed checkpoint exists'
            : `newest checkpoint ${targetKey} is ${Math.floor((now - newestAt) / 3_600_000)} h old`;
        if (!(await this.reportFailure(kind, 'checkpoint_stale', detail, revision))) {
          return superseded;
        }
        return { kind: 'failed', pass: kind, reason: 'checkpoint_stale', detail };
      }
    }

    const pass: VerifyPass = {
      kind,
      startedAt: now,
      anchorKey,
      targetKey,
      from: positionsOf(anchor),
      checkpoint: positionsOf(target),
      cursor: null,
      objects: 0,
      errors: 0,
    };
    const admitted = this.ctx.storage.transactionSync(() => {
      if ((storage.get<number>(passRevisionKey(kind)) ?? 0) !== revision) return false;
      storage.put<VerifyPass>(passKey(kind), pass);
      storage.put(passRevisionKey(kind), revision + 1);
      return true;
    });
    if (!admitted) return superseded;
    await this.ctx.storage.setAlarm(Date.now());
    return { kind: 'started', pass: kind, anchorKey, targetKey };
  }

  async alarm(): Promise<void> {
    const result = await this.runSlice(this.sliceBudget());
    if (result.kind === 'idle') return;
    if (result.kind === 'retry') {
      await this.ctx.storage.setAlarm(Date.now() + SLICE_ERROR_RETRY_MS);
      return;
    }
    if (await this.nextPass()) await this.ctx.storage.setAlarm(Date.now());
  }

  /**
   * Admits one failed hourly checkpoint attempt. The whole state transition is one atomic write
   * made before any external I/O: an older outcome is ignored, a same-time success wins, and a
   * failure run whose page still owes delivery claims it with a token (an in-flight or recently
   * attempted page blocks another claim until `PAGE_RETRY_MS`). Returns the page to post, or null
   * when this failure must stay quiet. The post happens outside this object; `finalizeCheckpointPage`
   * records its result only while this token still owns the state.
   */
  noteCheckpointFailure(input: { hourKey: string; error: string; at: number }): Promise<{
    page: CheckpointPage | null;
  }> {
    return this.serialisedCheckpoint(async () => {
      const state = await this.ctx.storage.get<CheckpointState>(CHECKPOINT_STATE_KEY);
      if (
        state !== undefined &&
        (input.at < state.at || (input.at === state.at && state.outcome === 'success'))
      ) {
        return { page: null };
      }
      const run =
        state?.outcome === 'failure'
          ? { ...state, at: input.at }
          : ({
              at: input.at,
              outcome: 'failure',
              message: `audit-relay could not write the hourly checkpoint ${input.hourKey} (${input.error}); the next routine hourly run signs its own hour, not this one`,
              delivery: { kind: 'pending', at: null },
            } satisfies CheckpointState);
      const attempt = claimPage(run.delivery);
      if (attempt === null) {
        await this.ctx.storage.put<CheckpointState>(CHECKPOINT_STATE_KEY, run);
        return { page: null };
      }
      await this.ctx.storage.put<CheckpointState>(CHECKPOINT_STATE_KEY, {
        ...run,
        delivery: attempt,
      });
      return { page: { token: attempt.token, message: run.message } };
    });
  }

  /**
   * Records a page attempt's result only if its token still owns the state. A newer success (or a
   * newer released claim) has cleared or replaced the token, so a late answer cannot overwrite it.
   */
  finalizeCheckpointPage(input: { token: string; delivered: boolean }): Promise<void> {
    return this.serialisedCheckpoint(async () => {
      const state = await this.ctx.storage.get<CheckpointState>(CHECKPOINT_STATE_KEY);
      if (
        state?.outcome !== 'failure' ||
        state.delivery.kind !== 'posting' ||
        state.delivery.token !== input.token
      ) {
        return;
      }
      await this.ctx.storage.put<CheckpointState>(CHECKPOINT_STATE_KEY, {
        ...state,
        delivery: input.delivered
          ? { kind: 'delivered' }
          : { kind: 'pending', at: state.delivery.at },
      });
    });
  }

  /**
   * A successful checkpoint ends the failure run so the next new failure pages again. A same-time
   * success beats a failed duplicate, and an older success never clears newer state.
   */
  noteCheckpointSuccess(at: number): Promise<void> {
    return this.serialisedCheckpoint(async () => {
      const state = await this.ctx.storage.get<CheckpointState>(CHECKPOINT_STATE_KEY);
      if (state !== undefined && at < state.at) return;
      await this.ctx.storage.put<CheckpointState>(CHECKPOINT_STATE_KEY, {
        at,
        outcome: 'success',
      });
    });
  }

  /** Serialises the checkpoint state transitions: they are short storage-only read-modify-writes. */
  private serialisedCheckpoint<T>(work: () => Promise<T>): Promise<T> {
    const run = this.checkpointTail.then(work, work);
    this.checkpointTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** Walks one budgeted slice of one pass: the daily pass first, then the full pass. */
  private async runSlice(budget: { objects: number; bytes: number }): Promise<SliceResult> {
    const pass = await this.nextPass();
    if (!pass) return { kind: 'idle' };
    if (pass.errors >= MAX_SLICE_ERRORS) {
      return this.failPass(
        pass,
        'archive_read',
        `${pass.errors} slices in a row ended without finishing`
      );
    }
    // The marker: this slice counts as failed until it saves progress, completes or fails, so a
    // slice the runtime kills is seen by the next alarm (the runtime's retry, or the next cron).
    const started: VerifyPass = { ...pass, errors: pass.errors + 1 };
    await this.ctx.storage.put(passKey(pass.kind), started);
    try {
      return await this.walkPass(started, budget);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.verification_slice_error',
          pass: pass.kind,
          errors: started.errors,
          error: errorName(error),
        })
      );
      if (started.errors < MAX_SLICE_ERRORS) {
        return { kind: 'retry', pass: pass.kind, errors: started.errors };
      }
      return this.failPass(
        started,
        'archive_read',
        `slice failed ${started.errors} times: ${errorName(error)}`
      );
    }
  }

  private async walkPass(
    pass: VerifyPass,
    budget: { objects: number; bytes: number }
  ): Promise<SliceResult> {
    const heads = await withDORetry(
      () => getRegistryDOStub(this.env),
      stub => stub.listStreams(),
      'listStreams'
    );
    const registered = new Set(heads.map(head => head.stream));
    const unknown = Object.keys(pass.checkpoint).find(stream => !registered.has(stream));
    if (unknown !== undefined) {
      return this.failPass(
        pass,
        'head',
        `stream ${unknown} is in the checkpoint, not the registry`
      );
    }

    let index = 0;
    if (pass.cursor) {
      const cursorStream = pass.cursor.stream;
      index = heads.findIndex(head => head.stream === cursorStream);
      if (index < 0) {
        return this.failPass(pass, 'head', `stream ${cursorStream} left the registry`);
      }
    }

    const remaining = { ...budget };
    let objects = pass.objects;
    for (; index < heads.length; index += 1) {
      const head = heads[index];
      const resume = pass.cursor?.stream === head.stream ? pass.cursor.position : null;
      const walk = await walkStream(this.env.AUDIT_ARCHIVE, {
        stream: head.stream,
        from: resume ?? pass.from[head.stream] ?? { seq: 0, hash: GENESIS_HASH },
        checkpoint: pass.checkpoint[head.stream] ?? null,
        head,
        budget: remaining,
      });
      if (walk.kind === 'failed') return this.failPass(pass, walk.reason, walk.detail);
      remaining.objects -= walk.objects;
      remaining.bytes -= walk.bytes;
      objects += walk.objects;
      if (walk.kind === 'paused') {
        await this.ctx.storage.put(passKey(pass.kind), {
          ...pass,
          cursor: { stream: head.stream, position: walk.position },
          objects,
          errors: 0,
        });
        return { kind: 'progress', pass: pass.kind, objects };
      }
    }

    return this.completePass(pass, objects);
  }

  private async completePass(pass: VerifyPass, objects: number): Promise<SliceResult> {
    const now = Date.now();
    const result: PassResult = {
      outcome: 'completed',
      at: now,
      objects,
      anchorKey: pass.anchorKey,
      targetKey: pass.targetKey,
    };
    // Publish completion and retire its page claims together; a late reply cannot reopen them.
    this.ctx.storage.transactionSync(() => {
      const storage = this.ctx.storage.kv;
      storage.delete(passKey(pass.kind));
      const revision = storage.get<number>(passRevisionKey(pass.kind)) ?? 0;
      storage.put(passRevisionKey(pass.kind), revision + 1);
      storage.put(lastResultKey(pass.kind), result);
      if (pass.kind === 'daily' && pass.targetKey) {
        storage.put(VERIFIED_CHECKPOINT_KEY, pass.targetKey);
      }
      if (pass.kind === 'full') storage.put(FULL_COMPLETED_AT_KEY, now);
      this.clearCompletedEpisodes(pass.kind);
    });
    console.log(
      JSON.stringify({
        event: 'audit_relay.verification_completed',
        pass: pass.kind,
        objects,
        anchorKey: pass.anchorKey,
        targetKey: pass.targetKey,
        durationMs: now - pass.startedAt,
      })
    );
    await this.retryVerificationResolutions(now);
    return { kind: 'completed', pass: pass.kind, objects, targetKey: pass.targetKey };
  }

  private async failPass(
    pass: VerifyPass,
    reason: VerifyFailureReason,
    detail: string
  ): Promise<SliceResult> {
    await this.ctx.storage.delete(passKey(pass.kind));
    await this.reportFailure(pass.kind, reason, detail);
    return { kind: 'failed', pass: pass.kind, reason, detail };
  }

  /**
   * Records the failure as the kind's last result, logs it and pages its episode: once for a
   * reason that stays the same, again when the reason changes (a different action), and no
   * undelivered page retries more often than `PAGE_RETRY_MS`. The anchor stays put.
   *
   * A caller that awaited a preflight passes the revision it read: a newer pass has published in
   * the meantime, so this failure is stale, records nothing and returns false. A recorded failure
   * also voids every resolution an older episode of the kind still owed, in the same atomic turn.
   */
  private async reportFailure(
    kind: VerifyPassKind,
    reason: VerifyFailureReason,
    detail: string,
    fence?: number
  ): Promise<boolean> {
    const now = Date.now();
    const key = failureEpisodeKey(kind);
    const outcome = this.ctx.storage.transactionSync((): FailureRecord => {
      const storage = this.ctx.storage.kv;
      const revision = storage.get<number>(passRevisionKey(kind)) ?? 0;
      if (fence !== undefined && revision !== fence) return { kind: 'stale' };
      storage.put(passRevisionKey(kind), revision + 1);
      storage.put<PassResult>(lastResultKey(kind), {
        outcome: 'failed',
        at: now,
        reason,
        detail,
      });
      // This failure owns the episode now: an older page's late confirmation and any owed
      // resolution must not speak for it. A full failure also supersedes the monthly deadline's
      // retired page, which would otherwise claim the deadline was met after the pass failed.
      storage.delete(retiredEpisodeKey(key));
      if (kind === 'full') storage.delete(retiredEpisodeKey(FULL_OVERDUE_KEY));
      this.invalidateVerificationResolutions(kind);
      const stored = storage.get<VerifyFailureEpisode>(key);
      const episode: VerifyFailureEpisode =
        stored?.reason === reason
          ? stored
          : {
              reason,
              since: now,
              message: `audit-relay ${kind} chain verification failed (${reason}): ${detail}`,
              delivery: { kind: 'pending', at: null },
            };
      return { kind: 'recorded', page: this.reserveVerificationPage(key, episode) };
    });
    if (outcome.kind === 'stale') return false;
    console.error(
      JSON.stringify({ event: 'audit_relay.verification_failed', pass: kind, reason, detail })
    );
    if (outcome.page !== null) await this.postVerificationPage(outcome.page, 'failure');
    return true;
  }

  /** Close with the pass result, retaining a debt only for a page confirmed before the close. */
  private clearCompletedEpisodes(kind: VerifyPassKind): void {
    const storage = this.ctx.storage.kv;
    const key = failureEpisodeKey(kind);
    const failure = storage.get<VerifyFailureEpisode>(key);
    if (failure !== undefined) {
      storage.delete(key);
      this.settleEpisode(
        kind,
        'failure',
        key,
        failure,
        `audit-relay ${kind} chain verification passed again after failing since ${new Date(failure.since).toISOString()} (${failure.reason})`
      );
    }
    if (kind !== 'full') return;
    const overdue = storage.get<VerificationPage>(FULL_OVERDUE_KEY);
    if (overdue !== undefined) {
      storage.delete(FULL_OVERDUE_KEY);
      this.settleEpisode(
        kind,
        'overdue',
        FULL_OVERDUE_KEY,
        overdue,
        'audit-relay full chain verification completed again, so the monthly deadline is met'
      );
    }
  }

  /**
   * A page confirmed before the close owes its resolution now. One still posting is retained as a
   * token, so its late confirmation can owe the same single resolution without restoring the
   * deleted episode; a newer failure of the kind deletes the record first.
   */
  private settleEpisode(
    kind: VerifyPassKind,
    slot: ResolutionSlot,
    episodeKey: string,
    page: VerificationPage,
    message: string
  ): void {
    if (page.delivery.kind === 'delivered') {
      this.enqueueVerificationResolution(kind, slot, message);
    } else if (page.delivery.kind === 'posting') {
      this.ctx.storage.kv.put<RetiredEpisode>(retiredEpisodeKey(episodeKey), {
        token: page.delivery.token,
        kind,
        slot,
        message,
      });
    }
  }

  /**
   * Queues one owed resolution in its kind's slot and returns its key. A later failure of the
   * kind deletes the slot before any retry can post a stale "passed again"; a slot holds one debt,
   * so the whole set stays at three.
   */
  private enqueueVerificationResolution(
    kind: VerifyPassKind,
    slot: ResolutionSlot,
    message: string
  ): string {
    const key = verificationResolutionKey(kind, slot);
    this.ctx.storage.kv.put<VerificationPage>(key, {
      message,
      delivery: { kind: 'pending', at: null },
    });
    return key;
  }

  /** Voids every resolution a newer failure of this kind has made untrue. */
  private invalidateVerificationResolutions(kind: VerifyPassKind): void {
    const storage = this.ctx.storage.kv;
    storage.delete(verificationResolutionKey(kind, 'failure'));
    // Only the full pass owes the monthly deadline page.
    if (kind === 'full') storage.delete(verificationResolutionKey(kind, 'overdue'));
  }

  /**
   * A pass can owe one resolution per slot. Retry each once per start or completion, after
   * retiring a deadline notice a newly overdue episode has already made untrue.
   */
  private async retryVerificationResolutions(now: number): Promise<void> {
    this.retireObsoleteOverdueResolution(now);
    const posts: Promise<void>[] = [];
    for (const { kind, slot } of RESOLUTION_SLOTS) {
      const key = verificationResolutionKey(kind, slot);
      const debt = this.ctx.storage.kv.get<VerificationPage>(key);
      if (debt === undefined) continue;
      const page = this.reserveVerificationPage(key, debt);
      if (page !== null) posts.push(this.postVerificationPage(page, 'resolution'));
    }
    await Promise.all(posts);
  }

  /** One bounded attempt for the single resolution a late delivery confirmation just made due. */
  private async attemptVerificationResolution(key: string): Promise<void> {
    const debt = this.ctx.storage.kv.get<VerificationPage>(key);
    if (debt === undefined) return;
    const page = this.reserveVerificationPage(key, debt);
    if (page !== null) await this.postVerificationPage(page, 'resolution');
  }

  /**
   * Whether this claim still owns its slot, read synchronously so no state can change first. It
   * covers both a posted episode and a resolution debt: either key is deleted or re-claimed when
   * the page stops speaking for the object's current state.
   */
  private holdsClaim(page: VerificationPageClaim): boolean {
    const current = this.ctx.storage.kv.get<VerificationPage>(page.key);
    return (
      current !== undefined &&
      current.delivery.kind === 'posting' &&
      current.delivery.token === page.token
    );
  }

  /** Read and claim the episode in one storage turn; Slack never holds a storage lock. */
  private reserveVerificationPage(
    key: string,
    page: VerificationPage
  ): VerificationPageClaim | null {
    const attempt = claimPage(page.delivery);
    if (attempt === null) return null;
    this.ctx.storage.kv.put(key, { ...page, delivery: attempt });
    return { key, message: page.message, token: attempt.token };
  }

  private async postVerificationPage(
    page: VerificationPageClaim,
    kind: keyof typeof VERIFICATION_PAGE_ACTION
  ): Promise<void> {
    const resolution = kind === 'resolution';
    const delivered = await pageOperator(this.env, page.message, VERIFICATION_PAGE_ACTION[kind], {
      anchor: resolution ? 'on-call-runbook-resolution' : 'on-call-runbook-verification',
      ctx: this.ctx,
      // The secret read runs outside this object, so a newer failure, deadline or completion can
      // retire the slot while it is pending. Re-read the token with no await before the post: a
      // page whose slot is gone or re-claimed is dropped, so only a post that was actually issued
      // reaches Slack and can settle into its resolution afterwards.
      beforePost: () => this.holdsClaim(page),
    });
    // The whole finalize is one storage turn after the post: an episode a completion deleted
    // stays deleted, and only the matching claim may turn its late answer into (one) debt.
    const owed: string[] = [];
    this.ctx.storage.transactionSync(() => {
      const storage = this.ctx.storage.kv;
      const current = storage.get<VerificationPage>(page.key);
      const retired = storage.get<RetiredEpisode>(retiredEpisodeKey(page.key));
      if (current !== undefined) {
        if (current.delivery.kind === 'posting' && current.delivery.token === page.token) {
          if (resolution && delivered) {
            storage.delete(page.key);
          } else {
            storage.put<VerificationPage>(page.key, {
              ...current,
              delivery: delivered
                ? { kind: 'delivered' }
                : { kind: 'pending', at: current.delivery.at },
            });
          }
        } else if (retired?.token === page.token) {
          // A newer episode of the kind owns it now, so the retirement proves nothing.
          storage.delete(retiredEpisodeKey(page.key));
        }
        return;
      }
      if (resolution) return;
      if (retired === undefined || retired.token !== page.token) return;
      storage.delete(retiredEpisodeKey(page.key));
      if (delivered) {
        owed.push(this.enqueueVerificationResolution(retired.kind, retired.slot, retired.message));
      }
    });
    for (const key of owed) await this.attemptVerificationResolution(key);
  }

  private sliceBudget(): { objects: number; bytes: number } {
    const configured = Number(this.env.AUDIT_VERIFY_SLICE_OBJECTS);
    const objects =
      Number.isInteger(configured) && configured > 0 ? configured : VERIFY_SLICE_OBJECTS;
    return { objects, bytes: VERIFY_SLICE_BYTES };
  }

  private async nextPass(): Promise<VerifyPass | null> {
    const daily = await this.ctx.storage.get<VerifyPass>(passKey('daily'));
    if (daily) return daily;
    return (await this.ctx.storage.get<VerifyPass>(passKey('full'))) ?? null;
  }

  private async readSignedCheckpoint(key: string): Promise<CheckpointFile> {
    const file = await readCheckpointFile(this.env.AUDIT_ARCHIVE, key);
    if (!file) throw new CheckpointRejectedError('checkpoint_read', `checkpoint ${key} is missing`);
    if (!(await checkpointSignatureValid(await readPublicKeys(this.env), file))) {
      throw new CheckpointRejectedError('checkpoint_signature', key);
    }
    return file;
  }

  /** The instant the current full-pass deadline counts from; the first cron observes the start. */
  private fullPassWindowStart(now: number): number {
    const storage = this.ctx.storage.kv;
    const since =
      storage.get<number>(FULL_COMPLETED_AT_KEY) ?? storage.get<number>(FULL_BASELINE_AT_KEY);
    if (since !== undefined) return since;
    storage.put(FULL_BASELINE_AT_KEY, now);
    return now;
  }

  /**
   * A new overdue episode makes an owed "the deadline is met" resolution untrue, so it is retired
   * before any retry can post it; the daily cron pages the overdue episode right after. Only the
   * overdue slot is retired, failure slots keep their own debt, and the deadline is read only
   * while that debt exists.
   */
  private retireObsoleteOverdueResolution(now: number): void {
    const key = verificationResolutionKey('full', 'overdue');
    if (this.ctx.storage.kv.get<VerificationPage>(key) === undefined) return;
    if (now - this.fullPassWindowStart(now) <= FULL_PASS_DEADLINE_MS) return;
    this.ctx.storage.kv.delete(key);
  }

  /**
   * Pages the overdue full pass once per episode: the first daily cron after the deadline pages,
   * later ones stay quiet until the episode's page failed to deliver (retried after
   * `PAGE_RETRY_MS`) or a full pass completes and clears it.
   */
  private async pageIfFullPassOverdue(now: number): Promise<void> {
    const storage = this.ctx.storage.kv;
    const since = this.fullPassWindowStart(now);
    if (now - since <= FULL_PASS_DEADLINE_MS) return;
    const days = Math.floor((now - since) / (24 * 60 * 60 * 1000));
    console.error(JSON.stringify({ event: 'audit_relay.full_verification_overdue', days }));
    const stored = storage.get<VerificationPage>(FULL_OVERDUE_KEY);
    // A new deadline episode supersedes the page an earlier completion retired.
    if (stored === undefined) storage.delete(retiredEpisodeKey(FULL_OVERDUE_KEY));
    const episode: VerificationPage = stored ?? {
      message: `audit-relay full chain verification has not completed for ${days} days`,
      delivery: { kind: 'pending', at: null },
    };
    const page = this.reserveVerificationPage(FULL_OVERDUE_KEY, episode);
    if (page !== null) await this.postVerificationPage(page, 'overdue');
  }
}

function claimPage(delivery: PageDelivery): PageAttempt | null {
  const at = Date.now();
  if (delivery.kind === 'delivered' || (delivery.at !== null && at - delivery.at < PAGE_RETRY_MS)) {
    return null;
  }
  return { kind: 'posting', at, token: crypto.randomUUID() };
}

class CheckpointRejectedError extends Error {
  constructor(
    readonly reason: 'checkpoint_read' | 'checkpoint_signature',
    message: string
  ) {
    super(message);
    this.name = 'CheckpointRejectedError';
  }
}

function positionsOf(file: CheckpointFile | null): Record<string, ChainPosition> {
  const positions: Record<string, ChainPosition> = {};
  for (const entry of file?.streams ?? []) {
    positions[entry.stream] = { seq: entry.seq, hash: entry.hash };
  }
  return positions;
}

export function getVerifierDOStub(env: Pick<Env, 'AUDIT_VERIFIER'>): DurableObjectStub<VerifierDO> {
  return env.AUDIT_VERIFIER.get(env.AUDIT_VERIFIER.idFromName('verifier'));
}
