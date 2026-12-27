import { AUDIT_RELAY_SIGNAL_EVENTS } from '@kilocode/sts-contracts';
import { ARCHIVE_RETENTION_MS, putImmutableExact, deadLetterKey } from '../../relay/archive';
import type { ArchiveBucket, ExactWriteStage } from '../../relay/archive';

/**
 * Dead-letter backup custody: the exact raw bytes of a dead letter whose create-only R2 write
 * failed, held in its StreamDO's SQLite-backed store until R2 confirms them under their immutable
 * key. Admission (`hold`) is re-enabled for one caller only: the queue's final DLQ attempt, when
 * no sink has custody yet and the message will never be offered again. The queue still decides
 * delivery (it acks only on a proven R2 write or a proven admission here); this lane only holds
 * the bytes and drains them to R2 from the shared alarm. Nothing reads or replays dead-letter
 * objects already in R2, and every outcome is logged rather than paged.
 */

/** The StreamDO that holds bodies with no readable stream, and every refused batch. */
export const UNKNOWN_STREAM_OBJECT = '~unknown';

/**
 * Bounds of one object's backup custody. A queue message is at most 128 KB, so the byte cap binds
 * first for large bodies and the row cap for small ones; both are finite on purpose: a full
 * store refuses the handoff and the dead letter keeps today's path.
 */
export const DEAD_LETTER_BACKUP_MAX_ROWS = 256;
export const DEAD_LETTER_BACKUP_MAX_BYTES = 16 * 1024 * 1024;
export const DEAD_LETTER_BACKUP_ROW_OVERHEAD_BYTES = 512;
/** Larger than any queue message (128 KB), so only a malformed call is refused for size. */
export const DEAD_LETTER_BACKUP_MAX_BODY_BYTES = 256 * 1024;
/** Due rows one wake writes, earliest deadline first, within a row-start budget. */
export const DEAD_LETTER_BACKUP_ROWS_PER_WAKE = 8;
export const DEAD_LETTER_BACKUP_SLICE_BUDGET_MS = 3_000;
/** The wake kept while any row still owes its R2 write, whatever else the alarm did. */
export const DEAD_LETTER_BACKUP_WATCHDOG_MS = 5 * 60 * 1000;
/** A row still failing its R2 write this long after the handoff is logged as stuck, once. */
export const DEAD_LETTER_BACKUP_STUCK_AFTER_MS = 60 * 60 * 1000;
const ROW_PREFIX = 'dead_letter_backup:';
/**
 * The due index: one key per active row, `<prefix><notBefore, 15 digits>:<R2 key>`, so a listing
 * is deadline order and a wake reads only rows that are due. It is written in the same atomic
 * write as the row it points at, so it always names exactly the active rows.
 */
const DUE_PREFIX = 'dead_letter_backup_due:';
const DUE_DIGITS = 15;
export const CONFLICT_PREFIX = 'dead_letter_backup_conflict:';
export const DEAD_LETTER_BACKUP_COUNTERS_KEY = 'dead_letter_backup_counters';
const PAGE_KEY = 'dead_letter_backup_page';
const SWEEP_KEY = 'dead_letter_backup_sweep_cursor';
/** Bounded rows inspected by one expiry sweep page per dead-letter prefix. */
const SWEEP_LIMIT = DEAD_LETTER_BACKUP_MAX_ROWS + 1;

/** What the queue knew about the message when it handed the bytes over; kept for the operator. */
export type DeadLetterDisposition = {
  fate: 'waiting' | 'lost' | 'refused';
  reason: string;
  attempts: number;
  final: boolean;
  stream: string | null;
  fromSeq: number | null;
  toSeq: number | null;
};

export type DeadLetterBackupInput = {
  /** The immutable target key, `deadLetterKey(owner, enqueuedAt, messageId)`. */
  key: string;
  /** The stream whose prefix the key is under, or null for `dead-letter/unknown/`. */
  owner: string | null;
  enqueuedAt: number;
  messageId: string;
  queue: string;
  bytes: Uint8Array;
  disposition: DeadLetterDisposition;
};

type BackupRetry = {
  attempts: number;
  notBefore: number;
  stage: ExactWriteStage | null;
  error: string | null;
  stuck: boolean;
};

type BackupRow = DeadLetterBackupInput & {
  /** A tight copy of the handed-over body. */
  bytes: Uint8Array<ArrayBuffer>;
  size: number;
  digest: string;
  heldAt: number;
  retry: BackupRetry;
};

/**
 * Why a row left the drain: R2 already holds other bytes under its key (`size` or `content`), or
 * the retained row itself no longer matches its digest, key or object (`row_integrity`).
 */
