import { DurableObject } from 'cloudflare:workers';
import {
  AUDIT_BATCH_MAX_COMPRESSED_BYTES,
  AUDIT_RELAY_SIGNAL_EVENTS,
  decodeAuditBatch,
} from '@kilocode/sts-contracts';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { isStalePastAlarm, shouldReplaceAlarm } from '@kilocode/worker-utils';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type { Env } from '../env';
import { auditDoJurisdiction, auditStreamNs } from '../env';
import {
  ARCHIVE_RETENTION_MS,
  archiveObjectKey,
  readArchivedObjectBounded,
  type ArchivedRead,
} from '../relay/archive';
import { canonicalJson } from '../relay/canonical';
import { deliverAxiom, deliverBatch } from '../relay/direct-archive';
import {
  AckConflictError,
  isEligibleCustodyStream,
  noteAxiomAcked,
  noteCustodyStream,
} from './RegistryDO';
import { assertDoCapability } from './capability-auth';
import { errorName } from '../relay/error-name';
import * as backup from './stream/dead-letter-backup';

/** Legacy custody rows one alarm delivers before it re-arms at once. */
export const LEGACY_DRAIN_ROWS_PER_ALARM = 10;
/** One alarm stops starting legacy rows after about this long and re-arms at once. */
export const LEGACY_DRAIN_BUDGET_MS = 5_000;
/** The safety-net wake kept while any legacy row remains, so a kill mid-run cannot strand it. */
export const LEGACY_DRAIN_WATCHDOG_MS = 5 * 60 * 1000;
/** A failed legacy delivery is retried from the alarm this long after the failed run. */
export const LEGACY_DRAIN_RETRY_MS = 60 * 1000;
/** Lifetime of the one-entry custody registration checkpoint, in memory and storage. */
export const CUSTODY_REGISTRATION_TTL_MS = 24 * 60 * 60 * 1000;

const HOT_STATE_KEY = 'hot_state';
const UNREADABLE_KEY = 'unreadable';
const HOT_COPY_PREFIX = 'hot_copy:';
const HOT_COPY_PARKED_PREFIX = 'hot_copy_parked:';
/** Custody counts are capped: the delete gate only ever compares them against zero. */
const CUSTODY_COUNT_CAP = 1;
const PENDING_STATE_KEY = 'pending_state';
const PENDING_CURSOR_KEY = 'pending_cursor';
const PENDING_COUNTERS_KEY = 'pending_counters';
const PENDING_PREFIX = 'pending:';
const PENDING_PARKED_PREFIX = 'pending_parked:';
const LEGACY_CURSOR_KEY = 'legacy_cursor';
const LEGACY_STREAM_KEY = 'legacy_stream';
const LEGACY_DRAINED_KEY = 'legacy_drained';
const CUSTODY_REGISTRATION_KEY = 'custody_registration';
/** Retained pending rows inspected by one bounded expiry sweep per wake. */
export const RETENTION_SWEEP_ROWS = 64;
const PENDING_SWEEP_KEY = 'pending_sweep_cursor';
/** Compact dead-letter expiry metadata prefix; populated once the backup expiry index is ready. */
const BACKUP_EXPIRY_PREFIX = 'dead_letter_backup_expiry:';

type PendingSweepCursor = {
  pending: string | null;
  pendingDone: boolean;
  parked: string | null;
  parkedDone: boolean;
  nextExpiry: number | null;
};

/**
 * One batch a previous build held because it arrived ahead of a missing range, keyed
 * `pending:<fromSeq, 12 digits>`: its exact envelope, range, content digest and admission time.
 */
type PendingRow = {
  fromSeq: number;
  toSeq: number;
  stream: string;
  digest: string;
  envelope: Uint8Array;
  admittedAt: number;
};

/** Rows and envelope bytes in the legacy pending store, as the previous build accounted them. */
type PendingCounters = { rows: number; bytes: number };

/** Why a previous build could mark one hot-copy row, or `pending` before its first ingest. */
export type HotCopyFailureReason =
  | 'axiom_rejected'
  | 'axiom_refused'
  | 'axiom_unavailable'
  | 'secrets_denied'
  | 'secrets_unavailable'
  | 'archive_unreadable'
  | 'archive_unavailable';

/** One archived range whose Axiom delivery a previous build still owed, keyed by its `toSeq`. */
export type HotStoreGap = {
  stream: string;
  fromSeq: number;
  toSeq: number;
  reason: 'pending' | HotCopyFailureReason;
  recordedAt: string;
};

type DrainLane = { remaining: boolean; failed: boolean };

/**
 * Where each legacy lane's next slice starts: the last key the previous slice attempted, per
 * lane, persisted after every slice. A slice that finds nothing after its cursor wraps to the
 * first key, so rows a slice could not deliver are retried on a later pass without ever hiding
 * the rows behind them. `next` is which lane the next alarm runs first, flipped and persisted
 * at the start of every alarm: one lane's slow first row can spend one alarm's shared deadline,
 * but never two in a row.
 */
type LegacyLane = 'pending' | 'hot';
type LegacyCursor = { pending: string | null; hot: string | null; next: LegacyLane };

/** The durable drained marker: written and logged once, after legacy work reaches zero. */
type LegacyDrained = { stream: string; at: number };

/** One bounded retention scan per lane family, kept separate so the compact index can refresh. */
type PendingExpiryScan = { next: number | null; truncated: boolean };
type RetentionScan = { pending: PendingExpiryScan; backup: PendingExpiryScan };

/** One cold-wake plan shared by the constructor watchdog and the following resume. */
type WakeSnapshot = {
  version: number;
  probe: Promise<{ hasLegacyWork: boolean; pendingEmpty: boolean }>;
  retention: Promise<RetentionScan> | null;
};

/**
 * The single bounded custody registration checkpoint this actor keeps: proof that the registry
 * accepted `stream` under `jurisdiction` at `registeredAt`. Replaced in place, expired after
 * `CUSTODY_REGISTRATION_TTL_MS`, and never written until the registry RPC succeeds.
 */
type CustodyRegistrationCheckpoint = {
  stream: string;
  jurisdiction: ReturnType<typeof auditDoJurisdiction>;
  registeredAt: number;
};

/**
 * The one-way drain of the state the previous relay build left in this object. New queue and
 * direct DLQ deliveries no longer come here: they write directly to R2 and Axiom and ack only
 * after both. New DLQ deliveries reach this object only through the final-attempt
 * `holdDeadLetterBackup` admission path. What remains is three kinds of legacy custody, each
 * finished on its own original terms and then deleted from this object's storage (never from R2):
 *
 * - `pending:` rows, batches held whole because they arrived out of order. Each is validated
 *   (envelope, stream and range identity, canonical content hash) and delivered to both sinks
 *   with `deliverBatch`, in storage order and regardless of sequence order: the missing range a
 *   row once waited for no longer matters. The row is deleted only after both sinks confirm.
 * - `hot_copy:` rows, ranges already in the legacy chain archive whose Axiom copy was still
 *   owed. Each is delivered from its original chain archive object, which is read but never
 *   rewritten or deleted. `hot_copy_parked:` rows are a manual-resend record of the previous
 *   build: they are left exactly as stored and never resent here.
 * - dead-letter backup rows, drained to their existing immutable keys by
 *   `stream/dead-letter-backup`. New rows are admitted only through the final-attempt
 *   `holdDeadLetterBackup` handoff when no sink yet has custody.
 *
 * Failures are logged and retried from the alarm; nothing here pages, orders, or stores a new
 * batch. The class keeps its name so every existing actor, including streams no registry lists,
 * is this code after deploy and drains itself from its stored alarm, its constructor watchdog,
 * or `resumeLegacyDrain`.
 *
 * Quarantined old evidence is never disposed of here: an invalid held row, a `hot_copy_parked:`
 * row, a `pending_parked:` row and a parked dead-letter backup row keep their exact retained
 * bytes. The one-time
 * `legacy_drained` marker therefore means only that no deliverable legacy work remains — while
 * any parked retained bytes remain in an actor, they bar removing this class (and its storage)
 * until an operator has dealt with them.
 */
