import { putImmutableExact, deadLetterKey } from '../../relay/archive';
import type { ArchiveBucket, ExactWriteStage } from '../../relay/archive';

/**
 * Dead-letter backup custody: the exact raw bytes of a dead letter whose create-only R2 write
 * failed, held in its StreamDO's SQLite-backed store until R2 confirms them under their immutable
 * key. It is retention only: it never touches the head, pending custody or the hot copy, and it
 * never decides a message's delivery, which stays with the queue.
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
/** Parked-row pages of one object go out at most once per this window, as one summary. */
export const DEAD_LETTER_BACKUP_PAGE_INTERVAL_MS = 60 * 60 * 1000;
/** Where a parked-row page sends the operator. */
export const DEAD_LETTER_BACKUP_RUNBOOK =
  'https://github.com/Kilo-Org/cloud/blob/main/services/audit-relay/README.md#dead-letter-backup-custody';

const ROW_PREFIX = 'dead_letter_backup:';
/**
 * The due index: one key per active row, `<prefix><notBefore, 15 digits>:<R2 key>`, so a listing
 * is deadline order and a wake reads only rows that are due. It is written in the same atomic
 * write as the row it points at, so it always names exactly the active rows.
 */
const DUE_PREFIX = 'dead_letter_backup_due:';
const DUE_DIGITS = 15;
const CONFLICT_PREFIX = 'dead_letter_backup_conflict:';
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

/**
 * `held` means the exact bytes are durable in this object (`existing`: an identical handoff was
 * already held, verified byte for byte against the stored row). `refused` means nothing new was
 * stored and the caller keeps today's path: `conflict` is the same key with other or no longer
 * verifiable bytes, `full` a cap, `misrouted` a key or object that does not belong together,
 * `too_large` a body above any queue message.
 */
export type DeadLetterBackupReceipt =
  | { kind: 'held'; held: 'new' | 'existing'; rows: number; bytes: number }
  | { kind: 'refused'; reason: 'misrouted' | 'too_large' | 'conflict' | 'full' };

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
 * Rows (parked rows included) and bytes the caps charge; `conflicts` are parked rows, never
 * retried; `unpaged` are parked rows whose summary page has not gone out yet. One read of this
 * record tells the constructor and the alarm whether the object needs a wake.
 */
export type BackupCounters = { rows: number; bytes: number; conflicts: number; unpaged: number };

/** The first parked row since the last page: stream, range and class only, never a key or id. */
type PageSample = {
  stream: string | null;
  fromSeq: number | null;
  toSeq: number | null;
  detail: ParkDetail;
};

/** Parked rows noted since the last page, by class, and when that page went out. */
type BackupPageState = {
  lastPageAt: number | null;
  conflicts: number;
  invalid: number;
  sample: PageSample | null;
};