type ParkDetail = 'size' | 'content' | 'row_integrity';

type ConflictRow = BackupRow & { conflict: { detail: ParkDetail; at: number } };

/**
 * Rows (parked rows included) and bytes a previous build charged; `conflicts` are parked rows,
 * never retried; `unpaged` are parked rows a previous build had not yet summarised, which the
 * drain now logs once and clears. One read of this record tells the alarm whether the object
 * needs a wake.
 */
export type BackupCounters = { rows: number; bytes: number; conflicts: number; unpaged: number };

/** The first parked row a previous build had not yet summarised: stream, range and class only. */
type PageSample = {
  stream: string | null;
  fromSeq: number | null;
  toSeq: number | null;
  detail: ParkDetail;
};

/** Parked rows noted since a previous build's last summary, by class. */
type BackupPageState = {
  lastPageAt: number | null;
  conflicts: number;
  invalid: number;
  sample: PageSample | null;
  /** Parked keys not yet summarised; absent on state a previous build wrote. */
  unpagedKeys?: string[];
};

/** Where each dead-letter expiry sweep lane resumes; absent when no sweep is in progress. */
type BackupSweepCursor = {
  active: string | null;
  activeDone: boolean;
  conflicts: string | null;
  conflictsDone: boolean;
  nextExpiry: number | null;
};

/**
 * What one handoff proved: the row is durably held (`held`), the store is at a cap (`full`), the
 * key already holds other bytes or a parked row (`conflict`), or the handoff itself is malformed
 * (`invalid`). Only `held` lets the queue ack as preserved.
 */
export type DeadLetterBackupAdmission =
  | { kind: 'held' }
  | { kind: 'full' }
  | { kind: 'conflict' }
  | { kind: 'invalid' };

export type BackupContext = {
  storage: DurableObjectStorage;
  bucket: ArchiveBucket;
  /** True when this object is `idFromName(name)`; no network. */
  ownsStream(name: string): boolean;
  /** Records an ownership-verified stream in the caller's custody inventory. */
  noteStream(name: string): Promise<void>;
  /** Serialises local backup-state read-modify-writes; never held across network awaits. */
  serialiseState<T>(work: () => Promise<T>): Promise<T>;
  backoffMs(attempts: number): number;
};

function rowKey(key: string): string {
  return `${ROW_PREFIX}${key}`;
}

function conflictKey(key: string): string {
  return `${CONFLICT_PREFIX}${key}`;
}

function dueStart(notBefore: number): string {
  return `${DUE_PREFIX}${String(notBefore).padStart(DUE_DIGITS, '0')}`;
}

function dueKey(notBefore: number, key: string): string {
  return `${dueStart(notBefore)}:${key}`;
}

async function readCounters(storage: DurableObjectStorage): Promise<BackupCounters> {
  return (
    (await storage.get<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY)) ?? {
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
    }
  );
}

async function readPage(storage: DurableObjectStorage): Promise<BackupPageState> {
  return (
    (await storage.get<BackupPageState>(PAGE_KEY)) ?? {
      lastPageAt: null,
      conflicts: 0,
      invalid: 0,
      sample: null,
    }
  );
}

