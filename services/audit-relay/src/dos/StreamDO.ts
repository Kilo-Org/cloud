import { DurableObject } from 'cloudflare:workers';
import {
  AUDIT_BATCH_MAX_COMPRESSED_BYTES,
  decodeAuditBatch,
  encodeAuditBatch,
} from '@kilocode/sts-contracts';
import type { AuditBatch, AuditEvent } from '@kilocode/sts-contracts';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { withDORetry } from '@kilocode/worker-utils';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type { Env } from '../env';
import {
  NEXT_STEP_ARCHIVE_UNREADABLE,
  NEXT_STEP_CUSTODY_PRESSURE,
  NEXT_STEP_CUSTODY_RETRY,
  NEXT_STEP_CUSTODY_STOP,
  NEXT_STEP_DEAD_LETTER_BACKUP,
  NEXT_STEP_GAP,
  NEXT_STEP_HOT_COPY,
  NEXT_STEP_HOT_COPY_PARKED,
  NEXT_STEP_RESOLVED,
  PAGE_RETRY_MS,
  pageOperator,
  type RunbookAnchor,
} from '../page';
import {
  ArchiveConflictError,
  archiveObjectKey,
  archiveStreamPrefix,
  readArchivedObject,
  readArchivedObjectBounded,
  writeArchivedBatch,
} from '../relay/archive';
import { ingestAuditEvents } from '../relay/axiom';
import { canonicalJson } from '../relay/canonical';
import { GENESIS_HASH, chainHash } from '../relay/chain';
import { errorName } from '../relay/error-name';
import { secretsFor } from '../secrets';
import { getRegistryDOStub } from './RegistryDO';
import * as backup from './stream/dead-letter-backup';

export type StreamHead = { seq: number; hash: string };

const GAP_RETRY_SECONDS = 30;
const ARCHIVE_RETRY_SECONDS = 60;
/**
 * A gap pages once it has turned away this many batches AND persisted this long. Both must hold:
 * consumer concurrency routinely delivers a burst of later batches before the next one, which
 * reaches the attempt count in seconds, while a single stuck batch retried every 30 s reaches
 * both thresholds together after about 5 minutes, well before its 24 retries (about 12 minutes)
 * send it to the DLQ.
 */
export const GAP_PAGE_ATTEMPTS = 10;
export const GAP_PAGE_AFTER_MS = 5 * 60 * 1000;

/** Owed hot-copy rows one alarm delivers before it re-arms; each is one R2 GET and one POST. */
export const HOT_COPY_ROWS_PER_ALARM = 50;
/**
 * One alarm run stops starting new rows after about this long and re-arms at once, so a long
 * catch-up yields the stream's lock to waiting batches between rows. The row in progress still
 * finishes (archive read, secret, Axiom ingest up to `AXIOM_INGEST_TIMEOUT_MS`, paging), and a
 * rejected row's probe (the next row) runs after it.
 */
export const HOT_COPY_DRAIN_BUDGET_MS = 5_000;
/** Alarm backoff after a failed delivery: 30 s doubling, with jitter, capped at 15 minutes. */
export const HOT_COPY_BACKOFF_BASE_MS = 30_000;
export const HOT_COPY_BACKOFF_CAP_MS = 15 * 60 * 1000;
/** The safety-net alarm a commit arms, for a pending row whose inline ingest never finished. */
export const PENDING_ROW_ALARM_MS = 5 * 60 * 1000;
/**
 * A stream-wide hot-copy failure pages only once it is real: two failed alarm runs in a row, or
 * an owed row older than this. A blip that the next alarm run clears pages nothing.
 */
export const HOT_COPY_PAGE_AFTER_MS = 5 * 60 * 1000;
export const HOT_COPY_PAGE_AFTER_RUNS = 2;
/** A paged failure that still owes a row older than this pages a second time, once. */
export const OWED_ROW_PAGE_AGE_MS = 6 * 60 * 60 * 1000;
/**
 * Hot-copy problem pages (start, age, parked row) of one stream go out at most once per this
 * window. A recovery is logged (`audit_relay.hot_copy_recovered`), never paged: it needs no action.
 */
export const HOT_COPY_PAGE_INTERVAL_MS = 60 * 60 * 1000;
/** A page claim (dead letters, archive conflicts, duplicates) holds for this long per stream. */
export const PAGE_CLAIM_INTERVAL_MS = 60 * 60 * 1000;
/**
 * One gap episode per stream. It opens with the first gap or custody evidence and closes only
 * after this long with no gap or custody pressure: the window starts at the first observation that
 * found none, never at the last bounce, so a brief lull or a partially advancing head cannot
 * settle it. A head that keeps moving while a gap or custody pressure remains is the same episode,
 * so it pages once and resolves once.
 */
export const GAP_EPISODE_SETTLE_MS = 10 * 60 * 1000;
/**
 * Unreadable archive objects page outside the hot-copy cap, but at most once per this window per
 * stream: the first at once, then a summary of the rows found since, so a large backlog of them
 * cannot page every alarm run.
 */
export const UNREADABLE_PAGE_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Out-of-order custody. A valid batch with `fromSeq > head.seq + 1` is stored whole in this
 * object's pending rows and its queue message is acked; the alarm archives it in sequence order
 * once the missing range arrives. One row per `fromSeq` in the object's SQLite-backed store, the
 * same store as the head and the hot-copy rows, capped by rows and by charged bytes (each
 * envelope plus a fixed allowance for its key, range, digest and page overhead). An insert is
 * refused before it happens, and a refused batch takes today's gap path. The row and the
 * counters that enforce the caps are one atomic write, so they cannot disagree after a crash.
 */
export const PENDING_MAX_ROWS = 256;
export const PENDING_MAX_BYTES = 16 * 1024 * 1024;
export const PENDING_ROW_OVERHEAD_BYTES = 256;
/** Custody warns and pages at this share of either cap; the durable window bounds repeats. */
export const PENDING_WARN_PERCENT = 80;
/**
 * A missing sequence pages once it has been missing this long even when no new batch arrives: the
 * admission writes the wake, so a lost batch cannot hide behind quiet traffic.
 */
export const PENDING_MISSING_PAGE_AFTER_MS = 60 * 60 * 1000;
/**
 * Eligible pending rows one alarm archives before it re-arms. Lower than the hot copy's page: a
 * custody row costs an R2 put, a registry call and a storage commit, and the hot copy owes the
 * ingest afterwards.
 */
export const PENDING_ROWS_PER_ALARM = 10;
/** The custody slice stops starting rows after this long and re-arms at once, like a capped page. */
export const PENDING_SLICE_BUDGET_MS = 5_000;
/**
 * The watchdog wake a running alarm keeps while rows are held, so a native alarm retry that
 * exhausts after a kill mid-run cannot strand custody. It is moved earlier by any due custody
 * wake and never delays the hot copy.
 */
export const PENDING_WATCHDOG_MS = 5 * 60 * 1000;
/**
 * Archived objects one custody drain may read in total, shared by every row it proves: a slice
 * that runs out yields with its cursor and re-arms, so no row multiplies the per-wake cap. A
 * coverage that needs more than the remaining budget is continued on the next wake, not guessed.
 */
export const PENDING_OVERLAP_OBJECTS = 8;

const HEAD_KEY = 'head';
const HEAD_ADVANCED_KEY = 'head_advanced_at';
const GAP_KEY = 'gap';
const HOT_STATE_KEY = 'hot_state';
const UNREADABLE_KEY = 'unreadable';
const PAGE_CLAIM_PREFIX = 'page_claim:';
/**
 * The dead-letter page budget of the build before `page_claim:*`: a live stream keeps its hour
 * across the deploy instead of paging again the moment the new key is first written.
 */
const LEGACY_DEAD_LETTER_PAGED_KEY = 'dead_letter_paged_at';
const GAP_EPISODE_KEY = 'gap_episode';
const HOT_COPY_PREFIX = 'hot_copy:';
const PARKED_PREFIX = 'hot_copy_parked:';
const PENDING_STATE_KEY = 'pending_state';
const PENDING_CURSOR_KEY = 'pending_cursor';
const PENDING_COUNTERS_KEY = 'pending_counters';
const PENDING_PREFIX = 'pending:';
/** The pending key is zero-padded to 12 digits, like the archive keys; a larger seq sorts wrong. */
const PENDING_KEY_MAX_SEQ = 999_999_999_999;

/**
 * One held out-of-order batch, keyed `pending:<fromSeq, 12 digits>` so a listing is sequence
 * order: its exact envelope, range, content digest and admission time.
 */
type PendingRow = {
  fromSeq: number;
  toSeq: number;
  stream: string;
  digest: string;
  envelope: Uint8Array;
  admittedAt: number;
};

/** Rows and envelope bytes in the pending store; `charged` adds the per-row allowance. */
type PendingCounters = { rows: number; bytes: number };

/**
 * Custody bookkeeping for one stream: the sequence the head is waiting for, when its gap began,
 * and the held row's independent archive retry. Page state lives in the stream's gap episode,
 * which owns every issue (including the cap warning) once per episode.
 */
type PendingState = {
  stream: string;
  expectedSeq: number;
  since: number;
  retry: PendingRetry | null;
};

type EpisodePage = { message: string; nextStep: string; anchor: RunbookAnchor };

/**
 * One page issue Slack did not accept: when the episode last tried it, the exact text so a retry
 * sends the same, and the sequence the page describes (the missing one, or the stopped row).
 * Issues keep separate attempts, so one failed page never replaces another's deadline or text.
 */
type EpisodeAttempt = { at: number; page: EpisodePage; seq?: number };

/** Undelivered attempts one episode keeps: the fixed issues, plus a stop per stopped row. */
const EPISODE_ATTEMPT_MAX = 8;

/**
 * The stream's open page episode: the first evidence of a gap or custody stall, the last evidence
 * that keeps it open, the pages already delivered, the undelivered attempts by issue, and the
 * furthest turned-away sequence. One record per stream, so a head that advances while pressure
 * remains neither closes the episode nor pages the same issue again; a page Slack did not accept
 * is retried after `PAGE_RETRY_MS`, on its own deadline.
 */
type GapEpisode = {
  stream: string;
  openedAt: number;
  /** When evidence last arrived, kept for diagnostics; the settle window keys off `clearSince`. */
  lastEvidenceAt: number;
  /**
   * The first observation with no gap or custody pressure: the ten gap-free minutes run from here,
   * never from the last bounce, so a brief lull or a partially advancing head cannot settle it.
   * Null while pressure is present.
   */
  clearSince: number | null;
  /** Page issues delivered in this episode; an issue pages at most once per episode. */
  paged: string[];
  /** Undelivered attempts by issue; a delivered issue moves to `paged` instead. */
  attempts: Record<string, EpisodeAttempt>;
  /**
   * The earliest time the missing-sequence issue may post again after Slack rejected it. It
   * survives a text the current stream cannot send (a held row fills the sequence), so a gap that
   * re-exposes later honours the cooldown the issue already served instead of a fresh threshold.
   */
  missingNotBefore: number | null;
  /**
   * The high end of a range this episode turned away past the head: the episode stays open until
   * the archive covers it, so a head that moved part of the way cannot claim recovery.
   */
  blockedToSeq: number;
  /**
   * Present while the settled episode owes its resolution: when it was attempted and the head it
   * reports. A confirmed send deletes the whole episode; renewed pressure clears this through
   * `episodeEvidence`, reopening the same episode.
   */
  closing: { at: number; headSeq: number } | null;
};

/** The episode shape a previous build persisted, with its single undelivered attempt. */
type StoredGapEpisode = Omit<
  GapEpisode,
  'clearSince' | 'attempts' | 'blockedToSeq' | 'missingNotBefore'
> & {
  clearSince?: number | null;
  attempts?: Record<string, EpisodeAttempt>;
  blockedToSeq?: number;
  missingNotBefore?: number | null;
  attempt?: { issue: string; at: number; page: EpisodePage } | null;
};

/**
 * Fills in the fields older builds did not persist. A single stored attempt becomes that issue's
 * attempt, so a rejected page keeps its deadline and exact text across the deploy.
 */
function normalizeEpisode(stored: StoredGapEpisode): GapEpisode {
  const paged = Array.isArray(stored.paged) ? stored.paged : [];
  const attempts = { ...(stored.attempts ?? {}) };
  const legacy = stored.attempt ?? null;
  if (legacy !== null && !paged.includes(legacy.issue)) {
    attempts[legacy.issue] = { at: legacy.at, page: legacy.page };
  }
  return {
    stream: stored.stream,
    openedAt: stored.openedAt,
    lastEvidenceAt: stored.lastEvidenceAt,
    clearSince: stored.clearSince ?? null,
    paged,
    attempts,
    missingNotBefore: stored.missingNotBefore ?? null,
    blockedToSeq: stored.blockedToSeq ?? 0,
    closing: stored.closing ?? null,
  };
}

/** Archive backoff and age belong to the exact held row, not to the moving head. */
type PendingRetry = {
  fromSeq: number;
  digest: string;
  attempts: number;
  since: number;
  notBefore: number;
  reason: string;
};

/** What one pending row's turn in the drain produced. */
type PendingDrain =
  | { kind: 'removed' }
  | { kind: 'progress' }
  | { kind: 'retry'; reason: string }
  | { kind: 'blocked'; reason: string };

/** What one held row's proof advance produced during a drain. */
type ProofStep =
  | { kind: 'remove' }
  | { kind: 'append' }
  | { kind: 'progress' }
  | { kind: 'blocked'; reason: string };

/**
 * Custody-only proof cursor, one per stream and bound to the row it is proving: the row's start
 * and content digest, the fixed locally committed target `{seq, hash}` captured for it, and how
 * far the bounded walk has verified. A slice saves it and re-arms, so a duplicate many objects
 * behind the head is proven over several wakes instead of being retained for ever.
 */