export type BackupContext = {
  storage: DurableObjectStorage;
  bucket: ArchiveBucket;
  /** True when this object is `idFromName(name)`; no network. */
  ownsStream(name: string): boolean;
  page(text: string): Promise<void>;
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

function charged(counters: BackupCounters): number {
  return counters.bytes + counters.rows * DEAD_LETTER_BACKUP_ROW_OVERHEAD_BYTES;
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
 * True while the object owes work to a future wake: an R2 write, or a parked-row page that the
 * hourly window held back. The constructor re-arms a lost alarm from this one read.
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

/** True when an intact stored row holds exactly `bytes`, compared byte for byte. */
async function rowHolds(
  ctx: BackupContext,
  key: string,
  row: BackupRow,
  bytes: Uint8Array<ArrayBuffer>,
  digest: string
): Promise<boolean> {
  if (!(await rowIntact(ctx, key, row))) return false;
  if (row.digest !== digest || row.bytes.byteLength !== bytes.byteLength) return false;
  return row.bytes.every((byte, index) => byte === bytes[index]);
}

/**
 * Takes one dead letter's exact bytes into custody. The row, its due-index entry, its counters
 * and (when nothing earlier is scheduled) the alarm for its first R2 retry are one atomic write,
 * done before this returns `held`: the caller may rely on the receipt only after the row and its
 * wake are durable. A repeated handoff is `held` only when the stored row (active or parked) is
 * intact and holds the same bytes; anything else for that key is refused and nothing is replaced.
 */
export async function retain(
  ctx: BackupContext,
  input: DeadLetterBackupInput
): Promise<DeadLetterBackupReceipt> {
  if (!belongsHere(ctx, input.owner, input.key, input.enqueuedAt, input.messageId)) {
    return { kind: 'refused', reason: 'misrouted' };
  }
  if (
    !(input.bytes instanceof Uint8Array) ||
    input.bytes.byteLength > DEAD_LETTER_BACKUP_MAX_BODY_BYTES
  ) {
    return { kind: 'refused', reason: 'too_large' };
  }
  // A tight copy: a view's underlying buffer may be larger than the body it describes.
  const bytes = input.bytes.slice();
  const digest = await sha256Bytes(bytes);
  const storage = ctx.storage;
  const [active, parked, counters] = await Promise.all([
    storage.get<BackupRow>(rowKey(input.key)),
    storage.get<ConflictRow>(conflictKey(input.key)),
    readCounters(storage),
  ]);
  const held = active ?? parked;
  if (held) {
    if (!(await rowHolds(ctx, input.key, held, bytes, digest))) {
      return { kind: 'refused', reason: 'conflict' };
    }
    if (active) {
      const scheduled = await storage.getAlarm();
      if (scheduled === null || scheduled > active.retry.notBefore) {
        await storage.setAlarm(active.retry.notBefore);
      }
    }
    return { kind: 'held', held: 'existing', rows: counters.rows, bytes: charged(counters) };
  }

  const after: BackupCounters = {
    rows: counters.rows + 1,
    bytes: counters.bytes + bytes.byteLength,
    conflicts: counters.conflicts,
    unpaged: counters.unpaged,
  };
  if (after.rows > DEAD_LETTER_BACKUP_MAX_ROWS || charged(after) > DEAD_LETTER_BACKUP_MAX_BYTES) {
    return { kind: 'refused', reason: 'full' };
  }

  const now = Date.now();
  const row: BackupRow = {
    key: input.key,
    owner: input.owner,
    enqueuedAt: input.enqueuedAt,
    messageId: input.messageId,
    queue: input.queue,
    disposition: input.disposition,
    bytes,
    size: bytes.byteLength,
    digest,
    heldAt: now,
    // The caller's own write just failed: the first retry waits one backoff step.
    retry: {
      attempts: 0,
      notBefore: now + ctx.backoffMs(1),
      stage: null,
      error: null,
      stuck: false,
    },
  };
  const scheduled = await storage.getAlarm();
  // One atomic write (no await between the calls): the row, its due entry, the counters that cap
  // it, and the wake, which only ever moves an existing alarm earlier.
  const commit: Promise<unknown>[] = [
    storage.put<BackupRow>(rowKey(input.key), row),
    storage.put<string>(dueKey(row.retry.notBefore, input.key), input.key),
    storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, after),
  ];
  if (scheduled === null || scheduled > row.retry.notBefore) {
    commit.push(storage.setAlarm(row.retry.notBefore));
  }
  await Promise.all(commit);
  return { kind: 'held', held: 'new', rows: after.rows, bytes: charged(after) };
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
  await Promise.all([
    storage.delete(indexKey),
    storage.put<string>(dueKey(retry.notBefore, row.key), row.key),
    storage.put<BackupRow>(rowKey(row.key), { ...row, retry }),
  ]);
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

function pageText(page: BackupPageState): string {
  const parts: string[] = [];
  if (page.conflicts > 0) {
    parts.push(`${page.conflicts} whose R2 key already holds different bytes (R2 conflict)`);
  }
  if (page.invalid > 0) {
    parts.push(
      `${page.invalid} whose retained row no longer matches its own digest or key (invalid custody row)`
    );
  }
  const sample = page.sample;
  const range =
    sample && sample.fromSeq !== null && sample.toSeq !== null
      ? ` seq ${sample.fromSeq}..${sample.toSeq}`
      : '';
  const first = sample
    ? ` First: ${sample.stream ?? 'unknown stream'}${range} (${sample.detail === 'row_integrity' ? 'invalid custody row' : `R2 conflict, ${sample.detail}`}).`
    : '';
  return `audit-relay dead-letter backup custody parked dead letter(s): ${parts.join('; ')}.${first} Parked rows are kept unchanged and never retried. Next step: open an audit-relay incident for the audit-relay owners with the stream, range and page time; do not delete, overwrite or export the R2 object or the custody row. Runbook: ${DEAD_LETTER_BACKUP_RUNBOOK}`;
}

/**
 * The backup lane of the shared alarm. Reads only due rows, earliest deadline first, through the
 * due index (so rows still backing off can never hide a due one), writes at most
 * `DEAD_LETTER_BACKUP_ROWS_PER_WAKE` of them within the slice budget, and returns the earliest
 * wake it needs: the next deadline in the index (at once when more rows are already due), the
 * watchdog while any row still owes its write, and the page window for a held-back summary.
 * Parked rows have no due entry and are never read here again. It reads and writes only its own
 * keys. `counters` is the caller's current read, so an object with no backup rows pays nothing.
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
      if (await rowIntact(ctx, key, row)) await settleRow(ctx, indexKey, row);
      else await park(ctx, indexKey, key, row, 'row_integrity');
    }
    const [next] = (await storage.list<string>({ prefix: DUE_PREFIX, limit: 1 })).keys();
    if (next !== undefined) {
      const deadline = Number(next.slice(DUE_PREFIX.length, DUE_PREFIX.length + DUE_DIGITS));
      dues.push(Math.max(Date.now(), deadline), Date.now() + DEAD_LETTER_BACKUP_WATCHDOG_MS);
    }
  }

  const page = await readPage(storage);
  if (page.conflicts + page.invalid > 0) {
    const now = Date.now();
    const openAt =
      page.lastPageAt === null ? now : page.lastPageAt + DEAD_LETTER_BACKUP_PAGE_INTERVAL_MS;
    if (openAt <= now) {
      // The window and the cleared page debt are written before the page goes out, so a retried
      // run cannot page twice.
      const counted = await readCounters(storage);
      await Promise.all([
        storage.put<BackupPageState>(PAGE_KEY, {
          lastPageAt: now,
          conflicts: 0,
          invalid: 0,
          sample: null,
        }),
        storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, { ...counted, unpaged: 0 }),
      ]);
      await ctx.page(pageText(page));
    } else {
      dues.push(openAt);
    }
  }
  return dues.length > 0 ? Math.min(...dues) : null;
}