async function listAllRows(
  storage: DurableObjectStorage,
  prefix: string
): Promise<Map<string, unknown>> {
  const rows = new Map<string, unknown>();
  let startAfter: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const listed = await storage.list<unknown>({
      prefix,
      limit: SWEEP_LIMIT,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    const entries = [...listed.entries()];
    for (const [key, value] of entries) rows.set(key, value);
    if (entries.length < SWEEP_LIMIT) return rows;
    startAfter = entries[entries.length - 1][0];
    if (page === 49) throw new Error(`dead_letter_backup_listing_truncated:${prefix}`);
  }
  return rows;
}

async function sha256Bytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** True while any row still owes its R2 write. */
export function hasActiveRows(counters: BackupCounters | undefined): boolean {
  return counters !== undefined && counters.rows > counters.conflicts;
}

/**
 * True while the object owes work to a future wake: an R2 write, or a parked-row summary a
 * previous build left unwritten, which the next drain logs and clears.
 */
export function needsWake(counters: BackupCounters | undefined): boolean {
  return hasActiveRows(counters) || (counters?.unpaged ?? 0) > 0;
}

/** The object and key a handoff must name: the owner's own prefix, in the owner's own object. */
function belongsHere(
  ctx: BackupContext,
  owner: string | null,
  key: string,
  enqueuedAt: number,
  messageId: string
): boolean {
  if (!ctx.ownsStream(owner ?? UNKNOWN_STREAM_OBJECT)) return false;
  if (typeof enqueuedAt !== 'number' || !Number.isFinite(enqueuedAt)) return false;
  return key === deadLetterKey(owner, new Date(enqueuedAt), messageId);
}

/**
 * True when a stored row is intact for `key`: it names that key, belongs to this object, and its
 * own bytes still hash to its digest. A row that fails this is never written or acknowledged.
 */
async function rowIntact(ctx: BackupContext, key: string, row: BackupRow): Promise<boolean> {
  if (row.key !== key) return false;
  if (!belongsHere(ctx, row.owner, row.key, row.enqueuedAt, row.messageId)) return false;
  if (!(row.bytes instanceof Uint8Array) || row.bytes.byteLength !== row.size) return false;
  return (await sha256Bytes(row.bytes)) === row.digest;
}

type HoldInspection =
  | { kind: 'blocked'; outcome: DeadLetterBackupAdmission }
  | { kind: 'admissible'; counters: BackupCounters };

async function inspectHold(
  ctx: BackupContext,
  key: string,
  digest: string,
  size: number
): Promise<HoldInspection> {
  const storage = ctx.storage;
  if ((await storage.get(conflictKey(key))) !== undefined) {
    return { kind: 'blocked', outcome: { kind: 'conflict' } };
  }
  const existing = await storage.get<BackupRow>(rowKey(key));
  if (existing !== undefined) {
    const held = existing.digest === digest && (await rowIntact(ctx, key, existing));
    return { kind: 'blocked', outcome: { kind: held ? 'held' : 'conflict' } };
  }
  const counters = await readCounters(storage);
  if (
    counters.rows >= DEAD_LETTER_BACKUP_MAX_ROWS ||
    counters.bytes + size > DEAD_LETTER_BACKUP_MAX_BYTES
  ) {
    return { kind: 'blocked', outcome: { kind: 'full' } };
  }
  return { kind: 'admissible', counters };
}

/**
 * Admits one dead letter into backup custody: verifies the handoff names this object and its own
 * immutable key, refuses a key that already holds other bytes, enforces the row and byte caps,
 * then writes the row, its due entry and the counters in one batch so the alarm drain finds
 * exactly the held bytes. A repeated handoff of the same bytes is `held` again without
 * double-charging the caps. Never writes to R2 itself; the drain owns that.
 */
export async function hold(
  ctx: BackupContext,
  input: DeadLetterBackupInput
): Promise<DeadLetterBackupAdmission> {
  if (
    !(input.bytes instanceof Uint8Array) ||
    input.bytes.byteLength > DEAD_LETTER_BACKUP_MAX_BODY_BYTES ||
    !belongsHere(ctx, input.owner, input.key, input.enqueuedAt, input.messageId)
  ) {
    return { kind: 'invalid' };
  }
  const bytes = new Uint8Array(input.bytes.byteLength);
  bytes.set(input.bytes);
  const digest = await sha256Bytes(bytes);
  const inspection = await ctx.serialiseState(() =>
    inspectHold(ctx, input.key, digest, bytes.byteLength)
  );
  if (inspection.kind === 'blocked') return inspection.outcome;
  // Register custody before committing the row: a failed registration leaves nothing persisted
  // and a retry re-runs it, while never holding the state lock across the network call.
  await ctx.noteStream(input.owner ?? UNKNOWN_STREAM_OBJECT);
  const result = await ctx.serialiseState(async () => {
    const checked = await inspectHold(ctx, input.key, digest, bytes.byteLength);
    if (checked.kind === 'blocked') return { outcome: checked.outcome, row: null };
    const heldAt = Date.now();
    const row: BackupRow = {
      ...input,
      bytes,
      size: bytes.byteLength,
      digest,
      heldAt,
      retry: { attempts: 0, notBefore: heldAt, stage: null, error: null, stuck: false },
    };
    await Promise.all([
      ctx.storage.put<BackupRow>(rowKey(row.key), row),
      ctx.storage.put<string>(dueKey(heldAt, row.key), row.key),
      ctx.storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        rows: checked.counters.rows + 1,
        bytes: checked.counters.bytes + row.size,
        conflicts: checked.counters.conflicts,
        unpaged: checked.counters.unpaged,
      }),
    ]);
    return { outcome: { kind: 'held' as const }, row };
  });
  if (result.row !== null) {
    console.log(
      JSON.stringify({
        event: AUDIT_RELAY_SIGNAL_EVENTS.deadLetterBackupHeld,
        ...logFields(result.row),
      })
    );
  }
  return result.outcome;
}