type PendingCursor = {
  stream: string;
  fromSeq: number;
  digest: string;
  anchorSeq: number;
  anchorHash: string;
  nextSeq: number;
  previousHash: string | null;
};

/**
 * Unreadable rows parked since the last unreadable page (`pending`, from `firstSeq` to
 * `lastSeq`), the stream's running `total`, and when that page went out.
 */
type UnreadableWatch = {
  stream: string;
  total: number;
  pending: number;
  firstSeq: number | null;
  lastSeq: number | null;
  lastPageAt: number | null;
};

/**
 * The sequence the stream is waiting for, since when, and how many batches it turned away. A
 * record whose `expectedSeq` is not `head.seq + 1` belongs to a gap that has since closed.
 */
type GapWatch = { expectedSeq: number; since: number; attempts: number; paged: boolean };

/**
 * The page a previous build delivered, as the prior history of the first episode this build
 * records. Only a watch that paged this exact waiting sequence counts: an older gap's page must
 * never suppress this one, and a recorded episode is authoritative on its own.
 */
function legacyGapPrior(
  watch: GapWatch | undefined,
  expectedSeq: number
): { paged: string[]; openedAt: number } | undefined {
  if (watch === undefined || !watch.paged || watch.expectedSeq !== expectedSeq) return undefined;
  return { paged: ['missing_sequence'], openedAt: watch.since };
}

/** One row per archived range, keyed by its `toSeq` so a listing is sequence order. */
function hotCopyKey(toSeq: number): string {
  return `${HOT_COPY_PREFIX}${String(toSeq).padStart(12, '0')}`;
}

/**
 * A row the alarm no longer retries, kept as a record under its own prefix: the archive holds the
 * range, the hot copy never will, and the row blocks nothing.
 */
function parkedKey(toSeq: number): string {
  return `${PARKED_PREFIX}${String(toSeq).padStart(12, '0')}`;
}

/**
 * Which failures can belong to one row rather than to the whole hot copy:
 *
 * - `archive_unreadable` (the row's archive object is missing, does not decode, or no longer
 *   starts at the row's `fromSeq`) is always about that row: it is parked at once and paged
 *   outside the hourly cap, because it means the archive changed under the relay.
 * - `axiom_rejected` (Axiom refused the payload: 400, 413, 422) is about the row only once a
 *   later row is delivered in the same alarm run; then the row is parked. A rejection with no
 *   delivery after it, or two rejections in a row, is a stream-wide failure (a dataset or schema
 *   problem), so the rows stay owed under backoff and paging.
 *
 * Every other reason, `axiom_refused` (any other 4xx, such as a missing dataset) included, is
 * stream-wide.
 */
export type HotCopyFailureReason =
  | 'axiom_rejected'
  | 'axiom_refused'
  | 'axiom_unavailable'
  | 'secrets_denied'
  | 'secrets_unavailable'
  | 'archive_unreadable'
  | 'archive_unavailable';

/**
 * One archived range whose Axiom delivery is owed. `pending` is written in the same storage write
 * as the head advance, before the ingest is attempted; a failure replaces it with the concrete
 * reason. The StreamDO alarm delivers every row from the archive and deletes it. Rows are the
 * archived ranges themselves, so they never overlap. `recordedAt` is when the range was archived
 * and stays fixed, so it measures how long the hot copy has owed it.
 */
export type HotStoreGap = {
  stream: string;
  fromSeq: number;
  toSeq: number;
  reason: 'pending' | HotCopyFailureReason;
  recordedAt: string;
};

/**
 * The hot copy's health for the stream. `failing` is the current stream-wide failure (cleared,
 * with a recovery page if it was paged, once the alarm has delivered every owed row); `attempts`
 * counts failed alarm runs in a row and drives the backoff; `lastPageAt` enforces the page cap
 * across failures.
 */
type HotCopyState = {
  stream: string;
  attempts: number;
  failing: {
    reason: HotCopyFailureReason;
    since: string;
    paged: boolean;
    agePaged: boolean;
  } | null;
  lastPageAt: number | null;
  /** No hot-copy delivery before this time, whatever woke the object. */
  notBefore: number | null;
};

/**
 * One batch's fate. `accepted` means archived; `hotCopy` says whether Axiom has it yet or the
 * alarm owes it. `duplicate` means the batch was already archived and agrees with the archive;
 * `pending` means the batch arrived ahead of a missing range and its exact envelope is now held in
 * this object's custody (or was already held identically), so the message is acked; `retry` asks
 * the queue for another attempt (a gap, or an archive write that failed); `gap_stalled` is a gap
 * retry that also pages, once per gap; `dropped` is an archive conflict that lost the batch
 * entirely; `duplicate_mismatch` is a batch that disagrees with the archive and is paged and acked
 * unused.
 */
export type StreamOutcome =
  | {
      kind: 'accepted';
      stream: string;
      fromSeq: number;
      toSeq: number;
      hash: string;
      archive: 'written' | 'existing';
      hotCopy: 'delivered' | 'owed';
    }
  | { kind: 'duplicate'; stream: string; toSeq: number; headSeq: number }
  | {
      kind: 'pending';
      stream: string;
      fromSeq: number;
      toSeq: number;
      /** The sequence the head is waiting for; this batch fills a later part of the stream. */
      expectedSeq: number;
      /** `existing` is a reoffer of the same range and content, which wrote nothing. */
      held: 'new' | 'existing';
      rows: number;
      bytes: number;
    }
  | {
      kind: 'retry';
      stream: string;
      fromSeq: number;
      reason: 'gap' | 'archive';
      delaySeconds: number;
      /** When the head last advanced (gap only), so a waiting dead letter can tell progress. */
      headAdvancedAt: number | null;
    }
  | { kind: 'dropped'; stream: string; fromSeq: number; reason: 'archive_conflict' }
  | {
      kind: 'gap_stalled';
      stream: string;
      fromSeq: number;
      expectedSeq: number;
      attempts: number;
      stalledMs: number;
      delaySeconds: number;
      headAdvancedAt: number | null;
    }
  | {
      kind: 'duplicate_mismatch';
      stream: string;
      fromSeq: number;
      toSeq: number;
      reason: DuplicateMismatchReason;
    };

/**
 * Why a batch at or below the head disagrees with the archive: `content` differs from the
 * archived events it overlaps, `unaligned` finds no archived object covering its `toSeq`,
 * `corrupt` finds one that does not decode.
 */
export type DuplicateMismatchReason = 'content' | 'unaligned' | 'corrupt';

type Delivery = { kind: 'delivered' } | { kind: 'failed'; reason: HotCopyFailureReason };

/**
 * The single writer for one audit stream: it owns the chain head, the archive object for the
 * batch, and the Axiom ingest, in that order. Queues deliver at least once and in no fixed order,
 * so every step is idempotent by chain hash and replayable by sequence range.
 *
 * The archive is the evidence store: the head advances, and the message is acked, as soon as the
 * object is stored. Axiom is the hot copy and never holds a message: the head and the row that
 * owes the range to Axiom land in one storage write, the batch tries the ingest once, and a
 * failure leaves the row to the alarm, which retries with backoff and pages once per failure.
 *
 * A batch that arrives ahead of a missing range is not pushed back to the queue: it is encoded
 * once and lands in the SQLite-backed store as one `pending:<fromSeq>` row, and the message is
 * acked, so a gap costs neither a retry nor the bytes. The same alarm archives every eligible
 * pending row in sequence order through the ordinary accept path once the missing range closes
 * the gap.
 */