export class StreamDO extends DurableObject<Env> {
  // Serialises alarm runs and stray previous-build calls inside the instance: R2 and fetch
  // awaits open the input gate, so without it two runs could deliver and delete the same row.
  private drainTail: Promise<unknown> = Promise.resolve();
  // Serialises dead-letter backup state read-modify-writes and alarm arming without ever
  // holding the lock across external network awaits.
  private backupStateTail: Promise<unknown> = Promise.resolve();
  /** The stream this instance already registered in the registry custody inventory. */
  private registeredStream: string | null = null;
  /** The cold-wake plan computed by the constructor and reused by an immediate resume. */
  private wakeSnapshot: WakeSnapshot | null = null;
  /** Advances on every concurrent storage mutation that can invalidate a wake snapshot. */
  private wakeVersion = 0;
  /** When `registeredStream` was accepted, or null for an ineligible name with no checkpoint. */
  private registeredAt: number | null = null;
  /** At most one in-flight registration per actor, shared by overlapping callers. */
  private registrationInFlight: { stream: string; promise: Promise<boolean> } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Any legacy row must keep a wake across eviction: the alarm that would serve it may have
    // been consumed by an unrelated run before this instance was evicted. One bounded listing
    // per lane on cold initialisation only, never trusting a counter a crash could strand.
    void ctx.blockConcurrencyWhile(async () => {
      const snapshot = this.#takeWakeSnapshot();
      if (
        (await snapshot.probe).hasLegacyWork ||
        ((await this.ctx.storage.get(LEGACY_STREAM_KEY)) !== undefined &&
          (await this.ctx.storage.get(LEGACY_DRAINED_KEY)) === undefined)
      ) {
        const scheduled = await this.ctx.storage.getAlarm();
        if (scheduled === null || isStalePastAlarm(scheduled)) {
          await this.ctx.storage.setAlarm(Date.now());
        }
      } else {
        const scan = await this.#snapshotRetentionScan(snapshot);
        const expiryWake = this.#mergeRetentionWake(scan.pending, scan.backup);
        if (expiryWake !== null) await this.#armAt(expiryWake);
        // A negative plan arms no wake, so caching it would hide work retained or parked
        // between the constructor and a later resume. Only a positive plan is reusable.
        else if (this.wakeSnapshot === snapshot) this.wakeSnapshot = null;
      }
    });
  }

  /**
   * Re-arms this actor's drain for the hourly coordinator: an actor whose alarm was lost (or
   * that no listing discovered at deploy) gets a wake now when it still holds legacy work. An
   * actor with no work — for example one the coordinator found only through its old R2 keys,
   * with zero rows ever held — records its one-time drained marker instead. `stream` is
   * optional so previous-build fixtures keep calling it bare; when supplied it must name this
   * object, and a misrouted call changes and marks nothing.
   */
  async resumeLegacyDrain(stream?: string, capability?: string): Promise<void> {
    await assertDoCapability(this.env, 'StreamDO', 'resumeLegacyDrain', stream ?? '', capability);
    return this.#serialiseDrain(async () => {
      let snapshot = this.#takeWakeSnapshot();
      // Detach from the shared field before any await; the local snapshot stays usable only
      // while no concurrent mutation has advanced the wake version.
      this.wakeSnapshot = null;
      try {
        if (stream !== undefined) {
          if (!this.#ownsStream(stream)) {
            console.error(JSON.stringify({ event: 'audit_relay.legacy_resume_misrouted', stream }));
            return;
          }
          await this.#noteStream(stream);
        }
        if (!(await this.#registerCustodyStreams())) throw new Error('custody_registration_failed');
        for (;;) {
          if (snapshot.version !== this.wakeVersion) snapshot = this.#newWakeSnapshot();
          const { hasLegacyWork: legacyWork } = await snapshot.probe;
          if (snapshot.version !== this.wakeVersion) {
            snapshot = this.#newWakeSnapshot();
            continue;
          }
          if (legacyWork) {
            // A retry of this wake must not replace a failed delivery's scheduled backoff.
            await this.#serialiseBackupState(async () => {
              const scheduled = await this.ctx.storage.getAlarm();
              if (scheduled === null || isStalePastAlarm(scheduled)) {
                await this.ctx.storage.setAlarm(Date.now());
              }
            });
            break;
          }
          const hadRetention = snapshot.retention !== null;
          const scan = await this.#snapshotRetentionScan(snapshot);
          if (snapshot.version !== this.wakeVersion) {
            snapshot = this.#newWakeSnapshot();
            continue;
          }
          let expiryWake = this.#mergeRetentionWake(scan.pending, scan.backup);
          if (hadRetention) {
            // A compact expiry index is one bounded metadata read; refresh it rather than
            // reusing a snapshot deadline that may have moved. Raw legacy scans stay shared.
            const indexedBackup = await this.#indexedBackupExpiry();
            if (snapshot.version !== this.wakeVersion) {
              snapshot = this.#newWakeSnapshot();
              continue;
            }
            if (indexedBackup !== undefined) {
              expiryWake = this.#mergeRetentionWake(scan.pending, indexedBackup);
              if (snapshot.version !== this.wakeVersion) {
                snapshot = this.#newWakeSnapshot();
                continue;
              }
            }
          }
          if (expiryWake !== null) await this.#armAt(expiryWake);
          if (snapshot.version !== this.wakeVersion) {
            snapshot = this.#newWakeSnapshot();
            continue;
          }
          await this.#noteDrainedIfDone(snapshot);
          break;
        }
      } finally {
        this.wakeSnapshot = null;
      }
    });
  }

  async alarm(): Promise<void> {
    // The alarm mutates storage across its lanes, so any earlier cold-wake snapshot is stale.
    this.wakeSnapshot = null;
    await this.#serialiseDrain(async () => {
      // Before any storage mutation, re-arm the safety net: the alarm that woke this run is
      // already consumed, so a kill or failed sweep must not strand remaining custody.
      let watchdogDue: number | null = null;
      if (await this.#hasLegacyWork()) {
        watchdogDue = Date.now() + LEGACY_DRAIN_WATCHDOG_MS;
        await this.#armAt(watchdogDue);
      }
      const registered = await this.#registerCustodyStreams();
      let pendingWake: number | null = null;
      let laneDue: number | null = null;
      let backupDue: number | null = null;
      let backupFailed = false;
      let backupError: unknown = null;
      let settled = false;
      let activeLegacyWork = false;
      const parkedExpiries: number[] = [];

      try {
        // Sweep expired retained pending rows before the lanes, so an expired row is purged
        // rather than delivered.
        const pendingSweep = await this.#sweepRetainedPending();
        const deadline = Date.now() + LEGACY_DRAIN_BUDGET_MS;
        const stored = await this.ctx.storage.get<Partial<LegacyCursor>>(LEGACY_CURSOR_KEY);
        const cursor: LegacyCursor = {
          pending: stored?.pending ?? null,
          hot: stored?.hot ?? null,
          next: stored?.next ?? 'pending',
        };
        const firstLane = cursor.next;
        cursor.next = firstLane === 'pending' ? 'hot' : 'pending';
        await this.ctx.storage.put(LEGACY_CURSOR_KEY, cursor);
        const runPending = (): Promise<DrainLane> =>
          this.#drainLane<PendingRow>(
            'pending',
            PENDING_PREFIX,
            cursor,
            deadline,
            (key, row) => this.#deliverPendingRow(key, row, parkedExpiries),
            () => this.#clearPendingBookkeeping()
          );
        const runHot = (): Promise<DrainLane> =>
          this.#drainLane<HotStoreGap>(
            'hot',
            HOT_COPY_PREFIX,
            cursor,
            deadline,
            (key, row) => this.#deliverHotRow(key, row),
            () =>
              Promise.all([
                this.ctx.storage.delete(HOT_STATE_KEY),
                this.ctx.storage.delete(UNREADABLE_KEY),
              ]).then(() => undefined)
          );
        let pending: DrainLane;
        let hot: DrainLane;
        if (firstLane === 'pending') {
          pending = await runPending();
          hot = await runHot();
        } else {
          hot = await runHot();
          pending = await runPending();
        }
        const lanes = [pending, hot];
        activeLegacyWork = lanes.some(lane => lane.remaining || lane.failed);
        const dues: number[] = [];
        if (pendingSweep.more) {
          pendingWake = Date.now();
          await this.#mergePendingSweepExpiry(parkedExpiries);
        } else {
          // Always re-read the post-lane expiry so rows parked during delivery get a wake even
          // when the sweep saw no unexpired rows. On truncation the sweep's exact earliest plus
          // rows parked this run cover whatever the bounded listing could not see.
          const pendingAfter = await this.#earliestPendingExpiry();
          const expiries = [
            ...(pendingAfter.truncated ? [pendingSweep.next] : []),
            pendingAfter.next,
            ...parkedExpiries,
            ...(pendingAfter.truncated && pendingSweep.next === null ? [Date.now()] : []),
          ].filter((wake): wake is number => wake !== null);
          pendingWake = expiries.length > 0 ? Math.min(...expiries) : null;
        }
        if (pendingWake !== null) dues.push(pendingWake);
        if (lanes.some(lane => lane.remaining && !lane.failed)) dues.push(Date.now());
        if (lanes.some(lane => lane.failed)) dues.push(Date.now() + LEGACY_DRAIN_RETRY_MS);
        if (lanes.some(lane => lane.remaining)) dues.push(Date.now() + LEGACY_DRAIN_WATCHDOG_MS);
        laneDue = dues.length > 0 ? Math.min(...dues) : null;
        if (laneDue !== null) await this.#armAt(laneDue);
        settled = true;
      } finally {
        // The backup lane is retention only and runs even when a drain lane threw, so a stuck
        // stream never holds a dead letter's bytes back from R2.
        const retained = await this.ctx.storage.get<backup.BackupCounters>(
          backup.DEAD_LETTER_BACKUP_COUNTERS_KEY
        );
        try {
          backupDue = await backup.drain(this.#backupContext(), retained);
          if (backupDue !== null) await this.#armAt(backupDue);
        } catch (error) {
          // A failed backfill or sweep must leave a continuation armed even for parked-only rows
          // whose counters otherwise need no legacy watchdog. Back off like the legacy lanes so a
          // persistent failure does not hot-loop the alarm.
          await this.#armAt(Date.now() + LEGACY_DRAIN_RETRY_MS);
          backupFailed = true;
          backupError = error;
        }
      }
      if (backupFailed) throw backupError;
      if (settled && watchdogDue !== null && !activeLegacyWork) {
        // The run purged or drained everything the legacy watchdog was protecting: replace its
        // wake with any remaining retention expiry, or no wake at all.
        await this.#serialiseBackupState(async () => {
          if ((await this.ctx.storage.getAlarm()) !== watchdogDue) return;
          const remaining = [pendingWake, backupDue].filter(
            (wake): wake is number => wake !== null
          );
          if (remaining.length > 0) await this.ctx.storage.setAlarm(Math.min(...remaining));
          else await this.ctx.storage.deleteAlarm();
        });
      }
      if (registered) await this.#noteDrainedIfDone();
    });
  }

  /** Persists newly parked expiries into an in-progress sweep so its completion wake sees them. */
  async #mergePendingSweepExpiry(expiries: number[]): Promise<void> {
    if (expiries.length === 0) return;
    await this.#serialiseBackupState(async () => {
      const saved = await this.ctx.storage.get<PendingSweepCursor>(PENDING_SWEEP_KEY);
      if (saved === undefined) return;
      const earliest = Math.min(...expiries);
      const nextExpiry =
        saved.nextExpiry === null ? earliest : Math.min(saved.nextExpiry, earliest);
      if (nextExpiry === saved.nextExpiry) return;
      await this.ctx.storage.put<PendingSweepCursor>(PENDING_SWEEP_KEY, { ...saved, nextExpiry });
    });
  }

  /**
   * Earliest retention expiry across legacy pending/parked rows, bounded for wake planners.
   * A malformed row or one missing `admittedAt` asks for an immediate wake so the first sweep
   * stamps or removes it instead of inventing an unpersisted deadline.
   */
  async #earliestPendingExpiry(
    skipPending = false
  ): Promise<{ next: number | null; truncated: boolean }> {
    const now = Date.now();
    const [pending, parked] = await Promise.all([
      skipPending
        ? Promise.resolve(new Map<string, Partial<PendingRow>>())
        : this.ctx.storage.list<Partial<PendingRow>>({
            prefix: PENDING_PREFIX,
            limit: RETENTION_SWEEP_ROWS,
          }),
      this.ctx.storage.list<Partial<PendingRow>>({
        prefix: PENDING_PARKED_PREFIX,
        limit: RETENTION_SWEEP_ROWS,
      }),
    ]);
    let next: number | null = null;
    let immediate = false;
    for (const rows of [pending, parked]) {
      for (const row of rows.values()) {
        if (!row || typeof row !== 'object') {
          immediate = true;
          continue;
        }
        const admittedAt =
          typeof row.admittedAt === 'number' && Number.isFinite(row.admittedAt)
            ? row.admittedAt
            : null;
        if (admittedAt === null) {
          immediate = true;
          continue;
        }
        const expiry = admittedAt + ARCHIVE_RETENTION_MS;
        next = next === null ? expiry : Math.min(next, expiry);
      }
    }
    if (immediate) next = next === null ? now : Math.min(next, now);
    return {
      next,
      truncated: pending.size >= RETENTION_SWEEP_ROWS || parked.size >= RETENTION_SWEEP_ROWS,
    };
  }

  /** Merges bounded expiry scans into one wake, keeping the immediate-wake truncation guard. */
  #mergeRetentionWake(pending: PendingExpiryScan, backupExpiry: PendingExpiryScan): number | null {
    if (pending.truncated || backupExpiry.truncated) return Date.now();
    const wakes = [pending.next, backupExpiry.next].filter((wake): wake is number => wake !== null);
    return wakes.length > 0 ? Math.min(...wakes) : null;
  }

  /** Creates a wake plan pinned to the current mutation version. */
  #newWakeSnapshot(): WakeSnapshot {
    const probe = this.#probeLegacyWork();
    // Keep the single shared promise's rejection observed even when a caller only awaits one
    // branch, so a failed storage scan never becomes an unhandled rejection.
    void probe.catch(() => {});
    return {
      version: this.wakeVersion,
      probe,
      retention: null,
    };
  }

  /** The constructor's wake plan, created lazily once per wake. */
  #takeWakeSnapshot(): WakeSnapshot {
    if (this.wakeSnapshot === null) this.wakeSnapshot = this.#newWakeSnapshot();
    return this.wakeSnapshot;
  }

  /** Invalidates the shared snapshot and marks any detached local snapshot stale. */
  #invalidateWakeSnapshot(): void {
    this.wakeVersion += 1;
    this.wakeSnapshot = null;
  }

  /** Lazily shares one expiry scan within a wake snapshot, skipping a proved-empty pending lane. */
  #snapshotRetentionScan(snapshot: WakeSnapshot): Promise<RetentionScan> {
    if (snapshot.retention === null) {
      snapshot.retention = (async () => {
        const { pendingEmpty } = await snapshot.probe;
        const [pending, backupExpiry] = await Promise.all([
          this.#earliestPendingExpiry(pendingEmpty),
          backup.earliestBackupExpiry(this.ctx.storage),
        ]);
        return { pending, backup: backupExpiry };
      })();
    }
    return snapshot.retention;
  }

  /**
   * Re-reads the compact dead-letter expiry index when it is populated, so a reused cold-wake
   * snapshot cannot arm a stale backup deadline. Raw legacy scans stay shared by the snapshot.
   */
  async #indexedBackupExpiry(): Promise<PendingExpiryScan | undefined> {
    const listed = await this.ctx.storage.list({ prefix: BACKUP_EXPIRY_PREFIX, limit: 1 });
    if (listed.size === 0) return undefined;
    return backup.earliestBackupExpiry(this.ctx.storage);
  }

  /**
   * Bounded sweep of retained legacy `pending:` and `pending_parked:` rows. Expired rows are
   * purged and active pending counters released atomically; malformed legacy rows without an
   * `admittedAt` are stamped with now so they receive a bounded deadline on first sweep. Returns
   * the cursor continuation (immediate wake) or the earliest remaining expiry.
   */
  async #sweepRetainedPending(): Promise<{ next: number | null; more: boolean }> {
    const now = Date.now();
    return this.#serialiseBackupState(async () => {
      const storage = this.ctx.storage;
      const saved = await storage.get<PendingSweepCursor>(PENDING_SWEEP_KEY);
      let nextExpiry = saved?.nextExpiry ?? null;
      let counters = await storage.get<PendingCounters>(PENDING_COUNTERS_KEY);
      let countersChanged = false;
      const deletes: string[] = [];
      const writes: Array<{ key: string; value: unknown }> = [];
      const logs: string[] = [];

      const sweepLane = async (
        prefix: string,
        active: boolean,
        after: string | null,
        done: boolean
      ): Promise<{ cursor: string | null; done: boolean; more: boolean }> => {
        if (done) return { cursor: null, done: true, more: false };
        const listed = await storage.list<Partial<PendingRow> & Record<string, unknown>>({
          prefix,
          limit: RETENTION_SWEEP_ROWS + 1,
          ...(after !== null ? { startAfter: after } : {}),
        });
        const all = [...listed.entries()];
        const entries = all.slice(0, RETENTION_SWEEP_ROWS);
        const more = all.length > RETENTION_SWEEP_ROWS;
        for (const [entryKey, raw] of entries) {
          if (!raw || typeof raw !== 'object') {
            deletes.push(entryKey);
            if (active) {
              counters ??= { rows: 0, bytes: 0 };
              counters.rows = Math.max(0, counters.rows - 1);
              countersChanged = true;
            }
            continue;
          }
          let admittedAt =
            typeof raw.admittedAt === 'number' && Number.isFinite(raw.admittedAt)
              ? raw.admittedAt
              : null;
          if (admittedAt === null) {
            admittedAt = now;
            writes.push({ key: entryKey, value: { ...raw, admittedAt } });
          }
          const expiry = admittedAt + ARCHIVE_RETENTION_MS;
          if (now >= expiry) {
            deletes.push(entryKey);
            const bytes = raw.envelope instanceof Uint8Array ? raw.envelope.byteLength : 0;
            if (active) {
              counters ??= { rows: 0, bytes: 0 };
              counters.rows = Math.max(0, counters.rows - 1);
              counters.bytes = Math.max(0, counters.bytes - bytes);
              countersChanged = true;
            }
            logs.push(
              pendingExpiryLog(raw, active ? 'pending' : 'pending_parked', admittedAt, now)
            );
          } else {
            nextExpiry = nextExpiry === null ? expiry : Math.min(nextExpiry, expiry);
          }
        }
        return {
          cursor: more && entries.length > 0 ? entries[entries.length - 1][0] : null,
          done: !more,
          more,
        };
      };

      const pendingLane = await sweepLane(
        PENDING_PREFIX,
        true,
        saved?.pending ?? null,
        saved?.pendingDone ?? false
      );
      const parkedLane = await sweepLane(
        PENDING_PARKED_PREFIX,
        false,
        saved?.parked ?? null,
        saved?.parkedDone ?? false
      );
      if (countersChanged && counters !== undefined) {
        writes.push({ key: PENDING_COUNTERS_KEY, value: counters });
      }
      const more = pendingLane.more || parkedLane.more;
      if (more) {
        writes.push({
          key: PENDING_SWEEP_KEY,
          value: {
            pending: pendingLane.done ? null : pendingLane.cursor,
            pendingDone: pendingLane.done,
            parked: parkedLane.done ? null : parkedLane.cursor,
            parkedDone: parkedLane.done,
            nextExpiry,
          } satisfies PendingSweepCursor,
        });
      } else if (saved !== undefined) {
        deletes.push(PENDING_SWEEP_KEY);
      }
      if (deletes.length > 0 || writes.length > 0) {
        // One synchronous batch: row removals, stamps, counters and cursor commit together.
        await Promise.all([
          ...deletes.map(key => storage.delete(key)),
          ...writes.map(({ key, value }) => storage.put(key, value)),
        ]);
      }
      for (const line of logs) console.warn(line);
      return { next: more ? null : nextExpiry, more };
    });
  }

  #backupContext(): backup.BackupContext {
    return {
      storage: this.ctx.storage,
      bucket: this.env.AUDIT_ARCHIVE,
      ownsStream: name => this.#ownsStream(name),
      noteStream: async name => {
        await this.#registerCustody(name);
      },
      serialiseState: work => this.#serialiseBackupState(work),
      backoffMs,
    };
  }

  #serialiseDrain<T>(work: () => Promise<T>): Promise<T> {
    const run = this.drainTail.then(work, work);
    this.drainTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  #serialiseBackupState<T>(work: () => Promise<T>): Promise<T> {
    const run = this.backupStateTail.then(work, work);
    this.backupStateTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * One bounded slice of one legacy lane, shared by the pending and hot-copy drains. The slice
   * starts after the lane's persisted cursor (the last key the previous slice attempted) and
   * attempts at most `LEGACY_DRAIN_ROWS_PER_ALARM` rows within the alarm's deadline, always
   * attempting its first row. The cursor is persisted after the slice — as the last attempted
   * key, or null once the lane is empty — so a slice full of corrupt or rejected rows advances
   * past them and the next alarm reaches their successors; a slice that finds nothing after
   * its cursor wraps to the first key, where those rows are retried. A row counts delivered
   * only once `deliver` has removed it; everything else stays exactly as stored.
   */
  async #drainLane<Row extends { stream: string }>(
    lane: LegacyLane,
    prefix: string,
    cursor: LegacyCursor,
    deadline: number,
    deliver: (key: string, row: Row) => Promise<boolean>,
    clearBookkeeping: () => Promise<void>
  ): Promise<DrainLane> {
    const after = cursor[lane];
    let listed = await this.ctx.storage.list<Row>({
      prefix,
      limit: LEGACY_DRAIN_ROWS_PER_ALARM + 1,
      ...(after !== null ? { startAfter: after } : {}),
    });
    if (listed.size === 0 && after !== null) {
      listed = await this.ctx.storage.list<Row>({
        prefix,
        limit: LEGACY_DRAIN_ROWS_PER_ALARM + 1,
      });
    }
    const entries = [...listed.entries()];
    if (entries.length === 0) {
      cursor[lane] = null;
      await this.ctx.storage.put(LEGACY_CURSOR_KEY, cursor);
      await clearBookkeeping();
      return { remaining: false, failed: false };
    }

    let failed = false;
    let attempted = 0;
    let lastAttempted: string | null = null;
    for (const [key, row] of entries.slice(0, LEGACY_DRAIN_ROWS_PER_ALARM)) {
      if (attempted > 0 && Date.now() >= deadline) break;
      attempted += 1;
      lastAttempted = key;
      if (!(await deliver(key, row))) failed = true;
    }
    cursor[lane] = lastAttempted;
    await this.ctx.storage.put(LEGACY_CURSOR_KEY, cursor);

    const remaining = (await this.ctx.storage.list({ prefix, limit: 1 })).size > 0;
    if (!remaining) {
      cursor[lane] = null;
      await this.ctx.storage.put(LEGACY_CURSOR_KEY, cursor);
      await clearBookkeeping();
    }
    return { remaining, failed };
  }

  /**
   * Delivers one held `pending:` row to both sinks with no sequence condition: a row the
   * previous build held behind a gap migrates now. True only once `deliverBatch` has proved
   * both sinks and the row is deleted; any failure or invalid row stays exactly as stored for
   * the retry wake.
   */
  async #deliverPendingRow(
    key: string,
    row: PendingRow,
    parkedExpiries: number[]
  ): Promise<boolean> {
    const now = Date.now();
    if (!row || typeof row !== 'object') {
      await this.#purgeRetainedPendingRow(key, row, null, now);
      return true;
    }
    const admittedAt =
      typeof row.admittedAt === 'number' && Number.isFinite(row.admittedAt) ? row.admittedAt : null;
    // A pending row beyond the sweep page must still expire before delivery: never write a
    // row past its retention window to a permanent sink.
    if (admittedAt !== null && now >= admittedAt + ARCHIVE_RETENTION_MS) {
      await this.#purgeRetainedPendingRow(key, row, admittedAt, now);
      return true;
    }
    const batch = await this.#validPendingBatch(key, row);
    if (batch === null) return false;
    await this.#noteStream(row.stream);
    try {
      const { archive } = await deliverBatch(this.env, batch);
      await this.#removePendingRow(key, row);
      console.log(
        JSON.stringify({
          event: 'audit_relay.legacy_pending_delivered',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          archive,
        })
      );
      return true;
    } catch (error) {
      if (error instanceof AckConflictError || errorName(error) === 'AckConflictError') {
        // This range was already acked with different content: re-delivering it on every
        // alarm can never reconcile the digests. Park the row exactly as stored under
        // `pending_parked:` (never resent, keeper of its evidence) and remove it from the
        // live pending lane with its accounting in `removePendingRow`, so the alarm stops
        // retrying it forever.
        return this.#parkAckConflict(
          async () => {
            const parked: PendingRow = admittedAt === null ? { ...row, admittedAt: now } : row;
            await this.ctx.storage.put(pendingParkedKey(row.fromSeq), parked);
            parkedExpiries.push((admittedAt ?? now) + ARCHIVE_RETENTION_MS);
            await this.#removePendingRow(key, row);
          },
          'audit_relay.legacy_pending_failed',
          'audit_relay.legacy_pending_ack_conflict_parked',
          row
        );
      }
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_pending_failed',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          error: errorName(error),
        })
      );
      return false;
    }
  }

  /** Parks an ack-conflicted row and logs the lane's failed or parked event for its outcome. */
  async #parkAckConflict(
    park: () => Promise<void>,
    failedEvent: string,
    parkedEvent: string,
    row: { stream: string; fromSeq: number; toSeq: number }
  ): Promise<boolean> {
    const fields = { stream: row.stream, fromSeq: row.fromSeq, toSeq: row.toSeq };
    try {
      await park();
    } catch (parkError) {
      console.error(JSON.stringify({ event: failedEvent, ...fields, error: errorName(parkError) }));
      return false;
    }
    console.error(JSON.stringify({ event: parkedEvent, ...fields }));
    return true;
  }

  /**
   * The batch a held row may deliver, or null when the row is not intact: its key must be its own
   * `fromSeq` key in this (the owning) object, the envelope must decode to the row's stream and
   * range, and that batch's canonical hash must equal the digest stored with the row. An invalid
   * row is logged and kept byte for byte, never delivered and never dropped.
   */
  async #validPendingBatch(key: string, row: PendingRow): Promise<AuditBatch | null> {
    const invalid = (reason: string): null => {
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_pending_invalid',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          reason,
        })
      );
      return null;
    };
    if (
      !(row.envelope instanceof Uint8Array) ||
      row.envelope.byteLength > AUDIT_BATCH_MAX_COMPRESSED_BYTES ||
      key !== pendingKey(row.fromSeq) ||
      !Number.isSafeInteger(row.fromSeq) ||
      !Number.isSafeInteger(row.toSeq)
    ) {
      return invalid('payload');
    }
    let batch: AuditBatch;
    try {
      batch = await decodeAuditBatch(row.envelope);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_pending_invalid',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          reason: 'undecodable',
          error: errorName(error),
        })
      );
      return null;
    }
    if (batch.stream !== row.stream || batch.fromSeq !== row.fromSeq || batch.toSeq !== row.toSeq) {
      return invalid('identity');
    }
    if (!this.#ownsStream(row.stream)) return invalid('identity');
    if ((await sha256Hex(canonicalJson(batch))) !== row.digest) return invalid('digest');
    return batch;
  }

  /**
   * Removes one delivered row and its accounting in one atomic write. Only the row's own key is
   * deleted: R2 objects are evidence and are never deleted by this drain.
   */
  async #removePendingRow(key: string, row: PendingRow): Promise<void> {
    const counters = (await this.ctx.storage.get<PendingCounters>(PENDING_COUNTERS_KEY)) ?? {
      rows: 0,
      bytes: 0,
    };
    await Promise.all([
      this.ctx.storage.delete(key),
      this.ctx.storage.put<PendingCounters>(PENDING_COUNTERS_KEY, {
        rows: Math.max(0, counters.rows - 1),
        bytes: Math.max(0, counters.bytes - row.envelope.byteLength),
      }),
    ]);
  }

  /**
   * Purges one retained pending row past its window (or a malformed non-object entry) together
   * with its accounting and logs only metadata.
   */
  async #purgeRetainedPendingRow(
    key: string,
    row: unknown,
    admittedAt: number | null,
    now: number
  ): Promise<void> {
    const envelope =
      row && typeof row === 'object' ? (row as Partial<PendingRow>).envelope : undefined;
    const bytes = envelope instanceof Uint8Array ? envelope.byteLength : 0;
    await this.#serialiseBackupState(async () => {
      const counters = (await this.ctx.storage.get<PendingCounters>(PENDING_COUNTERS_KEY)) ?? {
        rows: 0,
        bytes: 0,
      };
      await Promise.all([
        this.ctx.storage.delete(key),
        this.ctx.storage.put<PendingCounters>(PENDING_COUNTERS_KEY, {
          rows: Math.max(0, counters.rows - 1),
          bytes: Math.max(0, counters.bytes - bytes),
        }),
      ]);
    });
    console.warn(pendingExpiryLog(row, 'pending', admittedAt, now));
  }

  /** Deletes the previous build's pending bookkeeping once no held row remains. */
  async #clearPendingBookkeeping(): Promise<void> {
    await Promise.all([
      this.ctx.storage.delete(PENDING_COUNTERS_KEY),
      this.ctx.storage.delete(PENDING_STATE_KEY),
      this.ctx.storage.delete(PENDING_CURSOR_KEY),
    ]);
  }

  /**
   * Delivers one owed `hot_copy:` row from its original legacy chain archive object. The
   * archive object is only read; its bytes stay as the previous build wrote them. True only
   * once Axiom has proved the ingest and the row is deleted; a missing, corrupt or mismatched
   * archive object keeps the row for the retry wake (logged, never parked here).
   * `hot_copy_parked:` rows are not listed by the lane and never resent.
   */
  async #deliverHotRow(key: string, row: HotStoreGap): Promise<boolean> {
    const batch = await this.#legacyHotBatch(key, row);
    if (batch === null) return false;
    await this.#noteStream(row.stream);
    try {
      // Axiom only: the range is already archived in its legacy chain object, and no new R2
      // object is written for it.
      await deliverAxiom(this.env, batch);
      await noteAxiomAcked(this.env, batch.stream, batch.fromSeq, batch.toSeq, {
        digest: await sha256Hex(canonicalJson(batch)),
        key: archiveObjectKey(batch.stream, batch.toSeq),
        ackedAt: Date.now(),
      });
      await this.ctx.storage.delete(key);
      console.log(
        JSON.stringify({
          event: 'audit_relay.legacy_hot_copy_delivered',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
        })
      );
      return true;
    } catch (error) {
      if (error instanceof AckConflictError || errorName(error) === 'AckConflictError') {
        // This range was already acked with different content: re-posting it to Axiom on
        // every alarm can never reconcile the digests. Park the row exactly as stored
        // under `hot_copy_parked:` (never resent, keeper of its evidence) and delete it
        // from the live retry lane, so the alarm stops re-posting it forever.
        return this.#parkAckConflict(
          async () => {
            await this.ctx.storage.put(hotCopyParkedKey(row.toSeq), row);
            await this.ctx.storage.delete(key);
          },
          'audit_relay.legacy_hot_copy_failed',
          'audit_relay.legacy_hot_copy_ack_conflict',
          row
        );
      }
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_hot_copy_failed',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          error: errorName(error),
        })
      );
      return false;
    }
  }

  /**
   * The archived batch one owed row may deliver, or null: the row must be stored under its own
   * `toSeq` key in this (the owning) object, and the bounded read of its legacy chain archive
   * object must decode to the row's exact stream and range. A read failure is logged and the
   * row stays for the retry wake.
   */
  async #legacyHotBatch(key: string, row: HotStoreGap): Promise<AuditBatch | null> {
    const invalid = (reason: string): null => {
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_hot_copy_invalid',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          reason,
        })
      );
      return null;
    };
    if (
      key !== hotCopyKey(row.toSeq) ||
      !Number.isSafeInteger(row.fromSeq) ||
      !Number.isSafeInteger(row.toSeq) ||
      !this.#ownsStream(row.stream)
    ) {
      return invalid('identity');
    }
    let read: ArchivedRead;
    try {
      read = await readArchivedObjectBounded(
        this.env.AUDIT_ARCHIVE,
        archiveObjectKey(row.stream, row.toSeq)
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'audit_relay.legacy_hot_copy_invalid',
          stream: row.stream,
          fromSeq: row.fromSeq,
          toSeq: row.toSeq,
          reason: 'archive_unavailable',
          error: errorName(error),
        })
      );
      return null;
    }
    if (read.kind !== 'ok') return invalid(read.kind);
    const { batch } = read.object;
    if (batch.stream !== row.stream || batch.fromSeq !== row.fromSeq || batch.toSeq !== row.toSeq) {
      return invalid('identity');
    }
    return batch;
  }

  /**
   * Admits one final-attempt dead letter into backup custody (see
   * `stream/dead-letter-backup.hold`): the queue calls this only when its last DLQ delivery
   * proved no R2 write, and acks only on a `held` outcome. On admission this actor remembers
   * the stream and arms an immediate alarm, so the shared drain writes the exact bytes to R2.
   */
  async holdDeadLetterBackup(
    input: backup.DeadLetterBackupInput,
    capability?: string
  ): Promise<backup.DeadLetterBackupAdmission> {
    const objectName = input.owner ?? backup.UNKNOWN_STREAM_OBJECT;
    await assertDoCapability(this.env, 'StreamDO', 'holdDeadLetterBackup', objectName, capability);
    this.#invalidateWakeSnapshot();
    const outcome = await backup.hold(this.#backupContext(), input);
    this.#invalidateWakeSnapshot();
    if (outcome.kind === 'held') {
      try {
        await this.#noteStream(input.owner ?? backup.UNKNOWN_STREAM_OBJECT);
      } finally {
        await this.#armAt(Date.now());
      }
    }
    return outcome;
  }

  /**
   * This actor's retained-custody counts for the delete gate's sweep log: parked
   * manual-resend records (`hot_copy_parked:`), and everything whose Axiom copy is not
   * proven — owed hot copies, held pending batches and dead-letter backup rows. Counts
   * are capped; only zero-vs-nonzero is consumed.
   */
  async custodyCounts(
    stream?: string,
    capability?: string
  ): Promise<{ hotCopyParked: number; axiomOwed: number }> {
    await assertDoCapability(this.env, 'StreamDO', 'custodyCounts', stream ?? '', capability);
    if (stream !== undefined && !this.#ownsStream(stream)) {
      throw new Error('wrong stream object');
    }
    const [parked, pendingParked, hot, pending, counters] = await Promise.all([
      this.ctx.storage.list({ prefix: HOT_COPY_PARKED_PREFIX, limit: CUSTODY_COUNT_CAP }),
      this.ctx.storage.list({ prefix: PENDING_PARKED_PREFIX, limit: CUSTODY_COUNT_CAP }),
      this.ctx.storage.list({ prefix: HOT_COPY_PREFIX, limit: CUSTODY_COUNT_CAP }),
      this.ctx.storage.list({ prefix: PENDING_PREFIX, limit: CUSTODY_COUNT_CAP }),
      this.ctx.storage.get<backup.BackupCounters>(backup.DEAD_LETTER_BACKUP_COUNTERS_KEY),
    ]);
    return {
      // Both parked lanes are retained evidence barring class removal; the field name is
      // the pre-existing gate total over parked rows.
      hotCopyParked: parked.size + pendingParked.size,
      axiomOwed: hot.size + pending.size + (counters?.rows ?? 0),
    };
  }

  /**
   * Registers `stream` in the registry's custody inventory, restoring a valid
   * `custody_registration` checkpoint or persisting a new one after the RPC, so the
   * delete-gate sweep cannot miss a stream whose rows live only in this object. A failed
   * registration never blocks a drain: the row stays owed here and a later wake registers again.
   */
  async #registerCustody(stream: string): Promise<boolean> {
    if (this.#inMemoryRegistrationValid(stream)) return true;
    // A name the registry would silently reject is never checkpointed; keep the old local
    // success behavior without pretending the registry accepted it.
    if (!isEligibleCustodyStream(stream)) {
      this.registeredStream = stream;
      this.registeredAt = null;
      return true;
    }
    for (;;) {
      if (this.#inMemoryRegistrationValid(stream)) return true;
      const checkpoint = await this.ctx.storage.get<unknown>(CUSTODY_REGISTRATION_KEY);
      if (this.#validCheckpoint(checkpoint, Date.now()) && checkpoint.stream === stream) {
        this.registeredStream = checkpoint.stream;
        this.registeredAt = checkpoint.registeredAt;
        return true;
      }
      const inFlight = this.registrationInFlight;
      if (inFlight !== null) {
        if (inFlight.stream === stream) return inFlight.promise;
        await inFlight.promise;
        continue;
      }
      const attempt = this.#performCustodyRegistration(stream);
      this.registrationInFlight = { stream, promise: attempt };
      try {
        return await attempt;
      } finally {
        if (this.registrationInFlight?.promise === attempt) this.registrationInFlight = null;
      }
    }
  }

  /** True while this instance holds a live registration for `stream`; expires the fast path. */
  #inMemoryRegistrationValid(stream: string): boolean {
    if (this.registeredStream !== stream) return false;
    if (this.registeredAt === null) return true;
    if (Date.now() - this.registeredAt < CUSTODY_REGISTRATION_TTL_MS) return true;
    this.registeredStream = null;
    this.registeredAt = null;
    return false;
  }

  async #performCustodyRegistration(stream: string): Promise<boolean> {
    try {
      await noteCustodyStream(this.env, stream);
      const checkpoint: CustodyRegistrationCheckpoint = {
        stream,
        jurisdiction: auditDoJurisdiction(this.env),
        registeredAt: Date.now(),
      };
      // The durable checkpoint proves registration across eviction, so persist it before the
      // in-memory success state. A failed local write leaves registration retryable.
      await this.ctx.storage.put(CUSTODY_REGISTRATION_KEY, checkpoint);
      this.registeredStream = stream;
      this.registeredAt = checkpoint.registeredAt;
      return true;
    } catch (error) {
      this.registeredStream = null;
      this.registeredAt = null;
      try {
        await this.ctx.storage.delete(CUSTODY_REGISTRATION_KEY);
      } catch {
        // The checkpoint is only an optimization; keep the original failure and retry path.
      }
      console.error(
        JSON.stringify({
          event: AUDIT_RELAY_SIGNAL_EVENTS.custodyRegisterFailed,
          stream,
          error: errorName(error),
        })
      );
      await this.#armAt(Date.now() + LEGACY_DRAIN_RETRY_MS);
      return false;
    }
  }

  /** Whether a stored checkpoint still proves this actor's registration of an owned stream. */
  #validCheckpoint(value: unknown, now: number): value is CustodyRegistrationCheckpoint {
    if (value === null || typeof value !== 'object') return false;
    const checkpoint = value as Partial<CustodyRegistrationCheckpoint>;
    if (!isEligibleCustodyStream(checkpoint.stream) || !this.#ownsStream(checkpoint.stream))
      return false;
    if (checkpoint.jurisdiction !== auditDoJurisdiction(this.env)) return false;
    if (typeof checkpoint.registeredAt !== 'number' || !Number.isFinite(checkpoint.registeredAt))
      return false;
    const age = now - checkpoint.registeredAt;
    return age >= 0 && age < CUSTODY_REGISTRATION_TTL_MS;
  }

  async #registerCustodyStreams(): Promise<boolean> {
    if (this.registeredStream !== null && this.#inMemoryRegistrationValid(this.registeredStream)) {
      return true;
    }
    const now = Date.now();
    const checkpoint = await this.ctx.storage.get<unknown>(CUSTODY_REGISTRATION_KEY);
    if (this.#validCheckpoint(checkpoint, now)) {
      this.registeredStream = checkpoint.stream;
      this.registeredAt = checkpoint.registeredAt;
      return true;
    }
    if (checkpoint !== undefined) {
      // Expired, misrouted, or from another jurisdiction: invalidate before re-registering.
      await this.ctx.storage.delete(CUSTODY_REGISTRATION_KEY);
    }
    this.registeredStream = null;
    this.registeredAt = null;
    const noted = await this.ctx.storage.get<string>(LEGACY_STREAM_KEY);
    if (noted !== undefined && this.#ownsStream(noted)) return this.#registerCustody(noted);
    for (const prefix of [
      PENDING_PREFIX,
      PENDING_PARKED_PREFIX,
      HOT_COPY_PREFIX,
      HOT_COPY_PARKED_PREFIX,
    ]) {
      const stream = await this.#findOwnedCustodyStream(prefix, row => row?.stream);
      if (stream !== null) return this.#registerCustody(stream);
    }
    // Once the expiry index is complete, parked custody discovery reads compact metadata only;
    // during legacy backfill it keeps scanning raw conflict rows so registration still retries.
    const indexed = await backup.indexedParkedBackupCustodyStream(this.ctx.storage, name =>
      this.#ownsStream(name)
    );
    if (indexed.ready) {
      if (indexed.stream !== null) return this.#registerCustody(indexed.stream);
      return true;
    }
    const conflictStream = await this.#findOwnedCustodyStream(
      backup.CONFLICT_PREFIX,
      row => row?.owner ?? backup.UNKNOWN_STREAM_OBJECT
    );
    if (conflictStream !== null) return this.#registerCustody(conflictStream);
    return true;
  }

  /** Scans a custody prefix page by page, returning the first stream owned by this actor. */
  async #findOwnedCustodyStream(
    prefix: string,
    extract: (row: { stream?: unknown; owner?: unknown }) => unknown
  ): Promise<string | null> {
    let startAfter: string | undefined;
    for (;;) {
      const rows = await this.ctx.storage.list<{ stream?: unknown; owner?: unknown }>({
        prefix,
        limit: LEGACY_DRAIN_ROWS_PER_ALARM,
        startAfter,
      });
      for (const [key, row] of rows) {
        const stream = extract(row);
        if (typeof stream === 'string' && this.#ownsStream(stream)) return stream;
        startAfter = key;
      }
      if (rows.size < LEGACY_DRAIN_ROWS_PER_ALARM) break;
    }
    return null;
  }

  /**
   * Remembers which stream this actor drains, from a validated row or an ownership-checked
   * resume call. The object's id cannot be reversed to a name, so without this an actor that
   * deleted its last row could no longer say whose drain finished.
   */
  async #noteStream(stream: string): Promise<void> {
    if ((await this.ctx.storage.get<string>(LEGACY_STREAM_KEY)) !== stream) {
      await this.ctx.storage.put(LEGACY_STREAM_KEY, stream);
    }
  }

  /**
   * The one-time drained marker, written only after pending work reaches zero and the
   * registry knows the stream. Parked rows stay in place and bar later class removal.
   */
  async #noteDrainedIfDone(snapshot?: WakeSnapshot): Promise<void> {
    if ((await this.ctx.storage.get<LegacyDrained>(LEGACY_DRAINED_KEY)) !== undefined) return;
    const version = this.wakeVersion;
    let checkedVersion = version;
    if (snapshot !== undefined && snapshot.version === version) {
      if ((await snapshot.probe).hasLegacyWork) return;
    } else if (await this.#hasLegacyWork()) {
      return;
    }
    checkedVersion = this.wakeVersion;
    if (checkedVersion !== version && (await this.#hasLegacyWork())) return;
    const stream = this.registeredStream;
    if (stream === null || (await this.ctx.storage.get(LEGACY_STREAM_KEY)) !== stream) return;
    if (this.wakeVersion !== checkedVersion && (await this.#hasLegacyWork())) return;
    await this.ctx.storage.put<LegacyDrained>(LEGACY_DRAINED_KEY, {
      stream,
      at: Date.now(),
    });
    console.log(JSON.stringify({ event: 'audit_relay.legacy_drained', stream, count: 0 }));
  }

  /** Probes both live legacy lanes and backup counters in one bounded pass. */
  async #probeLegacyWork(): Promise<{ hasLegacyWork: boolean; pendingEmpty: boolean }> {
    const [pending, hot, retained] = await Promise.all([
      this.ctx.storage.list({ prefix: PENDING_PREFIX, limit: 1 }),
      this.ctx.storage.list({ prefix: HOT_COPY_PREFIX, limit: 1 }),
      this.ctx.storage.get<backup.BackupCounters>(backup.DEAD_LETTER_BACKUP_COUNTERS_KEY),
    ]);
    return {
      pendingEmpty: pending.size === 0,
      hasLegacyWork: pending.size > 0 || hot.size > 0 || backup.needsWake(retained),
    };
  }

  /** True while this actor holds any legacy row the alarm still owes work to. */
  async #hasLegacyWork(): Promise<boolean> {
    return (await this.#probeLegacyWork()).hasLegacyWork;
  }

  /** This object is the namespace's stable id for `stream`; no network. */
  #ownsStream(stream: string): boolean {
    return this.ctx.id.equals(auditStreamNs(this.env).idFromName(stream));
  }

  /** Moves the one alarm earlier when `due` is sooner; never delays an earlier wake. */
  #armAt(due: number): Promise<void> {
    if (!Number.isFinite(due)) return Promise.resolve();
    return this.#serialiseBackupState(async () => {
      const scheduled = await this.ctx.storage.getAlarm();
      if (shouldReplaceAlarm(scheduled, due)) await this.ctx.storage.setAlarm(due);
    });
  }
}