function asParkDetail(value: unknown): ParkDetail | null {
  return value === 'size' || value === 'content' || value === 'row_integrity' ? value : null;
}

function asExpiryDetail(value: unknown): ParkDetail | 'legacy' | null {
  if (value === 'legacy') return 'legacy';
  return asParkDetail(value);
}

function logFields(row: unknown) {
  type LogSource = {
    queue?: unknown;
    owner?: unknown;
    disposition?: { fromSeq?: unknown; toSeq?: unknown; fate?: unknown } | null;
  };
  const source: LogSource = row && typeof row === 'object' ? (row as LogSource) : {};
  const disposition =
    source.disposition && typeof source.disposition === 'object' ? source.disposition : undefined;
  const fromSeq = disposition?.fromSeq;
  const toSeq = disposition?.toSeq;
  const fate = disposition?.fate;
  return {
    queue: typeof source.queue === 'string' ? source.queue : null,
    stream: typeof source.owner === 'string' ? source.owner : null,
    fromSeq: typeof fromSeq === 'number' && Number.isFinite(fromSeq) ? fromSeq : null,
    toSeq: typeof toSeq === 'number' && Number.isFinite(toSeq) ? toSeq : null,
    fate: fate === 'waiting' || fate === 'lost' || fate === 'refused' ? fate : null,
  };
}

/** The immutable intake timestamp of a stored row, with fallbacks for previous-build shapes. */
function intakeTimestamp(row: unknown): number | null {
  if (!row || typeof row !== 'object') return null;
  const heldAt = (row as { heldAt?: unknown }).heldAt;
  if (typeof heldAt === 'number' && Number.isFinite(heldAt)) return heldAt;
  const conflict = (row as { conflict?: { at?: unknown } }).conflict;
  if (typeof conflict?.at === 'number' && Number.isFinite(conflict.at)) return conflict.at;
  return null;
}

function rowBytes(row: unknown): number {
  if (!row || typeof row !== 'object') return 0;
  const candidate = row as Partial<BackupRow>;
  const size = candidate.size;
  if (typeof size === 'number' && Number.isFinite(size) && size >= 0) return size;
  return candidate.bytes instanceof Uint8Array ? candidate.bytes.byteLength : 0;
}

function expiryLog(
  row: Partial<BackupRow> & Partial<ConflictRow>,
  reason: 'active' | 'conflict',
  detail: ParkDetail | 'legacy' | null,
  intakeAt: number,
  now: number
): string {
  const storedDetail =
    row && typeof row === 'object' && row.conflict && typeof row.conflict === 'object'
      ? row.conflict.detail
      : null;
  return JSON.stringify({
    event: 'audit_relay.dead_letter_backup_expired',
    ...logFields(row),
    reason,
    detail: asExpiryDetail(detail ?? storedDetail),
    ageMs: Math.max(0, now - intakeAt),
  });
}

/**
 * Earliest retention expiry across dead-letter custody rows, for the cold-start and resume wake
 * planners. A malformed row or one missing its intake timestamp asks for an immediate wake so
 * the first sweep stamps or removes it instead of inventing an unpersisted deadline.
 * When the bounded listing truncates, the caller is told to wake immediately so the alarm sweep
 * continues with its cursor instead of trusting a partial view.
 */
export async function earliestBackupExpiry(
  storage: DurableObjectStorage
): Promise<{ next: number | null; truncated: boolean }> {
  const now = Date.now();
  const [active, conflicts] = await Promise.all([
    storage.list<BackupRow>({ prefix: ROW_PREFIX, limit: SWEEP_LIMIT }),
    storage.list<ConflictRow>({ prefix: CONFLICT_PREFIX, limit: SWEEP_LIMIT }),
  ]);
  let next: number | null = null;
  let immediate = false;
  for (const rows of [active, conflicts]) {
    for (const row of rows.values()) {
      if (!row || typeof row !== 'object') {
        immediate = true;
        continue;
      }
      const at = intakeTimestamp(row);
      if (at === null) {
        immediate = true;
        continue;
      }
      const expiry = at + ARCHIVE_RETENTION_MS;
      next = next === null ? expiry : Math.min(next, expiry);
    }
  }
  if (immediate) next = next === null ? now : Math.min(next, now);
  const truncated = active.size >= SWEEP_LIMIT || conflicts.size >= SWEEP_LIMIT;
  return { next, truncated };
}

/**
 * Moves a row out of the drain: its bytes stay, it is counted against the caps, and it is never
 * retried. Row, due entry, counters and page note are one atomic write.
 */