export class StreamDO extends DurableObject<Env> {
  // Serialises batches and alarm runs inside the instance: R2 and fetch awaits open the input
  // gate, so without it two batches could read the same head, or the alarm could re-create a row
  // a batch just delivered. A fresh instance reads storage, so eviction only replays idempotent work.
  private tail: Promise<unknown> = Promise.resolve();
  /**
   * The build before gap episodes kept only the `gap` watch. This instance reads it once, on its
   * first committed head advance: that advance always starts at the sequence a live watch waits for,
   * so the page is either adopted then or there was none, and every later page decision uses the
   * owned episode. Set only after the head write is durable, so an aborted accept retries the check.
   */
  private legacyGapChecked = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A held batch, a dead-letter backup row that still owes its R2 write, or a parked backup row
    // whose page the hourly window held back must keep a wake across eviction: the alarm that
    // would serve it may have been consumed by an unrelated run before this instance was evicted.
    // One read per counter record, on cold initialisation only.
    void ctx.blockConcurrencyWhile(async () => {
      const [pending, retained] = await Promise.all([
        this.ctx.storage.get<PendingCounters>(PENDING_COUNTERS_KEY),
        this.ctx.storage.get<backup.BackupCounters>(backup.DEAD_LETTER_BACKUP_COUNTERS_KEY),
      ]);
      if (
        (pending?.rows || backup.needsWake(retained)) &&
        (await this.ctx.storage.getAlarm()) === null
      ) {
        await this.ctx.storage.setAlarm(Date.now());
      }
    });
  }

  /**
   * Accepts one batch, the RPC shape every relay build already uses: the consumer sends the
   * decoded batch. `custody` is an opt-in capability: only a caller that can handle the
   * `pending` outcome (this deployment's main and DLQ consumers) sets it. An older caller omits
   * it and gets exactly the previous gap outcomes, and an older object ignores the extra argument
   * and answers with an outcome every caller knows, so neither direction of a mixed deployment
   * breaks. A batch that has to be held is re-encoded here with the same capped helper the
   * producer uses, so the stored row is the canonical full batch content.
   */
  acceptBatch(batch: AuditBatch, custody = false): Promise<StreamOutcome> {
    return this.serialised(() => this.applyBatch(batch, custody, false));
  }

  async alarm(): Promise<void> {
    await this.serialised(async () => {
      // Before any archive, page or hot-copy I/O, keep a watchdog wake while rows are held: the
      // alarm that woke this run is already consumed, and a kill mid-run must not depend on the
      // runtime's own retries or on the constructor once those are exhausted. Dead-letter backup
      // rows that still owe their R2 write, or a parked-row page the window held back, keep the
      // same watchdog.
      const retained = await this.ctx.storage.get<backup.BackupCounters>(
        backup.DEAD_LETTER_BACKUP_COUNTERS_KEY
      );
      if ((await this.pendingHeld()) || backup.needsWake(retained)) {
        await this.armAt(Date.now() + PENDING_WATCHDOG_MS);
      }

      // Archive work first: custody is the evidence path. Each lane returns (or persists) its own
      // next attempt, and the one wake is the earliest of them plus the watchdog: a wake for one
      // lane never retries the other ahead of its deadline.
      try {
        const pending = await this.drainPending();
        await this.drainHotCopy();
        // After both lanes: a wake that drained the last held row may have ended the episode, and
        // one that left pressure must not page or resolve it.
        const episode = await this.settleGapEpisode();
        const hot = await this.ctx.storage.get<HotCopyState>(HOT_STATE_KEY);
        const dues: number[] = [];
        if (pending !== null) dues.push(pending);
        if (episode !== null) dues.push(episode);
        if (hot?.notBefore != null) dues.push(hot.notBefore);
        if (await this.pendingHeld()) dues.push(Date.now() + PENDING_WATCHDOG_MS);
        if (dues.length > 0) await this.armAt(Math.min(...dues));
      } finally {
        // The backup lane is retention only and runs after the archive lanes even when one of
        // them threw, so a stuck stream never holds a dead letter's bytes back from R2. It only
        // ever moves the one wake earlier. Only `retainDeadLetter` changes its counters, and that
        // is serialised with this run, so the counters read above are still current.
        const due = await backup.drain(this.backupContext(), retained);
        if (due !== null) await this.armAt(due);
      }
    });
  }

  /**
   * Claims this stream's hourly page slot for one kind, so a burst of the same problem (a dead
   * letter, an archive conflict, a duplicate storm) pages once instead of once per message. A
   * stream that paged a dead letter just before the deploy keeps that hour: the legacy timestamp is
   * the budget until the first claim under the current key is written.
   */
  async claimOperatorPage(kind: string, now: number = Date.now()): Promise<boolean> {
    const key = `${PAGE_CLAIM_PREFIX}${kind}`;
    const current = await this.ctx.storage.get<number>(key);
    const last =
      current ??
      (kind === 'dead_letter'
        ? await this.ctx.storage.get<number>(LEGACY_DEAD_LETTER_PAGED_KEY)
        : undefined);
    if (last !== undefined && now - last < PAGE_CLAIM_INTERVAL_MS) return false;
    await this.ctx.storage.put(key, now);
    return true;
  }

  /**
   * Takes the exact bytes of a dead letter whose R2 write failed into this object's backup
   * custody, with its wake, before answering `held` (src/dos/stream/dead-letter-backup.ts). It
   * never touches the head, pending custody or the hot copy.
   */
  retainDeadLetter(input: backup.DeadLetterBackupInput): Promise<backup.DeadLetterBackupReceipt> {
    return this.serialised(() => backup.retain(this.backupContext(), input));
  }

  private backupContext(): backup.BackupContext {
    return {
      storage: this.ctx.storage,
      bucket: this.env.AUDIT_ARCHIVE,
      ownsStream: name => this.ownsStream(name),
      page: async text => {
        await pageOperator(this.env, text, NEXT_STEP_DEAD_LETTER_BACKUP, {
          anchor: 'dead-letter-backup-custody',
          ctx: this.ctx,
        });
      },
      backoffMs,
    };
  }

  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async readGapEpisode(): Promise<GapEpisode | null> {
    const stored = await this.ctx.storage.get<StoredGapEpisode>(GAP_EPISODE_KEY);
    return stored === undefined ? null : normalizeEpisode(stored);
  }

  /**
   * One gap or custody observation: it opens the episode on the first evidence and keeps it open
   * on every later one. The open time never moves, so an hour of intermittent gaps is one episode
   * and the missing-sequence age is measured from the first evidence. Pressure restarts the
   * gap-free window and raises the blocked high-water mark.
   */
  private episodeEvidence(
    stored: GapEpisode | null,
    stream: string,
    now: number,
    blockedToSeq = 0,
    prior?: { paged: string[]; openedAt: number }
  ): GapEpisode {
    // New evidence reopens a settled episode: an owed or delivered resolution no longer describes
    // the stream, so it is dropped and the same episode stays open.
    if (stored) {
      return {
        ...stored,
        lastEvidenceAt: now,
        clearSince: null,
        closing: null,
        blockedToSeq: Math.max(stored.blockedToSeq, blockedToSeq),
      };
    }
    return {
      stream,
      openedAt: prior?.openedAt ?? now,
      lastEvidenceAt: now,
      clearSince: null,
      paged: prior?.paged ?? [],
      attempts: {},
      missingNotBefore: null,
      blockedToSeq,
      closing: null,
    };
  }

  /** When the episode next needs a wake: an owed page retry or its own settle deadline. */
  private episodeDue(episode: GapEpisode): number {
    if (episode.closing !== null) return episode.closing.at + PAGE_RETRY_MS;
    const dues = Object.values(episode.attempts).map(attempt => attempt.at + PAGE_RETRY_MS);
    if (episode.clearSince !== null) dues.push(episode.clearSince + GAP_EPISODE_SETTLE_MS);
    return dues.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...dues);
  }

  /** The deadline of the missing-sequence page: its own retry, else the episode's age threshold. */
  private missingPageDue(episode: GapEpisode, state: PendingState): number {
    const attempt = episode.attempts['missing_sequence'];
    if (attempt !== undefined && attempt.seq === state.expectedSeq) {
      return attempt.at + PAGE_RETRY_MS;
    }
    // A suppressed issue keeps the cooldown it already served: a fresh age threshold would post
    // the moment a held row drains and re-exposes the gap, inside the original five minutes.
    if (episode.missingNotBefore !== null) return episode.missingNotBefore;
    return Math.min(episode.openedAt, state.since) + PENDING_MISSING_PAGE_AFTER_MS;
  }

  /**
   * Keeps an undelivered missing-sequence page on its own deadline when the head moves past it.
   * The stored text would name a sequence the archive now has, but the issue is still the same one:
   * the retry keeps its five-minute cooldown and describes what the stream waits for now, so it is
   * neither dropped to a fresh threshold nor sent early as a stale resend. An attempt from a
   * previous build carries no bound sequence, so it keeps its text.
   */
  private retargetMissingPage(episode: GapEpisode, seq: number, page: EpisodePage): GapEpisode {
    const attempt = episode.attempts['missing_sequence'];
    if (attempt === undefined || attempt.seq === undefined || attempt.seq === seq) return episode;
    return {
      ...episode,
      attempts: { ...episode.attempts, missing_sequence: { at: attempt.at, page, seq } },
    };
  }

  /**
   * The episode the previous build never wrote: the delivered page of a live `gap` watch. It is
   * adopted only while no episode exists, so a recorded episode stays authoritative. `blockedToSeq`
   * stays 0 because the watch holds no range evidence: the resolution still waits for the stream to
   * show no held row and no waiting gap, instead of assuming unknown ranges were archived.
   */
  private async legacyGapEpisode(stream: string, watch: GapWatch): Promise<GapEpisode | null> {
    if ((await this.readGapEpisode()) !== null) return null;
    return {
      stream,
      openedAt: watch.since,
      lastEvidenceAt: Date.now(),
      clearSince: null,
      paged: ['missing_sequence'],
      attempts: {},
      missingNotBefore: null,
      blockedToSeq: 0,
      closing: null,
    };
  }

  /**
   * Sends one issue's page for the episode, at most once per episode: an issue already delivered
   * is never repeated while the episode stays open, and one Slack did not accept is retried no
   * sooner than `PAGE_RETRY_MS`, so a broken webhook cannot page from every wake. The attempt is
   * persisted per issue, so another issue's failure neither replaces its text nor its deadline.
   */
  private async pageEpisode(
    episode: GapEpisode,
    issue: string,
    page: EpisodePage,
    seq?: number
  ): Promise<GapEpisode> {
    const now = Date.now();
    if (episode.paged.includes(issue)) return episode;
    const attempt = episode.attempts[issue];
    if (attempt !== undefined && now - attempt.at < PAGE_RETRY_MS) {
      // The observation that led here still counts: persist it so the settle deadline moves on.
      await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, episode);
      return episode;
    }
    const attemptedPage = attempt && attempt.seq === seq ? attempt.page : page;
    const delivered = await pageOperator(this.env, attemptedPage.message, attemptedPage.nextStep, {
      anchor: attemptedPage.anchor,
      ctx: this.ctx,
    });
    const attempts = { ...episode.attempts };
    if (delivered) delete attempts[issue];
    else attempts[issue] = { at: now, page: attemptedPage, ...(seq === undefined ? {} : { seq }) };
    const next: GapEpisode = {
      ...episode,
      attempts: capAttempts(attempts),
      paged: delivered ? [...episode.paged, issue] : episode.paged,
      // The missing issue's cooldown follows its own send, not the presence of its text: a
      // delivered page clears it with the attempt, and a rejected one keeps it for a retry whose
      // text a later drain may have to retarget.
      missingNotBefore:
        issue === 'missing_sequence'
          ? delivered
            ? null
            : now + PAGE_RETRY_MS
          : episode.missingNotBefore,
    };
    await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, next);
    // An undelivered page gets its own wake: the episode would otherwise wait for the settle wake
    // or for the same problem to recur before trying again.
    if (!delivered) await this.armAt(now + PAGE_RETRY_MS);
    return next;
  }

  /**
   * True while the stream still waits for a sequence, holds custody, or has not archived a range
   * it already turned away: a stale gap record (the head has moved past it) is not pressure, but a
   * head that only moved part of the way to `blockedToSeq` is not clear either.
   */
  private async gapPressure(episode: GapEpisode): Promise<boolean> {
    if (await this.pendingHeld()) return true;
    const [watch, head] = await Promise.all([
      this.ctx.storage.get<GapWatch>(GAP_KEY),
      this.readHead(),
    ]);
    if (watch !== undefined && watch.expectedSeq === head.seq + 1) return true;
    return episode.blockedToSeq > head.seq;
  }

  /**
   * The missing-sequence page as the stream stands after the drain: the sequence the head waits for
   * and what keeps it missing, or null when no range is missing. A held row the head waits for is
   * about to be archived, so a page about it would be a stale resend; a range the episode already
   * turned away past the head is still evidence even when the watch names the preceding sequence.
   */
  private async missingPageEvidence(
    episode: GapEpisode
  ): Promise<{ seq: number; page: EpisodePage } | null> {
    const [head, counters, lowest, state] = await Promise.all([
      this.readHead(),
      this.readPendingCounters(),
      this.lowestPending(),
      this.readPendingState(episode.stream),
    ]);
    const seq = head.seq + 1;
    if (lowest !== null && lowest.row.fromSeq <= seq) return null;
    if (lowest !== null) {
      const now = Date.now();
      const missingSince =
        state.since === 0 ? episode.openedAt : Math.min(episode.openedAt, state.since);
      return {
        seq,
        page: custodyMissingPage(
          episode.stream,
          seq,
          missingSince,
          now,
          counters,
          lowest.row.fromSeq
        ),
      };
    }
    const watch = await this.ctx.storage.get<GapWatch>(GAP_KEY);
    if (watch !== undefined && watch.expectedSeq === seq) {
      return {
        seq,
        page: stalledGapPage(episode.stream, seq, Date.now() - watch.since, watch.attempts),
      };
    }
    if (episode.blockedToSeq > head.seq) {
      return { seq, page: turnedAwayMissingPage(episode.stream, seq, episode.blockedToSeq) };
    }
    return null;
  }

  /**
   * Moves an undelivered missing-sequence page onto the sequence the post-drain stream waits for,
   * or holds it back once nothing is missing. The attempt keeps its stored time, so a drain that
   * moved the head neither resets the cooldown to a fresh threshold nor spends it early on text
   * about a sequence the archive now has. A held row that fills the sequence makes the text stale,
   * but the issue keeps the cooldown it already served in `missingNotBefore`; when that row drains
   * and re-exposes a gap, the page is rebuilt for the new sequence at that same deadline.
   */
  private async alignMissingPage(episode: GapEpisode): Promise<GapEpisode> {
    const retired = retireCoveredMissingPage(episode);
    if (retired !== episode) return retired;
    const attempt = episode.attempts['missing_sequence'];
    // The issue's own cooldown, from a live attempt or from the record kept while its text was
    // ineligible; without either there is nothing to honour.
    let owedAt: number | null = attempt?.at ?? null;
    if (owedAt === null && episode.missingNotBefore !== null) {
      owedAt = episode.missingNotBefore - PAGE_RETRY_MS;
    }
    if (owedAt === null) return episode;
    const evidence = await this.missingPageEvidence(episode);
    if (evidence === null) {
      if (attempt === undefined) return episode;
      // The head waits for a row that is already held: the text no longer describes a gap, but
      // its rate limit belongs to the issue, not to the text. Keeping it here (instead of an
      // attempt) also keeps an expired deadline out of the episode's next wake.
      const attempts = { ...episode.attempts };
      delete attempts['missing_sequence'];
      return { ...episode, attempts, missingNotBefore: attempt.at + PAGE_RETRY_MS };
    }
    if (attempt !== undefined) {
      return this.retargetMissingPage(episode, evidence.seq, evidence.page);
    }
    // The held row drained and the gap is back: rebuild the page for the sequence the stream waits
    // for now, at the deadline the issue already served.
    return this.retargetMissingPage(
      {
        ...episode,
        attempts: {
          ...episode.attempts,
          missing_sequence: { at: owedAt, page: evidence.page, seq: evidence.seq },
        },
      },
      evidence.seq,
      evidence.page
    );
  }

  /**
   * Retries every undelivered page whose problem is still present, each at its own deadline and
   * with its exact text, and drops the ones whose problem is gone so a recovered stream never gets
   * a stale action. Returns the earliest retry still owed, or null.
   */
  private async retryOwedPages(episode: GapEpisode): Promise<number | null> {
    const now = Date.now();
    const aligned = await this.alignMissingPage(episode);
    const attempts: Record<string, EpisodeAttempt> = {};
    for (const [issue, attempt] of Object.entries(aligned.attempts)) {
      // The missing page was just aligned to the post-drain sequence, so it is owed exactly while
      // that evidence exists; every other issue checks whether its own problem is still there.
      if (issue === 'missing_sequence' || (await this.pageStillOwed(aligned, issue))) {
        attempts[issue] = attempt;
      }
    }
    const dropped = Object.keys(attempts).length !== Object.keys(aligned.attempts).length;
    const current: GapEpisode = dropped ? { ...aligned, attempts: capAttempts(attempts) } : aligned;
    // The aligned text and its kept deadline are durable before any send, so a crash in the middle
    // of a retry resends the record it would have sent, not the stale one it replaced.
    if (current !== episode) await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, current);
    let next: GapEpisode = current;
    let due: number | null = null;
    for (const [issue, attempt] of Object.entries(current.attempts)) {
      const retryAt = attempt.at + PAGE_RETRY_MS;
      if (now < retryAt) {
        due = due === null ? retryAt : Math.min(due, retryAt);
        continue;
      }
      next = await this.pageEpisode(next, issue, attempt.page, attempt.seq);
      const retried = next.attempts[issue];
      if (retried !== undefined) {
        const at = retried.at + PAGE_RETRY_MS;
        due = due === null ? at : Math.min(due, at);
      }
    }
    return due;
  }

  /**
   * True while the problem one undelivered page describes is still present. The missing-sequence
   * issue is decided by `alignMissingPage`, which retargets it instead of dropping it.
   */
  private async pageStillOwed(episode: GapEpisode, issue: string): Promise<boolean> {
    if (issue === 'custody_pressure') {
      // The missing page is the stronger action: while it is delivered or still owed (including a
      // cooldown it is holding until its text fits again), the cap warning neither pages nor
      // retries, so the two issues never race for the operator.
      if (missingPageOutstanding(episode)) {
        return false;
      }
      return pressurePercent(await this.readPendingCounters()) >= PENDING_WARN_PERCENT;
    }
    if (issue === 'custody_retry') {
      const retry = (await this.readPendingState(episode.stream)).retry;
      if (retry === null) return false;
      const attempt = episode.attempts[issue];
      return attempt?.seq === undefined || attempt.seq === retry.fromSeq;
    }
    if (issue.startsWith(CUSTODY_STOP_ISSUE_PREFIX)) {
      const fromSeq = Number(issue.slice(CUSTODY_STOP_ISSUE_PREFIX.length).split(':')[0]);
      return Number.isSafeInteger(fromSeq) && (await this.pendingRow(fromSeq)) !== null;
    }
    return false;
  }

  /**
   * Closes the episode once it has had `GAP_EPISODE_SETTLE_MS` with no gap or custody pressure:
   * the window starts at the first observation that found none, so a brief lull or a partially
   * advancing head cannot settle it. A paged episode pages one resolution and keeps the owed state
   * in `closing` until Slack confirms it, so a webhook outage cannot lose it; the same episode
   * reopens when pressure returns. An undelivered page whose problem cleared is dropped, never
   * sent late. Returns the next wake the episode needs, or null when it is closed or owes none.
   */
  private async settleGapEpisode(): Promise<number | null> {
    const episode = await this.readGapEpisode();
    if (episode === null) return null;
    const now = Date.now();
    if (await this.gapPressure(episode)) {
      // Pressure keeps the episode open while rows are held, so no settle wake is owed: only an
      // undelivered page that still describes the problem is retried, at its own deadline.
      const open: GapEpisode =
        episode.clearSince === null ? episode : { ...episode, clearSince: null };
      if (open !== episode) await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, open);
      return this.retryOwedPages(open);
    }
    if (episode.closing !== null) {
      // A resolution is owed: retry the exact text at its own deadline, and delete only on send.
      const retryAt = episode.closing.at + PAGE_RETRY_MS;
      if (now < retryAt) return retryAt;
      const delivered = await this.pageResolution(episode, episode.closing.headSeq);
      if (delivered) {
        await this.ctx.storage.delete(GAP_EPISODE_KEY);
        return null;
      }
      await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, {
        ...episode,
        closing: { at: now, headSeq: episode.closing.headSeq },
      });
      return now + PAGE_RETRY_MS;
    }
    if (episode.clearSince === null) {
      // First observation with no pressure: the gap-free window starts now, and a page Slack did
      // not accept is dropped because its gap is over, including the cooldown it was keeping.
      const cleared: GapEpisode = {
        ...episode,
        clearSince: now,
        attempts: {},
        missingNotBefore: null,
      };
      await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, cleared);
      return now + GAP_EPISODE_SETTLE_MS;
    }
    const settledAt = episode.clearSince + GAP_EPISODE_SETTLE_MS;
    if (now < settledAt) return settledAt;
    if (episode.paged.length === 0) {
      // Nothing was ever paged: close the episode silently so a later gap starts a fresh one
      // instead of inheriting this record's page history.
      await this.ctx.storage.delete(GAP_EPISODE_KEY);
      return null;
    }
    const head = await this.readHead();
    // The owed resolution is durable before the send: a crash or a rejected page retries the same
    // text, and only a confirmed send deletes the episode.
    await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, {
      ...episode,
      closing: { at: now, headSeq: head.seq },
    });
    if (await this.pageResolution(episode, head.seq)) {
      await this.ctx.storage.delete(GAP_EPISODE_KEY);
      return null;
    }
    return now + PAGE_RETRY_MS;
  }

  /** The episode's one resolution page; the text is fixed by its open time and settled head. */
  private pageResolution(episode: GapEpisode, headSeq: number): Promise<boolean> {
    return pageOperator(
      this.env,
      `audit stream ${episode.stream}: the gap/custody episode opened at ${new Date(episode.openedAt).toISOString()} is over; the head is at seq ${headSeq}, no row is held and no known gap remains`,
      NEXT_STEP_RESOLVED,
      { anchor: 'on-call-runbook-resolution', ctx: this.ctx }
    );
  }

  private async applyBatch(
    batch: AuditBatch,
    custody: boolean,
    fromCustody: boolean
  ): Promise<StreamOutcome> {
    const head = await this.readHead();
    if (batch.toSeq <= head.seq) return this.checkDuplicate(batch, head);
    if (batch.fromSeq > head.seq + 1) {
      // Custody is a caller capability. The internal drain never admits a new row either: it
      // only removes rows that are already held.
      return custody && !fromCustody ? this.holdBatch(batch, head) : this.gapRetry(batch, head);
    }

    const fromSeq = Math.max(batch.fromSeq, head.seq + 1);
    const trimmed: AuditBatch =
      fromSeq === batch.fromSeq
        ? batch
        : { ...batch, fromSeq, events: batch.events.slice(fromSeq - batch.fromSeq) };
    const hash = await chainHash(head.hash, trimmed);

    let archive: 'written' | 'existing';
    try {
      archive = await writeArchivedBatch(
        this.env.AUDIT_ARCHIVE,
        { batch: trimmed, prevHash: head.hash, hash },
        fromCustody
      );
    } catch (error) {
      if (error instanceof ArchiveConflictError) {
        return { kind: 'dropped', stream: trimmed.stream, fromSeq, reason: 'archive_conflict' };
      }
      console.error(
        JSON.stringify({
          event: 'audit_relay.archive_failed',
          stream: trimmed.stream,
          fromSeq,
          error: errorName(error),
        })
      );
      return {
        kind: 'retry',
        stream: trimmed.stream,
        fromSeq,
        reason: 'archive',
        delaySeconds: ARCHIVE_RETRY_SECONDS,
        headAdvancedAt: null,
      };
    }

    await this.recordHead(trimmed.stream, trimmed.toSeq, hash);

    const owed: HotStoreGap = {
      stream: trimmed.stream,
      fromSeq,
      toSeq: trimmed.toSeq,
      reason: 'pending',
      recordedAt: new Date().toISOString(),
    };
    const [alarm, state] = await Promise.all([
      this.ctx.storage.getAlarm(),
      this.readHotState(trimmed.stream),
    ]);
    // The previous build paged this gap but never wrote an episode. This advance covers the
    // sequence a live watch waits for, so its delivered history is adopted here, in the same write
    // as the head, before a later gap observation can overwrite it: the operator still gets the one
    // resolution. The watch is read once per instance, and only because the first advance settles it.
    let adopted: GapEpisode | null = null;
    if (!this.legacyGapChecked) {
      const gapWatch = await this.ctx.storage.get<GapWatch>(GAP_KEY);
      if (gapWatch !== undefined && gapWatch.paged && gapWatch.expectedSeq === head.seq + 1) {
        adopted = await this.legacyGapEpisode(trimmed.stream, gapWatch);
      }
    }
    // One atomic write (no await between the calls): the head, the row that owes the range to
    // Axiom, and, when nothing is scheduled, the alarm that delivers the row if this instance
    // dies before the ingest below finishes.
    const commit: Promise<unknown>[] = [
      this.ctx.storage.put<StreamHead | HotStoreGap | number>({
        [HEAD_KEY]: { seq: trimmed.toSeq, hash },
        [HEAD_ADVANCED_KEY]: Date.now(),
        [hotCopyKey(trimmed.toSeq)]: owed,
      }),
    ];
    if (adopted !== null) commit.push(this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, adopted));
    const safetyAt = Date.now() + PENDING_ROW_ALARM_MS;
    // A custody gap alarm an hour out must not postpone the hot copy's crash-recovery wake, so
    // the five-minute safety wake also replaces a later existing alarm in this same commit.
    if (alarm === null || alarm > safetyAt) commit.push(this.ctx.storage.setAlarm(safetyAt));
    await Promise.all(commit);
    this.legacyGapChecked = true;

    // The head just moved: a held row that is now eligible must be archived by the alarm. A
    // drain does not re-arm here: its loop decides the next wake, so the row it is working on
    // cannot defeat the retry backoff or a stopped stream.
    if (!fromCustody && (await this.pendingEligible({ seq: trimmed.toSeq, hash }))) {
      await this.armAt(Date.now());
    }

    // While the whole hot copy is failing, a batch leaves its row to the alarm's backoff instead
    // of adding one more doomed call per batch. A custody drain never ingests inline: its rows are
    // owed to the hot-copy slice, so a custody slice stays bounded to archive work.
    let hotCopy: 'delivered' | 'owed' = 'owed';
    if (!fromCustody && !state.failing) {
      const delivery = await this.deliverRow(owed, trimmed.events);
      if (delivery.kind === 'delivered') hotCopy = 'delivered';
      else await this.noteFailure(state, delivery.reason, false, owed);
    }
    return {
      kind: 'accepted',
      stream: trimmed.stream,
      fromSeq,
      toSeq: trimmed.toSeq,
      hash,
      archive,
      hotCopy,
    };
  }

  /**
   * Retries a batch past a gap. Once the same gap has turned away enough batches for long enough,
   * the stream's page episode delivers its missing-sequence page, at most once per episode: a gap
   * that re-forms while pressure remains (a moving head) is the same episode and pages nothing.
   */
  private async gapRetry(batch: AuditBatch, head: StreamHead): Promise<StreamOutcome> {
    const expectedSeq = head.seq + 1;
    const now = Date.now();
    const [stored, headAdvancedAt, episode] = await Promise.all([
      this.ctx.storage.get<GapWatch>(GAP_KEY),
      this.ctx.storage.get<number>(HEAD_ADVANCED_KEY),
      this.readGapEpisode(),
    ]);
    const watch: GapWatch =
      stored?.expectedSeq === expectedSeq
        ? { ...stored, attempts: stored.attempts + 1 }
        : { expectedSeq, since: now, attempts: 1, paged: false };
    const stalledMs = now - watch.since;
    const stalled =
      !watch.paged && watch.attempts >= GAP_PAGE_ATTEMPTS && stalledMs >= GAP_PAGE_AFTER_MS;
    // Even a range outside custody's key width remains evidence until the archive covers it.
    const blockedToSeq = batch.toSeq;
    // A gap watch that paged under the previous build is prior history for the first episode this
    // build records: this is still the same gap, so it must not page a second time.
    const prior = episode === null ? legacyGapPrior(stored, expectedSeq) : undefined;
    // One atomic write (no await between the calls): the gap watch and the episode it evidences.
    let nextEpisode = retireCoveredMissingPage(
      this.episodeEvidence(episode, batch.stream, now, blockedToSeq, prior)
    );
    const page = pressureCoversMissing(nextEpisode)
      ? null
      : stalledGapPage(batch.stream, expectedSeq, stalledMs, watch.attempts);
    if (page !== null) nextEpisode = this.retargetMissingPage(nextEpisode, expectedSeq, page);
    // `paged` is written before the send, so a crash in between leaves the gap marked paged with no
    // delivered page and no attempt, and no wake. The episode is the authority for this build: while
    // it holds neither, the page is still owed. A watch carried over from the previous build is
    // history only until a new episode exists, so an existing pageless episode proves the
    // interrupted checkpoint and the page is tried again. An issue holding its cooldown is not that
    // checkpoint: its last post was rejected, so another page must wait for the deadline it served.
    const checkpoint =
      !stalled &&
      watch.paged &&
      episode !== null &&
      !episode.paged.includes('missing_sequence') &&
      episode.attempts['missing_sequence'] === undefined &&
      episode.missingNotBefore === null;
    await Promise.all([
      this.ctx.storage.put<GapWatch>(GAP_KEY, { ...watch, paged: watch.paged || stalled }),
      this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, nextEpisode),
    ]);
    await this.armAt(this.episodeDue(nextEpisode));
    if (page !== null && (stalled || checkpoint)) {
      await this.pageEpisode(nextEpisode, 'missing_sequence', page, expectedSeq);
    }
    if (stalled) {
      return {
        kind: 'gap_stalled',
        stream: batch.stream,
        fromSeq: batch.fromSeq,
        expectedSeq,
        attempts: watch.attempts,
        stalledMs,
        delaySeconds: GAP_RETRY_SECONDS,
        headAdvancedAt: headAdvancedAt ?? null,
      };
    }
    return {
      kind: 'retry',
      stream: batch.stream,
      fromSeq: batch.fromSeq,
      reason: 'gap',
      delaySeconds: GAP_RETRY_SECONDS,
      headAdvancedAt: headAdvancedAt ?? null,
    };
  }

  /**
   * Holds a valid out-of-order batch until the missing range arrives. The batch is encoded once,
   * and its range and a digest of its canonical content become one pending row; the alarm is armed
   * before this call returns, so the caller acks only after durable storage plus a durable wake.
   * A reoffer of the same range and content writes nothing. Anything that cannot be held (an
   * encode failure, either cap, a different batch for the same key, a storage failure) takes
   * today's gap path: the message retries and finally dead-letters, and is never skipped.
   */
  private async holdBatch(batch: AuditBatch, head: StreamHead): Promise<StreamOutcome> {
    // The zero-padded key is 12 digits, so a larger sequence would break the drain's key order.
    // Such a batch keeps today's gap retry instead of being held under a misleading key.
    if (batch.fromSeq > PENDING_KEY_MAX_SEQ || batch.toSeq > PENDING_KEY_MAX_SEQ) {
      return this.gapRetry(batch, head);
    }
    const stream = batch.stream;
    // Custody only: the object must be the namespace's stable id for this stream (the same
    // `idFromName` the stub helper uses), so a mis-routed call is refused without a network call
    // and the check survives restarts and ids that carry no name.
    if (!this.ownsStream(stream)) return this.gapRetry(batch, head);
    const expectedSeq = head.seq + 1;
    try {
      // The stored row is the canonical full batch: the same capped encoder the producer uses, so
      // a row can never exceed the queue limits, and a re-encode that fails takes today's retry.
      const envelope = await encodeAuditBatch(batch);
      const digest = await sha256Hex(canonicalJson(batch));
      const existing = await this.pendingRow(batch.fromSeq);
      if (existing) {
        // A tampered or foreign row is never acknowledged: the bytes must be a byte view and
        // within the envelope cap, and the stored range must be the incoming one.
        if (
          !(existing.envelope instanceof Uint8Array) ||
          existing.envelope.byteLength > AUDIT_BATCH_MAX_COMPRESSED_BYTES
        ) {
          return this.gapRetry(batch, head);
        }
        // The stored metadata is not enough: a row whose bytes no longer decode to the same
        // canonical content is never acknowledged as the same batch.
        let storedDigest: string | null = null;
        try {
          storedDigest = await sha256Hex(canonicalJson(await decodeAuditBatch(existing.envelope)));
        } catch {
          storedDigest = null;
        }
        if (
          existing.fromSeq !== batch.fromSeq ||
          existing.stream !== stream ||
          existing.toSeq !== batch.toSeq ||
          existing.digest !== digest ||
          storedDigest !== digest
        ) {
          console.error(
            JSON.stringify({
              event: 'audit_relay.pending_conflict',
              stream,
              fromSeq: batch.fromSeq,
              toSeq: batch.toSeq,
            })
          );
          return this.gapRetry(batch, head);
        }
        const state = await this.readPendingState(stream);
        const counters = await this.readPendingCounters();
        // An exact reoffer writes nothing but the wake it needs: the row is already durable and
        // the episode holds the same evidence, so refreshing it here would only re-arm a settle.
        const episode = await this.readGapEpisode();
        await this.armAt(this.pendingDue(state, await this.pendingEligible(head), episode));
        console.log(
          JSON.stringify({
            event: 'audit_relay.pending_reoffer',
            stream,
            fromSeq: batch.fromSeq,
            toSeq: batch.toSeq,
            rows: counters.rows,
            bytes: chargedBytes(counters),
          })
        );
        return {
          kind: 'pending',
          stream,
          fromSeq: batch.fromSeq,
          toSeq: batch.toSeq,
          expectedSeq,
          held: 'existing',
          rows: counters.rows,
          bytes: chargedBytes(counters),
        };
      }

      const before = await this.readPendingCounters();
      if (!pendingHasRoom(before, envelope.byteLength)) {
        console.error(
          JSON.stringify({
            event: 'audit_relay.pending_full',
            stream,
            fromSeq: batch.fromSeq,
            toSeq: batch.toSeq,
            rows: before.rows,
            bytes: chargedBytes(before),
          })
        );
        return this.gapRetry(batch, head);
      }

      const now = Date.now();
      const after: PendingCounters = {
        rows: before.rows + 1,
        bytes: before.bytes + envelope.byteLength,
      };
      const stored = await this.readPendingState(stream);
      const state = this.pendingStateFor(stored, stream, head, now);
      const row: PendingRow = {
        stream,
        fromSeq: batch.fromSeq,
        toSeq: batch.toSeq,
        digest,
        envelope,
        admittedAt: now,
      };
      // A gap the previous build already paged is history this build must not page again: the first
      // episode it records for the same waiting sequence carries that page.
      const storedEpisode = await this.readGapEpisode();
      const prior =
        storedEpisode === null
          ? legacyGapPrior(await this.ctx.storage.get<GapWatch>(GAP_KEY), expectedSeq)
          : undefined;
      const episode = retireCoveredMissingPage(
        this.episodeEvidence(storedEpisode, stream, now, 0, prior)
      );
      // One atomic write (no await between the calls): the exact row, the counters that cap it,
      // the gap state with its cap window, and the episode the hold evidences. No crash can leave
      // a row the caps do not count, or custody pressure the episode does not know about.
      await Promise.all([
        this.ctx.storage.put<PendingRow>(pendingKey(batch.fromSeq), row),
        this.ctx.storage.put<PendingCounters>(PENDING_COUNTERS_KEY, after),
        this.ctx.storage.put<PendingState>(PENDING_STATE_KEY, state),
        this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, episode),
      ]);
      await this.armAt(this.pendingDue(state, await this.pendingEligible(head), episode));
      if (pressurePercent(after) >= PENDING_WARN_PERCENT) {
        await this.pageCustodyPressure(episode, after);
      }
      return {
        kind: 'pending',
        stream,
        fromSeq: batch.fromSeq,
        toSeq: batch.toSeq,
        expectedSeq,
        held: 'new',
        rows: after.rows,
        bytes: chargedBytes(after),
      };
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.pending_store_failed',
          stream,
          fromSeq: batch.fromSeq,
          error: errorName(error),
        })
      );
      return this.gapRetry(batch, head);
    }
  }

  /**
   * Archives eligible pending rows, oldest first, through the ordinary accept path. Returns the
   * next wake custody needs, or null when it has nothing left or has stopped on an integrity
   * failure: the bytes stay, the head stays, and only new evidence or an operator unblocks it. A
   * row is deleted only after its whole content was archived by an `accepted` outcome or matched
   * the archive as a `duplicate`; never on a conflict.
   */
  private async drainPending(): Promise<number | null> {
    const pick = await this.lowestPending();
    if (pick === null) {
      await this.clearPendingState();
      return null;
    }
    if (pick.key !== pendingKey(pick.row.fromSeq)) {
      await this.pagePendingStop(pick.row, 'unaligned');
      return null;
    }
    let row: PendingRow | null = pick.row;
    let head = await this.readHead();
    const stored = await this.readPendingState(row.stream);
    let state = this.pendingStateFor(stored, row.stream, head, Date.now());
    if (state.expectedSeq !== stored.expectedSeq) {
      // A reset window starts at the oldest evidence that this sequence was missing: the row's
      // admission, but never earlier than the head advance that exposed the gap.
      const advancedAt = await this.ctx.storage.get<number>(HEAD_ADVANCED_KEY);
      const evidence = advancedAt == null ? row.admittedAt : Math.max(row.admittedAt, advancedAt);
      state = { ...state, since: Math.min(state.since, evidence) };
    }
    if (state.retry && (state.retry.fromSeq !== row.fromSeq || state.retry.digest !== row.digest)) {
      state = { ...state, retry: null };
    }
    if (state !== stored) {
      await this.ctx.storage.put<PendingState>(PENDING_STATE_KEY, state);
    }
    state = await this.notePendingPage(state, head, row);
    state = await this.notePendingRetry(state, row);
    // The durable retry deadline is checked before any custody archive I/O, whatever woke this
    // run (hot copy, ingress or the watchdog). Pages above still happen: only the retry waits.
    if (state.retry && state.retry.notBefore > Date.now()) return state.retry.notBefore;

    const startedAt = Date.now();
    // One proof budget for the whole wake: a row's overlap proof may not multiply the object cap,
    // and the row loop stops starting rows at the same absolute row-start deadline.
    const proof = {
      objects: PENDING_OVERLAP_OBJECTS,
      deadline: startedAt + PENDING_SLICE_BUDGET_MS,
    };
    let drained = 0;
    while (
      row &&
      row.fromSeq <= head.seq + 1 &&
      drained < PENDING_ROWS_PER_ALARM &&
      Date.now() < proof.deadline
    ) {
      const step = await this.drainPendingRow(row, proof);
      if (step.kind === 'blocked') {
        await this.pagePendingStop(row, step.reason);
        return null;
      }
      if (step.kind === 'retry') {
        const attempts = (state.retry?.attempts ?? 0) + 1;
        const now = Date.now();
        const due = now + backoffMs(attempts);
        await this.ctx.storage.put<PendingState>(PENDING_STATE_KEY, {
          ...state,
          retry: {
            fromSeq: row.fromSeq,
            digest: row.digest,
            attempts,
            since: state.retry?.since ?? now,
            notBefore: due,
            reason: step.reason,
          },
        });
        console.error(
          JSON.stringify({
            event: 'audit_relay.pending_retry',
            stream: row.stream,
            fromSeq: row.fromSeq,
            toSeq: row.toSeq,
            reason: step.reason,
            attempts,
          })
        );
        return due;
      }
      // A bounded proof slice verified part of an overlap and saved its cursor: continue at once
      // with the next slice, without touching the row, the head or a page window.
      if (step.kind === 'progress') return Date.now();
      if (state.retry) {
        state = { ...state, retry: null };
        await this.ctx.storage.put<PendingState>(PENDING_STATE_KEY, state);
      }
      drained += 1;
      const nextPick = await this.lowestPending();
      if (nextPick === null) {
        row = null;
        break;
      }
      if (nextPick.key !== pendingKey(nextPick.row.fromSeq)) {
        await this.pagePendingStop(nextPick.row, 'unaligned');
        return null;
      }
      row = nextPick.row;
      head = await this.readHead();
    }

    const remaining = await this.lowestPending();
    if (remaining === null) {
      await this.clearPendingState();
      console.log(
        JSON.stringify({ event: 'audit_relay.pending_cleared', stream: state.stream, drained })
      );
      return null;
    }
    if (remaining.key !== pendingKey(remaining.row.fromSeq)) {
      await this.pagePendingStop(remaining.row, 'unaligned');
      return null;
    }
    const episode = await this.readGapEpisode();
    const due = this.pendingDue(state, remaining.row.fromSeq <= head.seq + 1, episode);
    return Number.isFinite(due) ? due : null;
  }

  /** One pending row's turn: decode its exact envelope and run the ordinary accept path. */
  private async drainPendingRow(
    row: PendingRow,
    proof: { objects: number; deadline: number }
  ): Promise<PendingDrain> {
    if (
      !(row.envelope instanceof Uint8Array) ||
      row.envelope.byteLength > AUDIT_BATCH_MAX_COMPRESSED_BYTES
    ) {
      return { kind: 'blocked', reason: 'payload' };
    }
    let batch: AuditBatch;
    try {
      batch = await decodeAuditBatch(row.envelope);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.pending_undecodable',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          error: errorName(error),
        })
      );
      return { kind: 'blocked', reason: 'undecodable' };
    }
    if (batch.stream !== row.stream || batch.fromSeq !== row.fromSeq || batch.toSeq !== row.toSeq) {
      return { kind: 'blocked', reason: 'unaligned' };
    }
    if (!this.ownsStream(row.stream)) return { kind: 'blocked', reason: 'unaligned' };
    // A stored payload that no longer hashes to the digest written with it was changed or
    // replaced: keep it and page, never hand it to the archive path.
    if ((await sha256Hex(canonicalJson(batch))) !== row.digest) {
      return { kind: 'blocked', reason: 'payload' };
    }
    // Before the accept path may trim anything: a held row that overlaps committed sequences is
    // verified against every archive object covering [fromSeq, min(head, toSeq)]. Only a full
    // match proceeds; anything else keeps the row and the head where they are.
    const head = await this.readHead();
    const stored = await this.readPendingCursor();
    const cursor = this.cursorFor(stored, row) ? stored : null;
    if (cursor !== null) {
      // A saved cursor is always unfinished. At its start there is no previous object;
      // any resumed position must carry the hash of the object immediately before it.
      const hashPattern = /^[0-9a-f]{64}$/;
      if (
        !Number.isSafeInteger(cursor.anchorSeq) ||
        !Number.isSafeInteger(cursor.nextSeq) ||
        cursor.nextSeq < row.fromSeq ||
        cursor.nextSeq > cursor.anchorSeq ||
        typeof cursor.anchorHash !== 'string' ||
        !hashPattern.test(cursor.anchorHash) ||
        (cursor.nextSeq === row.fromSeq
          ? cursor.previousHash !== null
          : typeof cursor.previousHash !== 'string' || !hashPattern.test(cursor.previousHash))
      ) {
        return { kind: 'blocked', reason: 'unaligned' };
      }
      // Fail closed even when the row no longer overlaps: the head must still be the chain the
      // cursor was captured against, at the same sequence and the same hash.
      if (
        head.seq < cursor.anchorSeq ||
        (head.seq === cursor.anchorSeq && head.hash !== cursor.anchorHash)
      ) {
        return { kind: 'blocked', reason: 'regression' };
      }
    }
    if (batch.fromSeq <= head.seq) {
      let step: ProofStep;
      try {
        step = await this.advanceHeldProof(row, batch, head, cursor, proof);
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'audit_relay.pending_coverage_failed',
            stream: row.stream,
            fromSeq: row.fromSeq,
            toSeq: row.toSeq,
            error: errorName(error),
          })
        );
        return { kind: 'retry', reason: 'archive' };
      }
      if (step.kind === 'blocked') return { kind: 'blocked', reason: step.reason };
      if (step.kind === 'progress') return { kind: 'progress' };
      if (step.kind === 'remove') {
        // The whole row is inside the proven target: it is a duplicate of the committed chain,
        // and the single-object ordinary check must not run again.
        await this.removePendingRow(row);
        console.log(
          JSON.stringify({
            event: 'audit_relay.pending_drained',
            stream: row.stream,
            fromSeq: row.fromSeq,
            toSeq: row.toSeq,
            outcome: 'duplicate',
          })
        );
        return { kind: 'removed' };
      }
      // Only the overlap prefix was proven: the ordinary append may now trim it safely.
    }
    const outcome = await this.applyBatch(batch, false, true);
    switch (outcome.kind) {
      case 'accepted':
      case 'duplicate':
        await this.removePendingRow(row);
        console.log(
          JSON.stringify({
            event: 'audit_relay.pending_drained',
            stream: row.stream,
            fromSeq: row.fromSeq,
            toSeq: row.toSeq,
            outcome: outcome.kind,
          })
        );
        return { kind: 'removed' };
      case 'retry':
        return { kind: 'retry', reason: outcome.reason };
      case 'dropped':
        return { kind: 'blocked', reason: outcome.reason };
      case 'duplicate_mismatch':
        return { kind: 'blocked', reason: outcome.reason };
      case 'gap_stalled':
      case 'pending':
        return { kind: 'retry', reason: 'gap' };
    }
  }

  /**
   * Advances the bounded proof of a held row that overlaps committed sequences, saving a cursor
   * after each slice so the next wake continues instead of starting over. The target is a fixed
   * locally committed `{seq, hash}`: it is captured on the first slice (or the first slice after
   * the row changed), kept while the row is wholly inside it even if the head moves, and extended
   * to the current head only when the row still extends past it and the head covers more events.
   * Every object check stays; a head regression, a mismatched object, link, digest or hash fails
   * closed and the row is kept. `remove` means the whole row is inside the proven target (a
   * duplicate, removed without the ordinary single-object check); `append` means only the overlap
   * prefix was proven, so the ordinary path may now trim it.
   */
  private async advanceHeldProof(
    row: PendingRow,
    batch: AuditBatch,
    head: StreamHead,
    stored: PendingCursor | null,
    proof: { objects: number; deadline: number }
  ): Promise<ProofStep> {
    const cursor: PendingCursor = stored ?? {
      stream: row.stream,
      fromSeq: row.fromSeq,
      digest: row.digest,
      anchorSeq: head.seq,
      anchorHash: head.hash,
      nextSeq: row.fromSeq,
      previousHash: null,
    };
    if (stored === null) await this.ctx.storage.put<PendingCursor>(PENDING_CURSOR_KEY, cursor);

    const slice = await this.heldCoverageSlice(batch, cursor, proof);
    if (slice.kind === 'fail') return { kind: 'blocked', reason: slice.reason };
    if (slice.kind === 'progress') {
      await this.ctx.storage.put<PendingCursor>(PENDING_CURSOR_KEY, {
        ...cursor,
        nextSeq: slice.nextSeq,
        previousHash: slice.previousHash,
      });
      return { kind: 'progress' };
    }
    if (row.toSeq > cursor.anchorSeq && head.seq > cursor.anchorSeq) {
      // The proven target is the verified point: move the fixed target to the current head and
      // prove the extension on the next wake, still within the shared per-wake budget.
      await this.ctx.storage.put<PendingCursor>(PENDING_CURSOR_KEY, {
        ...cursor,
        anchorSeq: head.seq,
        anchorHash: head.hash,
        nextSeq: cursor.anchorSeq + 1,
        previousHash: slice.terminalHash,
      });
      return { kind: 'progress' };
    }
    return row.toSeq <= cursor.anchorSeq ? { kind: 'remove' } : { kind: 'append' };
  }

  /**
   * Custody-only: proves the next bounded slice of the archive up to the cursor's fixed target.
   * Each object is read size-bounded, must belong to this stream and to its key-derived `toSeq`,
   * must tile the sequence, must hash from its own predecessor and batch, and must link to the
   * previously proven object. The held row's events are compared up to `min(toSeq, target)`; the
   * remainder to the target is link-only. The slice ends only at `target.seq + 1` with the last
   * hash equal to `target.hash`.
   */
  private async heldCoverageSlice(
    batch: AuditBatch,
    cursor: PendingCursor,
    proof: { objects: number; deadline: number }
  ): Promise<
    | { kind: 'done'; terminalHash: string }
    | { kind: 'progress'; nextSeq: number; previousHash: string | null }
    | { kind: 'fail'; reason: DuplicateMismatchReason }
  > {
    const bucket = this.env.AUDIT_ARCHIVE;
    const compareThrough = Math.min(batch.toSeq, cursor.anchorSeq);
    let seq = cursor.nextSeq;
    let previousHash = cursor.previousHash;
    for (;;) {
      if (seq > cursor.anchorSeq) break;
      if (proof.objects <= 0 || Date.now() >= proof.deadline) {
        return { kind: 'progress', nextSeq: seq, previousHash };
      }
      proof.objects -= 1;
      const listed = await bucket.list({
        prefix: archiveStreamPrefix(batch.stream),
        startAfter: archiveObjectKey(batch.stream, seq - 1),
        limit: 1,
      });
      const key = listed.objects[0]?.key;
      if (!key) return { kind: 'fail', reason: 'unaligned' };
      const read = await readArchivedObjectBounded(bucket, key);
      if (read.kind === 'missing') return { kind: 'fail', reason: 'unaligned' };
      if (read.kind === 'corrupt') return { kind: 'fail', reason: 'corrupt' };
      const archived = read.object;
      if (archived.batch.stream !== batch.stream) return { kind: 'fail', reason: 'unaligned' };
      // The object must be exactly the canonical key for its own range, never merely suffixed.
      if (key !== archiveObjectKey(batch.stream, archived.batch.toSeq)) {
        return { kind: 'fail', reason: 'unaligned' };
      }
      if (archived.batch.fromSeq > seq || archived.batch.toSeq < seq) {
        return { kind: 'fail', reason: 'unaligned' };
      }
      // The first covering object may start before the row; every later object, including the
      // first of a resumed slice, must start exactly at the next sequence.
      if (previousHash !== null && archived.batch.fromSeq !== seq) {
        return { kind: 'fail', reason: 'unaligned' };
      }
      if ((await chainHash(archived.prevHash, archived.batch)) !== archived.hash) {
        return { kind: 'fail', reason: 'content' };
      }
      if (previousHash !== null && archived.prevHash !== previousHash) {
        return { kind: 'fail', reason: 'content' };
      }
      if (seq <= compareThrough) {
        const end = Math.min(archived.batch.toSeq, compareThrough);
        const ours = batch.events.slice(seq - batch.fromSeq, end - batch.fromSeq + 1);
        const theirs = archived.batch.events.slice(
          seq - archived.batch.fromSeq,
          end - archived.batch.fromSeq + 1
        );
        if (canonicalJson(ours) !== canonicalJson(theirs))
          return { kind: 'fail', reason: 'content' };
      }
      seq = archived.batch.toSeq + 1;
      previousHash = archived.hash;
    }
    if (seq !== cursor.anchorSeq + 1) return { kind: 'fail', reason: 'unaligned' };
    if (previousHash !== cursor.anchorHash) return { kind: 'fail', reason: 'content' };
    return { kind: 'done', terminalHash: previousHash };
  }

  /**
   * Custody only: this object must be the namespace's stable id for the stream a row names. The
   * comparison uses the same `idFromName` as `getStreamDOStub`, so it holds across alarms and
   * restarts and when the id carries no `name` (for example an old persisted id); no network.
   */
  private ownsStream(stream: string): boolean {
    return this.ctx.id.equals(this.env.AUDIT_STREAM.idFromName(stream));
  }

  /** The cursor belongs to this row only when all three bindings agree. */
  private cursorFor(cursor: PendingCursor | null, row: PendingRow): cursor is PendingCursor {
    return (
      cursor !== null &&
      cursor.stream === row.stream &&
      cursor.fromSeq === row.fromSeq &&
      cursor.digest === row.digest
    );
  }

  private readPendingCursor(): Promise<PendingCursor | null> {
    return this.ctx.storage.get<PendingCursor>(PENDING_CURSOR_KEY).then(cursor => cursor ?? null);
  }

  /**
   * A held row that cannot be archived exactly — a divergent archive object, an undecodable or
   * unaligned envelope, or a prefix that disagrees with the archive — is never dropped: its bytes
   * stay, the head stays and the stream stops draining until it is resolved. It pages once per
   * stopped row inside the stream's episode: the watchdog keeps re-checking it without paging
   * again. The page carries the stream, range and reason only.
   */
  private async pagePendingStop(row: PendingRow, reason: string): Promise<void> {
    console.error(
      JSON.stringify({
        event: 'audit_relay.pending_stopped',
        stream: row.stream,
        fromSeq: row.fromSeq,
        toSeq: row.toSeq,
        reason,
      })
    );
    const episode = this.episodeEvidence(await this.readGapEpisode(), row.stream, Date.now());
    await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, episode);
    await this.pageEpisode(episode, custodyStopIssue(row), {
      message: `audit stream ${row.stream}: pending seq ${row.fromSeq}..${row.toSeq} cannot be archived (${reason}); its bytes are kept and the stream stops draining pending custody`,
      nextStep: NEXT_STEP_CUSTODY_STOP,
      anchor: 'on-call-runbook-custody',
    });
  }

  /**
   * A different expected sequence starts a new gap window. The row's retry and the page windows
   * are independent of that sequence and survive the change.
   */
  private pendingStateFor(
    stored: PendingState,
    stream: string,
    head: StreamHead,
    now: number
  ): PendingState {
    const expectedSeq = head.seq + 1;
    if (stored.expectedSeq === expectedSeq) return stored;
    return {
      ...stored,
      stream,
      expectedSeq,
      since: now,
    };
  }

  private async readPendingState(stream: string): Promise<PendingState> {
    return (
      (await this.ctx.storage.get<PendingState>(PENDING_STATE_KEY)) ?? {
        stream,
        expectedSeq: 0,
        since: 0,
        retry: null,
      }
    );
  }

  /**
   * Delivers the due episode page before the drain does anything else, so a retry, a blocked stop
   * or an immediate slice cannot starve it. The cap warning keeps its own durable window and goes
   * first. The missing-sequence page belongs to the stream's episode: it is measured from the
   * episode's first evidence, so a head that keeps moving through custody does not restart it, and
   * the episode pages it once however the expected sequence advances.
   */
  private async notePendingPage(
    state: PendingState,
    head: StreamHead,
    lowest: PendingRow
  ): Promise<PendingState> {
    const now = Date.now();
    const counters = await this.readPendingCounters();
    const storedEpisode = await this.readGapEpisode();
    // The first episode after the deploy can be recorded by a custody wake rather than a gap retry:
    // it must carry the page the previous build delivered for the same waiting sequence.
    const prior =
      storedEpisode === null
        ? legacyGapPrior(await this.ctx.storage.get<GapWatch>(GAP_KEY), state.expectedSeq)
        : undefined;
    let episode = retireCoveredMissingPage(
      this.episodeEvidence(storedEpisode, state.stream, now, 0, prior)
    );
    const page = pressureCoversMissing(episode)
      ? null
      : custodyMissingPage(
          state.stream,
          state.expectedSeq,
          Math.min(episode.openedAt, state.since),
          now,
          counters,
          lowest.fromSeq
        );
    // An attempt that names an older expected sequence no longer describes this gap. The issue is
    // still the same one, so it keeps its own retry deadline and its text is replaced: dropping it
    // would send the new text early, on a fresh threshold instead of the cooldown it already served.
    if (page !== null) episode = this.retargetMissingPage(episode, state.expectedSeq, page);
    if (
      page !== null &&
      lowest.fromSeq > head.seq + 1 &&
      !episode.paged.includes('missing_sequence') &&
      now >= this.missingPageDue(episode, state)
    ) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.pending_missing',
          stream: state.stream,
          expectedSeq: state.expectedSeq,
          rows: counters.rows,
        })
      );
      // The missing page goes first: a pressure warning cannot precede it in the same wake, and
      // an active missing page suppresses the warning until the episode ends.
      episode = await this.pageEpisode(episode, 'missing_sequence', page, state.expectedSeq);
    }
    if (pressurePercent(counters) >= PENDING_WARN_PERCENT) {
      await this.pageCustodyPressure(episode, counters);
    } else {
      await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, episode);
    }
    return state;
  }

  /**
   * A lone eligible row that keeps failing its archive write never looks like a missing sequence,
   * so it pages on its own age once the failure has persisted for the documented hour. It is one
   * issue of the stream's episode, so it pages once; the bytes and the retry deadline are untouched.
   */
  private async notePendingRetry(state: PendingState, row: PendingRow): Promise<PendingState> {
    const retry = state.retry;
    if (!retry) return state;
    const now = Date.now();
    if (now - retry.since < PENDING_MISSING_PAGE_AFTER_MS) return state;
    const episode = await this.readGapEpisode();
    if (episode === null) return state;
    console.error(
      JSON.stringify({
        event: 'audit_relay.pending_retry_age',
        stream: state.stream,
        fromSeq: row.fromSeq,
        toSeq: row.toSeq,
        reason: retry.reason,
        attempts: retry.attempts,
      })
    );
    await this.pageEpisode(
      episode,
      'custody_retry',
      {
        message: `audit stream ${state.stream}: pending seq ${row.fromSeq}..${row.toSeq} has failed to archive since ${new Date(retry.since).toISOString()} (${retry.reason}); its bytes are kept and the stream retries with backoff`,
        nextStep: NEXT_STEP_CUSTODY_RETRY,
        anchor: 'on-call-runbook-custody',
      },
      row.fromSeq
    );
    return state;
  }

  /**
   * One cap warning per episode, and never while the stream's missing-sequence page is delivered
   * or still owed: the operator already has the stronger action, and a warning must not replace
   * the missing page's own attempt or the cooldown that issue is holding. Once confirmed, this
   * warning covers that same resend for the rest of the episode. Every observation is
   * logged, whether it pages or is suppressed, and a suppressed warning writes nothing that could
   * re-arm the alarm.
   */
  private async pageCustodyPressure(
    episode: GapEpisode,
    counters: PendingCounters
  ): Promise<GapEpisode> {
    const percent = pressurePercent(counters);
    const missingOwed = missingPageOutstanding(episode);
    const suppressed = missingOwed
      ? 'missing_sequence'
      : episode.paged.includes('custody_pressure')
        ? 'already_paged'
        : null;
    console.error(
      JSON.stringify({
        event: 'audit_relay.pending_pressure',
        stream: episode.stream,
        rows: counters.rows,
        bytes: chargedBytes(counters),
        percent: Math.round(percent),
        suppressed,
      })
    );
    if (suppressed !== null) {
      await this.ctx.storage.put<GapEpisode>(GAP_EPISODE_KEY, episode);
      return episode;
    }
    return this.pageEpisode(episode, 'custody_pressure', {
      message: `audit stream ${episode.stream}: pending custody holds ${counters.rows}/${PENDING_MAX_ROWS} batches and ${chargedBytes(counters)} of ${PENDING_MAX_BYTES} charged bytes (${Math.round(percent)}%); past the cap an out-of-order batch takes the gap retry path`,
      nextStep: NEXT_STEP_CUSTODY_PRESSURE,
      anchor: 'on-call-runbook-custody',
    });
  }

  /**
   * The next wake custody needs: now when an eligible row is already due, else the earliest page
   * deadline that can still act. Use the watchdog only if that leaves no wake: an admission never
   * acks without a durable alarm. A held row is pressure, so the settle window adds no wake here.
   * The cap warning has no separate wake: an admission or alarm can send it once per episode.
   * A suppressed warning or a covered missing deadline cannot re-arm the alarm.
   */
  private pendingDue(state: PendingState, eligible: boolean, episode: GapEpisode | null): number {
    if (eligible) return Date.now();
    const now = Date.now();
    const dues: number[] = [];
    if (episode !== null) {
      if (!episode.paged.includes('missing_sequence') && !pressureCoversMissing(episode)) {
        dues.push(this.missingPageDue(episode, state));
      }
      for (const [issue, attempt] of Object.entries(episode.attempts)) {
        if (issue !== 'missing_sequence') dues.push(attempt.at + PAGE_RETRY_MS);
      }
    }
    const due = dues.length === 0 ? now + PENDING_WATCHDOG_MS : Math.min(...dues);
    return due <= now ? now : due;
  }

  /** True when the oldest held row is the sequence the head is waiting for. */
  private async pendingEligible(head: StreamHead): Promise<boolean> {
    if (!(await this.pendingHeld())) return false;
    const lowest = await this.lowestPending();
    return (
      lowest !== null &&
      lowest.key === pendingKey(lowest.row.fromSeq) &&
      lowest.row.fromSeq <= head.seq + 1
    );
  }

  /** Moves the one alarm earlier when `due` is sooner; never delays an earlier wake. */
  private async armAt(due: number): Promise<void> {
    if (!Number.isFinite(due)) return;
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || scheduled > due) await this.ctx.storage.setAlarm(due);
  }

  private async clearPendingState(): Promise<void> {
    // Page state (including the cap warning) lives in the episode, not here, so an empty custody
    // store deletes the bookkeeping outright.
    await Promise.all([
      this.ctx.storage.delete(PENDING_STATE_KEY),
      this.ctx.storage.delete(PENDING_CURSOR_KEY),
    ]);
  }

  /** The oldest held row and the key it is actually stored under, in one listing. */
  private async lowestPending(): Promise<{ key: string; row: PendingRow } | null> {
    const listed = await this.ctx.storage.list<PendingRow>({ prefix: PENDING_PREFIX, limit: 1 });
    const [entry] = [...listed.entries()];
    return entry === undefined ? null : { key: entry[0], row: entry[1] };
  }

  /** The row for one `fromSeq`, or null: a reoffer reads exactly one value. */
  private async pendingRow(fromSeq: number): Promise<PendingRow | null> {
    return (await this.ctx.storage.get<PendingRow>(pendingKey(fromSeq))) ?? null;
  }

  private async readPendingCounters(): Promise<PendingCounters> {
    return (
      (await this.ctx.storage.get<PendingCounters>(PENDING_COUNTERS_KEY)) ?? { rows: 0, bytes: 0 }
    );
  }

  /** True while any batch is held, read from the counters rather than a listing. */
  private async pendingHeld(): Promise<boolean> {
    return (await this.readPendingCounters()).rows > 0;
  }

  /**
   * Removes a row and its accounting in one atomic write (no await between the calls), so no
   * crash leaves a row the counters still charge for.
   */
  private async removePendingRow(row: PendingRow): Promise<void> {
    const counters = await this.readPendingCounters();
    await Promise.all([
      this.ctx.storage.delete(pendingKey(row.fromSeq)),
      this.ctx.storage.put<PendingCounters>(PENDING_COUNTERS_KEY, {
        rows: Math.max(0, counters.rows - 1),
        bytes: Math.max(0, counters.bytes - row.envelope.byteLength),
      }),
      // The cursor belongs to this row; clearing it is part of the same atomic write.
      this.ctx.storage.delete(PENDING_CURSOR_KEY),
    ]);
  }

  /**
   * A batch at or below the head was already archived, and its hot copy, if still owed, belongs
   * to the alarm. It must agree with the archive: a redelivery is byte-identical, so a difference
   * is a forged or corrupted message and is paged.
   */
  private async checkDuplicate(batch: AuditBatch, head: StreamHead): Promise<StreamOutcome> {
    let agreement: 'match' | DuplicateMismatchReason;
    try {
      agreement = await this.compareWithArchive(batch);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.duplicate_check_failed',
          stream: batch.stream,
          toSeq: batch.toSeq,
          error: errorName(error),
        })
      );
      return {
        kind: 'retry',
        stream: batch.stream,
        fromSeq: batch.fromSeq,
        reason: 'archive',
        delaySeconds: ARCHIVE_RETRY_SECONDS,
        headAdvancedAt: null,
      };
    }
    if (agreement !== 'match') {
      return {
        kind: 'duplicate_mismatch',
        stream: batch.stream,
        fromSeq: batch.fromSeq,
        toSeq: batch.toSeq,
        reason: agreement,
      };
    }
    return { kind: 'duplicate', stream: batch.stream, toSeq: batch.toSeq, headSeq: head.seq };
  }

  /**
   * Compares a duplicate with the archive. When an object ends at the duplicate's `toSeq` and the
   * duplicate covers it whole, the trimmed duplicate must re-hash to the stored chain hash; when it
   * covers only a suffix of that object (the producer split differently), the overlapping events
   * must serialise identically, which is the same test because the hash is
   * `sha256(prevHash || canonicalJson(batch))`. When no object ends at `toSeq`, the duplicate is a
   * shorter redelivery of a range a longer batch archived first (its send failed after the queue
   * took it): the events it shares with the object covering `toSeq` must match. Throws on an R2
   * failure, which a retry fixes.
   */
  private async compareWithArchive(batch: AuditBatch): Promise<'match' | DuplicateMismatchReason> {
    const bucket = this.env.AUDIT_ARCHIVE;
    const exact = await readArchivedObject(bucket, archiveObjectKey(batch.stream, batch.toSeq));
    if (exact.kind === 'corrupt') return 'corrupt';
    if (exact.kind === 'ok') {
      const archived = exact.object;
      if (archived.batch.toSeq !== batch.toSeq) return 'content';
      if (batch.fromSeq > archived.batch.fromSeq) return overlapMatches(batch, archived.batch);
      const trimmed: AuditBatch = {
        ...batch,
        fromSeq: archived.batch.fromSeq,
        events: batch.events.slice(archived.batch.fromSeq - batch.fromSeq),
      };
      const hash = await chainHash(archived.prevHash, trimmed);
      return hash === archived.hash ? 'match' : 'content';
    }

    // Keys are zero-padded, so the first key after `toSeq - 1` is the object covering `toSeq`.
    const listed = await bucket.list({
      prefix: archiveStreamPrefix(batch.stream),
      startAfter: archiveObjectKey(batch.stream, batch.toSeq - 1),
      limit: 1,
    });
    const coveringKey = listed.objects[0]?.key;
    if (!coveringKey) return 'unaligned';
    const covering = await readArchivedObject(bucket, coveringKey);
    if (covering.kind === 'missing') return 'unaligned';
    if (covering.kind === 'corrupt') return 'corrupt';
    if (covering.object.batch.fromSeq > batch.toSeq) return 'unaligned';
    return overlapMatches(batch, covering.object.batch);
  }

  /**
   * Delivers owed rows, oldest first, from their archive objects. An unreadable archive object
   * parks its row; a payload rejection parks its row once a later row is delivered; any other
   * failure, or a rejection nothing delivered after, stops the run and re-arms with backoff. A
   * full page of rows, or a run past `HOT_COPY_DRAIN_BUDGET_MS`, re-arms at once; a run that
   * empties the queue clears the failure.
   */
  private async drainHotCopy(): Promise<void> {
    // A wake that belongs to another lane (custody, the watchdog, ingress) must never retry the
    // hot copy ahead of its durable backoff.
    const gate = await this.ctx.storage.get<HotCopyState>(HOT_STATE_KEY);
    if (gate?.notBefore != null && gate.notBefore > Date.now()) return;
    const listed = await this.ctx.storage.list<HotStoreGap>({
      prefix: HOT_COPY_PREFIX,
      limit: HOT_COPY_ROWS_PER_ALARM,
    });
    const rows = [...listed.values()];
    const first = rows[0];
    if (!first) {
      const [stored, watch] = await Promise.all([
        this.ctx.storage.get<HotCopyState>(HOT_STATE_KEY),
        this.ctx.storage.get<UnreadableWatch>(UNREADABLE_KEY),
      ]);
      if (stored?.failing) await this.recovered(stored);
      if (watch) await this.noteUnreadable(watch.stream, []);
      return;
    }
    let state = await this.readHotState(first.stream);
    const unreadable: HotStoreGap[] = [];
    // The oldest rejected row no delivery has followed yet in this run.
    let suspect: HotStoreGap | null = null;
    const deadline = Date.now() + HOT_COPY_DRAIN_BUDGET_MS;
    let outOfTime = false;

    for (const [index, row] of rows.entries()) {
      // Every run tries its first row; after that, a long catch-up yields the lock to batches,
      // but never between a rejected row and the next row that tells whether it alone is bad.
      if (index > 0 && suspect === null && Date.now() >= deadline) {
        outOfTime = true;
        break;
      }
      const delivery = await this.deliverFromArchive(row);
      if (delivery.kind === 'delivered') {
        if (suspect) state = await this.park(state, suspect, 'axiom_rejected');
        suspect = null;
        continue;
      }
      if (delivery.reason === 'archive_unreadable') {
        await this.park(state, row, 'archive_unreadable');
        unreadable.push(row);
        continue;
      }
      if (delivery.reason === 'axiom_rejected' && suspect === null) {
        await this.stampRow(row, 'axiom_rejected');
        suspect = row;
        continue;
      }
      // Every row before this one was delivered or parked, except a suspect, which is older.
      await this.noteFailure(state, delivery.reason, true, suspect ?? row);
      await this.noteUnreadable(first.stream, unreadable);
      return;
    }

    if (suspect) {
      await this.noteFailure(state, 'axiom_rejected', true, suspect);
    } else if (outOfTime || rows.length === HOT_COPY_ROWS_PER_ALARM) {
      await this.ctx.storage.put<HotCopyState>(HOT_STATE_KEY, { ...state, attempts: 0 });
      await this.ctx.storage.setAlarm(Date.now());
    } else {
      await this.recovered(state);
    }
    await this.noteUnreadable(first.stream, unreadable);
  }

  /**
   * An archive object that went missing or changed under the relay is evidence of tampering or
   * loss, so its page never waits for the hourly hot-copy cap. The first page goes out at once;
   * rows found within `UNREADABLE_PAGE_INTERVAL_MS` after it are summarised in the next page, which
   * an alarm guarantees even when no other work is due. Runs after the scheduling decision, so its
   * alarm only ever moves the next run earlier.
   */
  private async noteUnreadable(stream: string, rows: HotStoreGap[]): Promise<void> {
    const stored = await this.ctx.storage.get<UnreadableWatch>(UNREADABLE_KEY);
    if (rows.length === 0 && !stored?.pending) return;
    const now = Date.now();
    const base: UnreadableWatch = stored ?? {
      stream,
      total: 0,
      pending: 0,
      firstSeq: null,
      lastSeq: null,
      lastPageAt: null,
    };
    const last = rows.at(-1);
    const watch: UnreadableWatch = {
      ...base,
      total: base.total + rows.length,
      pending: base.pending + rows.length,
      firstSeq: base.firstSeq ?? rows[0]?.fromSeq ?? null,
      lastSeq: last?.toSeq ?? base.lastSeq,
    };

    const dueAt = watch.lastPageAt === null ? now : watch.lastPageAt + UNREADABLE_PAGE_INTERVAL_MS;
    if (now < dueAt) {
      await this.ctx.storage.put<UnreadableWatch>(UNREADABLE_KEY, watch);
      const scheduled = await this.ctx.storage.getAlarm();
      if (scheduled === null || scheduled > dueAt) await this.ctx.storage.setAlarm(dueAt);
      return;
    }
    await this.ctx.storage.put<UnreadableWatch>(UNREADABLE_KEY, {
      ...watch,
      pending: 0,
      firstSeq: null,
      lastSeq: null,
      lastPageAt: now,
    });
    console.error(
      JSON.stringify({
        event: 'audit_relay.archive_unreadable',
        stream,
        rows: watch.pending,
        total: watch.total,
      })
    );
    await pageOperator(
      this.env,
      `audit stream ${stream}: ${watch.pending} archive objects missing, undecodable or changed under the relay (seq ${watch.firstSeq}..${watch.lastSeq}; ${watch.total} so far); their hot copy is parked`,
      NEXT_STEP_ARCHIVE_UNREADABLE,
      { anchor: 'on-call-runbook-archive', ctx: this.ctx }
    );
  }

  private async deliverFromArchive(row: HotStoreGap): Promise<Delivery> {
    let events: AuditEvent[];
    try {
      const read = await readArchivedObject(
        this.env.AUDIT_ARCHIVE,
        archiveObjectKey(row.stream, row.toSeq)
      );
      if (read.kind !== 'ok' || read.object.batch.fromSeq !== row.fromSeq) {
        return { kind: 'failed', reason: 'archive_unreadable' };
      }
      events = read.object.batch.events;
    } catch {
      return { kind: 'failed', reason: 'archive_unavailable' };
    }
    return this.deliverRow(row, events);
  }

  /** One Axiom ingest of a row's events; success deletes the row. */
  private async deliverRow(row: HotStoreGap, events: AuditEvent[]): Promise<Delivery> {
    let token: string;
    try {
      token = await secretsFor(this.env).get('AUDIT_RELAY_AXIOM_TOKEN', this.ctx);
    } catch (error) {
      const denied = error instanceof SecretUnavailableError && !error.retryable;
      return { kind: 'failed', reason: denied ? 'secrets_denied' : 'secrets_unavailable' };
    }
    const ingest = await ingestAuditEvents(
      { url: this.env.AXIOM_URL, dataset: this.env.AXIOM_DATASET, token },
      events,
      fetch
    );
    switch (ingest.kind) {
      case 'ok':
        await this.ctx.storage.delete(hotCopyKey(row.toSeq));
        return { kind: 'delivered' };
      case 'unavailable':
        return { kind: 'failed', reason: 'axiom_unavailable' };
      case 'refused':
        return { kind: 'failed', reason: 'axiom_refused' };
      case 'payload_rejected':
        return { kind: 'failed', reason: 'axiom_rejected' };
    }
  }

  /**
   * Records a stream-wide failure on `row`, the oldest row still owed, and makes sure an alarm is
   * due within the backoff. A failed alarm run (`fromAlarm`) advances the backoff.
   *
   * Paging waits until the failure is real (`HOT_COPY_PAGE_AFTER_RUNS` failed runs in a row, or a
   * row owed for `HOT_COPY_PAGE_AFTER_MS`), pages once per failure and once more past
   * `OWED_ROW_PAGE_AGE_MS`, and never more than once per `HOT_COPY_PAGE_INTERVAL_MS`; a page the
   * window holds back goes out at the next failed run after it. A change of reason is logged, not
   * paged.
   */
  private async noteFailure(
    state: HotCopyState,
    reason: HotCopyFailureReason,
    fromAlarm: boolean,
    row: HotStoreGap
  ): Promise<void> {
    await this.stampRow(row, reason);
    const now = Date.now();
    const attempts = fromAlarm ? state.attempts + 1 : state.attempts;
    let failing = state.failing
      ? { ...state.failing, reason }
      : { reason, since: new Date(now).toISOString(), paged: false, agePaged: false };
    let lastPageAt = state.lastPageAt;
    const owedMs = now - Date.parse(row.recordedAt);
    const windowOpen = lastPageAt === null || now - lastPageAt >= HOT_COPY_PAGE_INTERVAL_MS;
    let page: string | null = null;
    if (
      !failing.paged &&
      windowOpen &&
      (attempts >= HOT_COPY_PAGE_AFTER_RUNS || owedMs >= HOT_COPY_PAGE_AFTER_MS)
    ) {
      failing = { ...failing, paged: true };
      lastPageAt = now;
      page = `audit stream ${state.stream}: the Axiom hot copy is failing (${reason}) since ${failing.since}; every batch is still archived and the stream retries the hot copy with backoff`;
    } else if (failing.paged && !failing.agePaged && windowOpen && owedMs >= OWED_ROW_PAGE_AGE_MS) {
      failing = { ...failing, agePaged: true };
      lastPageAt = now;
      page = `audit stream ${state.stream}: the Axiom hot copy still owes seq ${row.fromSeq}.. since ${row.recordedAt} (${reason})`;
    }
    const attempted = now + backoffMs(Math.max(attempts, 1));
    // An ordinary (non-alarm) failure must not push an already scheduled retry later: frequent
    // failing ingress would postpone owed rows for ever. Only the first failure or an actual
    // alarm retry sets a new due; otherwise the existing gate stands, even if it is already due.
    const due = fromAlarm || state.notBefore == null ? attempted : state.notBefore;
    await this.ctx.storage.put<HotCopyState>(HOT_STATE_KEY, {
      stream: state.stream,
      attempts,
      failing,
      lastPageAt,
      notBefore: due,
    });
    // Only move the one wake earlier: a custody watchdog or a pending-drain wake already
    // installed must survive this backoff. `fromAlarm` still drives the attempt count above.
    await this.armAt(due);
    console.error(
      JSON.stringify({
        event: 'audit_relay.hot_copy_failed',
        stream: state.stream,
        reason,
        attempts,
        paged: page !== null,
      })
    );
    if (page) {
      await pageOperator(this.env, page, NEXT_STEP_HOT_COPY, {
        anchor: 'on-call-runbook-hot-copy',
        ctx: this.ctx,
      });
    }
  }

  /**
   * Moves a row to `hot_copy_parked:`, where the alarm never retries it. A confirmed payload
   * rejection pages within the hourly window; an unreadable archive object is paged by the caller,
   * outside it.
   */
  private async park(
    state: HotCopyState,
    row: HotStoreGap,
    reason: 'axiom_rejected' | 'archive_unreadable'
  ): Promise<HotCopyState> {
    const stored = await this.ctx.storage.get<HotStoreGap>(hotCopyKey(row.toSeq));
    if (!stored) return state;
    // No await between the two writes: the move is atomic.
    const moves = [
      this.ctx.storage.delete(hotCopyKey(row.toSeq)),
      this.ctx.storage.put<HotStoreGap>(parkedKey(row.toSeq), { ...stored, reason }),
    ];
    await Promise.all(moves);

    const now = Date.now();
    const page =
      reason === 'axiom_rejected' &&
      (state.lastPageAt === null || now - state.lastPageAt >= HOT_COPY_PAGE_INTERVAL_MS);
    const next: HotCopyState = page ? { ...state, lastPageAt: now } : state;
    if (page) await this.ctx.storage.put<HotCopyState>(HOT_STATE_KEY, next);
    console.error(
      JSON.stringify({
        event: 'audit_relay.hot_copy_parked',
        stream: row.stream,
        fromSeq: row.fromSeq,
        toSeq: row.toSeq,
        reason,
        paged: page,
      })
    );
    if (page) {
      await pageOperator(
        this.env,
        `audit stream ${row.stream}: parked seq ${row.fromSeq}..${row.toSeq} (${reason}); Axiom refused this payload while later rows were delivered, so the archive keeps it and the hot copy will not have it`,
        NEXT_STEP_HOT_COPY_PARKED,
        { anchor: 'on-call-runbook-hot-copy', ctx: this.ctx }
      );
    }
    return next;
  }

  /**
   * Clears the failure and logs the recovery. It never pages: a hot-copy recovery needs no action,
   * and the page windows stay as they were so a failure that returns inside the hour stays quiet.
   */
  private async recovered(state: HotCopyState): Promise<void> {
    if (!state.failing && state.attempts === 0) return;
    const paged = state.failing?.paged === true;
    await this.ctx.storage.put<HotCopyState>(HOT_STATE_KEY, {
      stream: state.stream,
      attempts: 0,
      failing: null,
      lastPageAt: state.lastPageAt,
      notBefore: null,
    });
    if (!state.failing) return;
    console.log(
      JSON.stringify({
        event: 'audit_relay.hot_copy_recovered',
        stream: state.stream,
        reason: state.failing.reason,
        paged,
      })
    );
  }

  // Get-then-put with no other I/O between: storage awaits keep the input gate closed, so a row
  // deleted by a delivery is never re-created here. `recordedAt` stays the archive time.
  private async stampRow(row: HotStoreGap, reason: HotCopyFailureReason): Promise<void> {
    const key = hotCopyKey(row.toSeq);
    const stored = await this.ctx.storage.get<HotStoreGap>(key);
    if (stored) await this.ctx.storage.put<HotStoreGap>(key, { ...stored, reason });
  }

  private async readHotState(stream: string): Promise<HotCopyState> {
    return (
      (await this.ctx.storage.get<HotCopyState>(HOT_STATE_KEY)) ?? {
        stream,
        attempts: 0,
        failing: null,
        lastPageAt: null,
        notBefore: null,
      }
    );
  }

  private async readHead(): Promise<StreamHead> {
    return (await this.ctx.storage.get<StreamHead>(HEAD_KEY)) ?? { seq: 0, hash: GENESIS_HASH };
  }

  // The registry only indexes heads for the checkpoint and verify jobs. A failure there must not
  // stall the stream, so the head still advances and the miss is logged; the next batch of the
  // stream records the newer head.
  private async recordHead(stream: string, seq: number, hash: string): Promise<void> {
    try {
      await withDORetry(
        () => getRegistryDOStub(this.env),
        stub => stub.recordHead(stream, seq, hash),
        'recordHead'
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.registry_record_failed',
          stream,
          seq,
          error: errorName(error),
        })
      );
    }
  }
}

