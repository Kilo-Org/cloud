import { putImmutableExact, deadLetterKey } from '../../relay/archive';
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
  if (input.owner !== null) await ctx.noteStream(input.owner);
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
      JSON.stringify({ event: 'audit_relay.dead_letter_backup_held', ...logFields(result.row) })
    );
  }
  return result.outcome;
}

function logFields(row: BackupRow) {
  return {
    queue: row.queue,
    stream: row.owner,
    fromSeq: row.disposition.fromSeq,
    toSeq: row.disposition.toSeq,
    fate: row.disposition.fate,
  };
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
  if (row.owner !== null && ctx.ownsStream(row.owner)) await ctx.noteStream(row.owner);
  await ctx.serialiseState(async () => {
    const storage = ctx.storage;
    const [counters, page] = await Promise.all([readCounters(storage), readPage(storage)]);
    const invalid = detail === 'row_integrity';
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

/** One due row's turn: write it exactly, then release it, park it, or back it off. */
async function settleRow(ctx: BackupContext, indexKey: string, row: BackupRow): Promise<void> {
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
    return;
  }
  if (write.kind === 'conflict') {
    await park(ctx, indexKey, row.key, row, write.detail);
    return;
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
}

/**
 * The backup lane of the shared alarm. Reads only due rows, earliest deadline first, through the
 * due index (so rows still backing off can never hide a due one), writes at most
 * `DEAD_LETTER_BACKUP_ROWS_PER_WAKE` of them within the slice budget to their existing immutable
 * keys, and returns the earliest wake it needs: the next deadline in the index (at once when
 * more rows are already due) and the watchdog while any row still owes its write. Parked rows
 * have no due entry and are never read here again; a summary a previous build left unwritten is
 * logged once and cleared. It reads and writes only its own keys. `counters` is the caller's
 * current read, so an object with no backup rows pays nothing.
 */
export async function drain(
  ctx: BackupContext,
  counters: BackupCounters | undefined
): Promise<number | null> {
  if (counters === undefined || counters.rows === 0) return null;
  const storage = ctx.storage;
  const dues: number[] = [];

  if (hasActiveRows(counters)) {
    const startedAt = Date.now();
    const ready = await storage.list<string>({
      prefix: DUE_PREFIX,
      end: dueStart(startedAt + 1),
      limit: DEAD_LETTER_BACKUP_ROWS_PER_WAKE,
    });
    for (const [indexKey, key] of ready) {
      if (Date.now() >= startedAt + DEAD_LETTER_BACKUP_SLICE_BUDGET_MS) break;
      const row = await storage.get<BackupRow>(rowKey(key));
      // An entry whose row is gone, or that is not the row's current deadline, is stale.
      if (!row || indexKey !== dueKey(row.retry.notBefore, key)) {
        await storage.delete(indexKey);
        continue;
      }
      if (await rowIntact(ctx, key, row)) {
        if (row.owner !== null) await ctx.noteStream(row.owner);
        await settleRow(ctx, indexKey, row);
      } else await park(ctx, indexKey, key, row, 'row_integrity');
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
  return dues.length > 0 ? Math.min(...dues) : null;
}