async function park(
  ctx: BackupContext,
  indexKey: string,
  /** The R2 key the row is stored under; an invalid row's own `key` field is not trusted. */
  key: string,
  row: BackupRow,
  detail: ParkDetail
): Promise<void> {
  // A parked row is retained custody: register its stream once ownership is verified, even
  // though no drain will ever deliver it.
  const owner = row.owner ?? UNKNOWN_STREAM_OBJECT;
  if (ctx.ownsStream(owner)) await ctx.noteStream(owner);
  await ctx.serialiseState(async () => {
    const storage = ctx.storage;
    const [counters, page] = await Promise.all([readCounters(storage), readPage(storage)]);
    const invalid = detail === 'row_integrity';
    const unpagedKeys = page.unpagedKeys ?? [];
    const noted: BackupPageState = {
      lastPageAt: page.lastPageAt,
      conflicts: page.conflicts + (invalid ? 0 : 1),
      invalid: page.invalid + (invalid ? 1 : 0),
      sample: page.sample ?? {
        stream: row.owner,
        fromSeq: row.disposition.fromSeq,
        toSeq: row.disposition.toSeq,
        detail,
      },
      unpagedKeys: unpagedKeys.includes(key) ? unpagedKeys : [...unpagedKeys, key],
    };
    await Promise.all([
      storage.delete(indexKey),
      storage.delete(rowKey(key)),
      storage.put<ConflictRow>(conflictKey(key), { ...row, conflict: { detail, at: Date.now() } }),
      storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        ...counters,
        conflicts: counters.conflicts + 1,
        unpaged: counters.unpaged + 1,
      }),
      storage.put<BackupPageState>(PAGE_KEY, noted),
    ]);
  });
  console.error(
    JSON.stringify({
      event: 'audit_relay.dead_letter_backup_conflict',
      ...logFields(row),
      detail,
      attempts: row.retry.attempts,
    })
  );
}

type SettleOutcome = 'written' | 'parked' | 'retried';

/** One due row's turn: write it exactly, then release it, park it, or back it off. */
async function settleRow(
  ctx: BackupContext,
  indexKey: string,
  row: BackupRow
): Promise<SettleOutcome> {
  const storage = ctx.storage;
  const write = await putImmutableExact(
    ctx.bucket,
    row.key,
    row.bytes,
    row.digest,
    'application/octet-stream'
  );
  if (write.kind === 'written' || write.kind === 'existing') {
    await ctx.serialiseState(async () => {
      const counters = await readCounters(storage);
      // One atomic write: no crash leaves a released row the counters still charge for.
      await Promise.all([
        storage.delete(indexKey),
        storage.delete(rowKey(row.key)),
        storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
          rows: Math.max(0, counters.rows - 1),
          bytes: Math.max(0, counters.bytes - row.size),
          conflicts: counters.conflicts,
          unpaged: counters.unpaged,
        }),
      ]);
    });
    console.log(
      JSON.stringify({
        event: 'audit_relay.dead_letter_backup_written',
        ...logFields(row),
        archive: write.kind,
        attempts: row.retry.attempts + 1,
        heldMs: Date.now() - row.heldAt,
      })
    );
    return 'written';
  }
  if (write.kind === 'conflict') {
    await park(ctx, indexKey, row.key, row, write.detail);
    return 'parked';
  }

  const now = Date.now();
  const attempts = row.retry.attempts + 1;
  const stuck = !row.retry.stuck && now - row.heldAt >= DEAD_LETTER_BACKUP_STUCK_AFTER_MS;
  const retry: BackupRetry = {
    attempts,
    notBefore: now + ctx.backoffMs(attempts),
    stage: write.stage,
    error: write.error,
    stuck: row.retry.stuck || stuck,
  };
  // One atomic write: the row's new deadline and its moved due entry.
  await ctx.serialiseState(async () => {
    await Promise.all([
      storage.delete(indexKey),
      storage.put<string>(dueKey(retry.notBefore, row.key), row.key),
      storage.put<BackupRow>(rowKey(row.key), { ...row, retry }),
    ]);
  });
  console.warn(
    JSON.stringify({
      event: 'audit_relay.dead_letter_backup_retry',
      ...logFields(row),
      stage: write.stage,
      error: write.error,
      attempts,
      delayMs: retry.notBefore - now,
    })
  );
  if (stuck) {
    console.error(
      JSON.stringify({
        event: 'audit_relay.dead_letter_backup_stuck',
        ...logFields(row),
        stage: write.stage,
        error: write.error,
        attempts,
        heldMs: now - row.heldAt,
      })
    );
  }
  return 'retried';
}