/** True when the duplicate's events equal the archived events of the range both cover. */
function overlapMatches(batch: AuditBatch, archived: AuditBatch): 'match' | 'content' {
  const from = Math.max(batch.fromSeq, archived.fromSeq);
  const ours = batch.events.slice(from - batch.fromSeq, batch.toSeq - batch.fromSeq + 1);
  const theirs = archived.events.slice(from - archived.fromSeq, batch.toSeq - archived.fromSeq + 1);
  return canonicalJson(ours) === canonicalJson(theirs) ? 'match' : 'content';
}

/** One pending row's key: zero-padded so a listing is sequence order, like the archive keys. */
function pendingKey(fromSeq: number): string {
  return `${PENDING_PREFIX}${String(fromSeq).padStart(12, '0')}`;
}

/** The page issue of one stopped custody row: its identity, so a retry sends its own exact text. */
const CUSTODY_STOP_ISSUE_PREFIX = 'custody_stop:';

function custodyStopIssue(row: PendingRow): string {
  return `${CUSTODY_STOP_ISSUE_PREFIX}${row.fromSeq}:${row.digest}`;
}

/** The page for a sequence the head waits for while later batches wait in custody. */
function custodyMissingPage(
  stream: string,
  seq: number,
  since: number,
  now: number,
  counters: PendingCounters,
  lowestFromSeq: number
): EpisodePage {
  return {
    message: `audit stream ${stream}: sequence ${seq} has been missing for ${Math.round((now - since) / 60_000)} min while ${counters.rows} later batches (from seq ${lowestFromSeq}) wait in custody; the stream cannot archive them until it arrives`,
    nextStep: NEXT_STEP_GAP,
    anchor: 'on-call-runbook-gap',
  };
}