/** Metadata-only expiry log for a pending or parked pending row; never includes payload bytes. */
function pendingExpiryLog(
  row: unknown,
  reason: 'pending' | 'pending_parked',
  admittedAt: number | null,
  now: number
): string {
  const source: { stream?: unknown; fromSeq?: unknown; toSeq?: unknown } =
    row && typeof row === 'object'
      ? (row as { stream?: unknown; fromSeq?: unknown; toSeq?: unknown })
      : {};
  return JSON.stringify({
    event:
      reason === 'pending'
        ? 'audit_relay.legacy_pending_expired'
        : 'audit_relay.legacy_pending_parked_expired',
    stream: typeof source.stream === 'string' ? source.stream : null,
    fromSeq:
      typeof source.fromSeq === 'number' && Number.isFinite(source.fromSeq) ? source.fromSeq : null,
    toSeq: typeof source.toSeq === 'number' && Number.isFinite(source.toSeq) ? source.toSeq : null,
    reason,
    ageMs: admittedAt === null ? 0 : Math.max(0, now - admittedAt),
  });
}

/** One held row's key: zero-padded so a listing is sequence order, as the previous build wrote it. */
function pendingKey(fromSeq: number): string {
  return `${PENDING_PREFIX}${String(fromSeq).padStart(12, '0')}`;
}