/** Purges one expired active row and its index entry atomically with its counter release. */
async function purgeActiveRow(
  ctx: BackupContext,
  indexKey: string,
  key: string,
  row: BackupRow,
  intakeAt: number,
  now: number
): Promise<void> {
  await ctx.serialiseState(async () => {
    const storage = ctx.storage;
    const counters = await readCounters(storage);
    const dueEntries: Promise<unknown>[] = [storage.delete(indexKey)];
    if (typeof row.retry?.notBefore === 'number' && Number.isFinite(row.retry.notBefore)) {
      dueEntries.push(storage.delete(dueKey(row.retry.notBefore, key)));
    }
    await Promise.all([
      ...dueEntries,
      storage.delete(rowKey(key)),
      storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        ...counters,
        rows: Math.max(0, counters.rows - 1),
        bytes: Math.max(0, counters.bytes - rowBytes(row)),
      }),
    ]);
  });
  console.error(expiryLog(row, 'active', null, intakeAt, now));
}

/**
 * The backup lane of the shared alarm. Sweeps retained rows for expiry first (active rows and
 * parked conflicts alike, bounded per wake), purges expired raw payloads and their index entries
 * and counters atomically, then processes due rows earliest deadline first through the due index.
 * It writes at most `DEAD_LETTER_BACKUP_ROWS_PER_WAKE` rows within the slice budget to their
 * existing immutable keys, and returns the earliest wake it needs: the next due deadline, the
 * watchdog while any row still owes its write, or the earliest retention expiry (even when only
 * parked rows remain). A summary a previous build left unwritten is logged once and cleared. It
 * reads and writes only its own keys. `counters` is the caller's current read, so an object with
 * no backup rows pays nothing.
 */