/** The page for a sequence that has waited for a batch and turned later ones away. */
function stalledGapPage(
  stream: string,
  seq: number,
  stalledMs: number,
  attempts: number
): EpisodePage {
  return {
    message: `audit stream ${stream}: sequence ${seq} has waited ${Math.round(stalledMs / 1000)} s for a batch and turned away ${attempts} later ones`,
    nextStep: NEXT_STEP_GAP,
    anchor: 'on-call-runbook-gap',
  };
}

/**
 * The page for a sequence that has not arrived while the episode already turned away a later range:
 * the range is the evidence, so the text names no count it cannot know.
 */
function turnedAwayMissingPage(stream: string, seq: number, blockedToSeq: number): EpisodePage {
  return {
    message: `audit stream ${stream}: sequence ${seq} is missing and the stream already turned away batches up to seq ${blockedToSeq}`,
    nextStep: NEXT_STEP_GAP,
    anchor: 'on-call-runbook-gap',
  };
}

/** Keeps at most `EPISODE_ATTEMPT_MAX` undelivered attempts, dropping the oldest first. */
function capAttempts(attempts: Record<string, EpisodeAttempt>): Record<string, EpisodeAttempt> {
  const entries = Object.entries(attempts);
  if (entries.length <= EPISODE_ATTEMPT_MAX) return attempts;
  entries.sort((left, right) => left[1].at - right[1].at);
  return Object.fromEntries(entries.slice(entries.length - EPISODE_ATTEMPT_MAX));
}