/** One parked held row's key, keyed by its `fromSeq` like the live row it replaces. */
function pendingParkedKey(fromSeq: number): string {
  return `${PENDING_PARKED_PREFIX}${String(fromSeq).padStart(12, '0')}`;
}

/** One owed hot-copy row's key, keyed by its `toSeq` as the previous build wrote it. */
function hotCopyKey(toSeq: number): string {
  return `${HOT_COPY_PREFIX}${String(toSeq).padStart(12, '0')}`;
}

/** One parked hot-copy row's key, keyed by its `toSeq` like the live row it replaces. */
function hotCopyParkedKey(toSeq: number): string {
  return `${HOT_COPY_PARKED_PREFIX}${String(toSeq).padStart(12, '0')}`;
}

/** 30 s, 60 s, 120 s … capped at 15 minutes, each scaled by a jitter in [0.5, 1). */
export function backoffMs(attempts: number): number {
  const capped = Math.min(30_000 * 2 ** Math.max(attempts - 1, 0), 15 * 60 * 1000);
  return Math.floor(capped * (0.5 + Math.random() / 2));
}

export function getStreamDOStub(
  env: Pick<Env, 'AUDIT_STREAM' | 'AUDIT_DO_JURISDICTION'>,
  stream: string
): DurableObjectStub<StreamDO> {
  return auditStreamNs(env).getByName(stream);
}