export async function drain(
  ctx: BackupContext,
  counters: BackupCounters | undefined
): Promise<number | null> {
  if (counters === undefined || counters.rows === 0) return null;
  const storage = ctx.storage;
  const dues: number[] = [];
  const now = Date.now();

  const sweep = await ctx.serialiseState(async () => {
    const saved = await storage.get<BackupSweepCursor>(SWEEP_KEY);
    const [initialCounters, initialPage] = await Promise.all([
      readCounters(storage),
      readPage(storage),
    ]);
    const nextCounters = { ...initialCounters };
    const nextPage: BackupPageState = {
      ...initialPage,
      unpagedKeys: [...(initialPage.unpagedKeys ?? [])],
    };
    const deletes: string[] = [];
    const deletedKeys = new Set<string>();
    const writes: Array<{ key: string; value: unknown }> = [];
    const logs: string[] = [];
    const removedActiveKeys = new Set<string>();
    let malformed = false;
    let countersChanged = false;
    let pageChanged = false;
    let nextExpiry = saved?.nextExpiry ?? null;

    // Only a parked key this build has not summarised may adjust the pending page state when it
    // expires. An older already-paged row expiring must never cancel a newer row's alert.
    const releaseUnpaged = (key: string, detail: ParkDetail | 'legacy' | null): void => {
      const keys = nextPage.unpagedKeys;
      if (!keys?.includes(key)) return;
      nextPage.unpagedKeys = keys.filter(item => item !== key);
      nextCounters.unpaged = Math.max(0, nextCounters.unpaged - 1);
      if (detail === 'row_integrity') {
        nextPage.invalid = Math.max(0, nextPage.invalid - 1);
      } else if (detail !== null) {
        nextPage.conflicts = Math.max(0, nextPage.conflicts - 1);
      }
      if (nextPage.conflicts + nextPage.invalid === 0) nextPage.sample = null;
      pageChanged = true;
    };

    const sweepLane = async (
      prefix: string,
      activeLane: boolean,
      after: string | null,
      done: boolean
    ): Promise<{ cursor: string | null; done: boolean; more: boolean }> => {
      if (done) return { cursor: null, done: true, more: false };
      const listed = await storage.list<
        Partial<BackupRow> & Partial<ConflictRow> & Record<string, unknown>
      >({
        prefix,
        limit: SWEEP_LIMIT + 1,
        ...(after !== null ? { startAfter: after } : {}),
      });
      const all = [...listed.entries()];
      const entries = all.slice(0, SWEEP_LIMIT);
      const more = all.length > SWEEP_LIMIT;
      for (const [entryKey, raw] of entries) {
        const key = entryKey.slice(prefix.length);
        if (!raw || typeof raw !== 'object') {
          deletes.push(entryKey);
          deletedKeys.add(entryKey);
          malformed = true;
          nextCounters.rows = Math.max(0, nextCounters.rows - 1);
          if (activeLane) {
            removedActiveKeys.add(key);
            logs.push(expiryLog({}, 'active', null, now, now));
          } else {
            nextCounters.conflicts = Math.max(0, nextCounters.conflicts - 1);
            releaseUnpaged(key, 'legacy');
            logs.push(expiryLog({}, 'conflict', 'legacy', now, now));
          }
          countersChanged = true;
          continue;
        }
        let at = intakeTimestamp(raw);
        if (at === null) {
          at = now;
          writes.push({ key: entryKey, value: { ...raw, heldAt: at } });
        }
        const expiry = at + ARCHIVE_RETENTION_MS;
        if (now >= expiry) {
          deletes.push(entryKey);
          deletedKeys.add(entryKey);
          nextCounters.rows = Math.max(0, nextCounters.rows - 1);
          nextCounters.bytes = Math.max(0, nextCounters.bytes - rowBytes(raw));
          countersChanged = true;
          if (activeLane) {
            // Delete its due entry by the row's own stored key, never an untrusted field that
            // could collide with another active row's due entry.
            removedActiveKeys.add(key);
            logs.push(expiryLog(raw, 'active', null, at, now));
          } else {
            nextCounters.conflicts = Math.max(0, nextCounters.conflicts - 1);
            // Reject a malformed stored detail rather than serialising raw fields into the log.
            const detail = asParkDetail(raw.conflict?.detail) ?? 'legacy';
            releaseUnpaged(key, detail);
            logs.push(expiryLog(raw, 'conflict', detail, at, now));
          }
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

    const activeLane = await sweepLane(
      ROW_PREFIX,
      true,
      saved?.active ?? null,
      saved?.activeDone ?? false
    );
    const conflictLane = await sweepLane(
      CONFLICT_PREFIX,
      false,
      saved?.conflicts ?? null,
      saved?.conflictsDone ?? false
    );
    if (removedActiveKeys.size > 0) {
      const dueEntries = await storage.list<string>({ prefix: DUE_PREFIX });
      for (const [indexKey] of dueEntries) {
        const suffix = indexKey.slice(DUE_PREFIX.length + DUE_DIGITS + 1);
        if (removedActiveKeys.has(suffix)) {
          deletes.push(indexKey);
          deletedKeys.add(indexKey);
        }
      }
    }
    if (malformed) {
      // A non-object row carries no size to release: recompute row/byte/conflict totals from
      // the remaining stored entries so counters cannot stay charged for deleted payloads.
      const [activeRows, parkedRows] = await Promise.all([
        listAllRows(storage, ROW_PREFIX),
        listAllRows(storage, CONFLICT_PREFIX),
      ]);
      let rows = 0;
      let bytes = 0;
      let conflicts = 0;
      for (const [key, raw] of activeRows) {
        if (deletedKeys.has(key)) continue;
        rows += 1;
        bytes += rowBytes(raw);
      }
      for (const [key, raw] of parkedRows) {
        if (deletedKeys.has(key)) continue;
        rows += 1;
        bytes += rowBytes(raw);
        conflicts += 1;
      }
      nextCounters.rows = rows;
      nextCounters.bytes = bytes;
      nextCounters.conflicts = conflicts;
      nextCounters.unpaged = Math.min(nextCounters.unpaged, conflicts);
      countersChanged = true;
    }
    const more = activeLane.more || conflictLane.more;
    if (more) {
      writes.push({
        key: SWEEP_KEY,
        value: {
          active: activeLane.done ? null : activeLane.cursor,
          activeDone: activeLane.done,
          conflicts: conflictLane.done ? null : conflictLane.cursor,
          conflictsDone: conflictLane.done,
          nextExpiry,
        } satisfies BackupSweepCursor,
      });
    } else if (saved !== undefined) {
      deletes.push(SWEEP_KEY);
    }
    if (countersChanged) {
      writes.push({ key: DEAD_LETTER_BACKUP_COUNTERS_KEY, value: nextCounters });
    }
    if (pageChanged) writes.push({ key: PAGE_KEY, value: nextPage });
    if (deletes.length > 0 || writes.length > 0) {
      // One synchronous batch: row removals, stamps, counters, page state and cursor commit
      // together with the deletions that produced them.
      await Promise.all([
        ...deletes.map(key => storage.delete(key)),
        ...writes.map(({ key, value }) => storage.put(key, value)),
      ]);
    }
    return { next: more ? null : nextExpiry, more, logs, counters: nextCounters };
  });
  for (const line of sweep.logs) console.error(line);

  const parkedDueExpiries: number[] = [];
  if (hasActiveRows(sweep.counters)) {
    const startedAt = Date.now();
    const ready = await storage.list<string>({
      prefix: DUE_PREFIX,
      end: dueStart(startedAt + 1),
      limit: DEAD_LETTER_BACKUP_ROWS_PER_WAKE,
    });
    for (const [indexKey, key] of ready) {
      if (Date.now() >= startedAt + DEAD_LETTER_BACKUP_SLICE_BUDGET_MS) break;
      const row = await storage.get<BackupRow>(rowKey(key));
      const notBefore = row && typeof row === 'object' ? row.retry?.notBefore : undefined;
      // An entry whose row is gone, malformed, or not the row's current deadline is stale.
      if (
        !row ||
        typeof row !== 'object' ||
        typeof notBefore !== 'number' ||
        !Number.isFinite(notBefore) ||
        indexKey !== dueKey(notBefore, key)
      ) {
        await storage.delete(indexKey);
        continue;
      }
      const at = intakeTimestamp(row);
      const current = Date.now();
      if (at !== null && current >= at + ARCHIVE_RETENTION_MS) {
        await purgeActiveRow(ctx, indexKey, key, row, at, current);
        continue;
      }
      if (await rowIntact(ctx, key, row)) {
        if (row.owner !== null) await ctx.noteStream(row.owner);
        const outcome = await settleRow(ctx, indexKey, row);
        if (outcome === 'parked') {
          parkedDueExpiries.push((at ?? Date.now()) + ARCHIVE_RETENTION_MS);
        }
      } else {
        await park(ctx, indexKey, key, row, 'row_integrity');
        parkedDueExpiries.push((at ?? Date.now()) + ARCHIVE_RETENTION_MS);
      }
    }
    const [next] = (await storage.list<string>({ prefix: DUE_PREFIX, limit: 1 })).keys();
    if (next !== undefined) {
      const deadline = Number(next.slice(DUE_PREFIX.length, DUE_PREFIX.length + DUE_DIGITS));
      dues.push(Math.max(Date.now(), deadline), Date.now() + DEAD_LETTER_BACKUP_WATCHDOG_MS);
    }
  }

  const page = await ctx.serialiseState(async () => {
    const current = await readPage(storage);
    if (current.conflicts + current.invalid === 0) return null;
    const counted = await readCounters(storage);
    await Promise.all([
      storage.put<BackupPageState>(PAGE_KEY, {
        lastPageAt: current.lastPageAt,
        conflicts: 0,
        invalid: 0,
        sample: null,
        unpagedKeys: [],
      }),
      storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, { ...counted, unpaged: 0 }),
    ]);
    return current;
  });
  if (page !== null) {
    console.error(
      JSON.stringify({
        event: 'audit_relay.dead_letter_backup_parked',
        conflicts: page.conflicts,
        invalid: page.invalid,
        stream: page.sample?.stream ?? null,
        fromSeq: page.sample?.fromSeq ?? null,
        toSeq: page.sample?.toSeq ?? null,
        detail: page.sample?.detail ?? null,
      })
    );
  }
  if (sweep.more) {
    // The bounded sweep has more pages: wake at once so its cursor finishes the scan, and
    // carry rows parked by the due loop into the saved sweep's earliest expiry.
    dues.push(Date.now());
    if (parkedDueExpiries.length > 0) {
      await ctx.serialiseState(async () => {
        const saved = await storage.get<BackupSweepCursor>(SWEEP_KEY);
        if (saved === undefined) return;
        const earliest = Math.min(...parkedDueExpiries);
        const nextExpiry =
          saved.nextExpiry === null ? earliest : Math.min(saved.nextExpiry, earliest);
        if (nextExpiry === saved.nextExpiry) return;
        await storage.put<BackupSweepCursor>(SWEEP_KEY, { ...saved, nextExpiry });
      });
    }
  } else {
    // Always re-read the post-loop expiry so a conflict row parked by the due loop gets a wake
    // even when the sweep saw no unexpired rows. On truncation, the sweep's exact earliest and
    // this run's parked rows cover rows the bounded listing could not see.
    const remaining = await earliestBackupExpiry(storage);
    const candidates = [
      ...(remaining.truncated ? [sweep.next] : []),
      remaining.next,
      ...parkedDueExpiries,
      ...(remaining.truncated && sweep.next === null ? [Date.now()] : []),
    ].filter((wake): wake is number => wake !== null);
    if (candidates.length > 0) dues.push(Math.min(...candidates));
  }
  return dues.length > 0 ? Math.min(...dues) : null;
}