function missingPageOutstanding(episode: GapEpisode): boolean {
  return (
    episode.paged.includes('missing_sequence') ||
    episode.attempts['missing_sequence'] !== undefined ||
    episode.missingNotBefore !== null
  );
}

function pressureCoversMissing(episode: GapEpisode): boolean {
  return episode.paged.includes('custody_pressure');
}

/** A confirmed pressure page covers the same resend; other issues' attempts stay untouched. */
function retireCoveredMissingPage(episode: GapEpisode): GapEpisode {
  if (episode.attempts['missing_sequence'] === undefined && episode.missingNotBefore === null) {
    return episode;
  }
  if (!pressureCoversMissing(episode)) return episode;
  const attempts = { ...episode.attempts };
  delete attempts['missing_sequence'];
  return { ...episode, attempts, missingNotBefore: null };
}

/** The bytes one occupancy is charged for: the envelopes plus the per-row allowance. */
function chargedBytes(counters: PendingCounters): number {
  return counters.bytes + counters.rows * PENDING_ROW_OVERHEAD_BYTES;
}

/** True when one more row of `envelopeBytes` fits both caps without evicting anything. */
function pendingHasRoom(counters: PendingCounters, envelopeBytes: number): boolean {
  return (
    counters.rows < PENDING_MAX_ROWS &&
    chargedBytes(counters) + envelopeBytes + PENDING_ROW_OVERHEAD_BYTES <= PENDING_MAX_BYTES
  );
}

/** The fuller of the two caps as a percentage, so either one can raise the warning. */
function pressurePercent(counters: PendingCounters): number {
  return Math.max(
    (counters.rows * 100) / PENDING_MAX_ROWS,
    (chargedBytes(counters) * 100) / PENDING_MAX_BYTES
  );
}

/** 30 s, 60 s, 120 s … capped at 15 minutes, each scaled by a jitter in [0.5, 1). */
export function backoffMs(attempts: number): number {
  const exponential = HOT_COPY_BACKOFF_BASE_MS * 2 ** Math.min(attempts - 1, 20);
  return Math.round(Math.min(HOT_COPY_BACKOFF_CAP_MS, exponential) * (0.5 + Math.random() * 0.5));
}

export function getStreamDOStub(
  env: Pick<Env, 'AUDIT_STREAM'>,
  stream: string
): DurableObjectStub<StreamDO> {
  return env.AUDIT_STREAM.get(env.AUDIT_STREAM.idFromName(stream));
}
