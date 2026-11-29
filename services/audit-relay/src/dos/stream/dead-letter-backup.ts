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
/** Rows one wake looks at, and of those the due rows it writes, within a row-start budget. */
export const DEAD_LETTER_BACKUP_LIST_ROWS = 32;
export const DEAD_LETTER_BACKUP_ROWS_PER_WAKE = 8;
export const DEAD_LETTER_BACKUP_SLICE_BUDGET_MS = 3_000;
/** The wake kept while any row still owes its R2 write, whatever else the alarm did. */
export const DEAD_LETTER_BACKUP_WATCHDOG_MS = 5 * 60 * 1000;
/** A row still failing its R2 write this long after the handoff is reported as stuck, once. */
export const DEAD_LETTER_BACKUP_STUCK_AFTER_MS = 60 * 60 * 1000;
/** Conflict and stuck pages of one object go out at most once per this window, as one summary. */
export const DEAD_LETTER_BACKUP_PAGE_INTERVAL_MS = 60 * 60 * 1000;

const ROW_PREFIX = 'dead_letter_backup:';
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
 * `held` means the exact bytes and a wake are durable in this object (`existing`: an identical
 * handoff was already held). `refused` means nothing new was stored and the caller keeps today's
 * path: `conflict` is the same key with other bytes, `full` a cap, `misrouted` a key or object
 * that does not belong together, `too_large` a body above any queue message.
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

type ConflictRow = BackupRow & {
  conflict: { detail: 'size' | 'content' | 'row_integrity'; at: number };
};

/** Rows (conflict rows included) and bytes the caps charge; `conflicts` are rows never retried. */
export type BackupCounters = { rows: number; bytes: number; conflicts: number };

type PageSample = {
  stream: string | null;
  fromSeq: number | null;
  toSeq: number | null;
  key: string;
  reason: string;
};

/** Conflicts and stuck rows noted since the last page, and when that page went out. */
type BackupPageState = {
  lastPageAt: number | null;
  conflicts: number;
  stuck: number;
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

function charged(counters: BackupCounters): number {
  return counters.bytes + counters.rows * DEAD_LETTER_BACKUP_ROW_OVERHEAD_BYTES;
}

async function readCounters(storage: DurableObjectStorage): Promise<BackupCounters> {
  return (
    (await storage.get<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY)) ?? {
      rows: 0,
      bytes: 0,
      conflicts: 0,
    }
  );
}

async function readPage(storage: DurableObjectStorage): Promise<BackupPageState> {
  return (
    (await storage.get<BackupPageState>(PAGE_KEY)) ?? {
      lastPageAt: null,
      conflicts: 0,
      stuck: 0,
      sample: null,
    }
  );
}

async function sha256Bytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** True while any row still owes its R2 write; one read, safe for the constructor and alarm. */
export function hasActiveRows(counters: BackupCounters | undefined): boolean {
  return counters !== undefined && counters.rows > counters.conflicts;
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
 * Takes one dead letter's exact bytes into custody. The row, its counters and (when nothing
 * earlier is scheduled) the alarm for its first R2 retry are one atomic write, done before this
 * returns `held`: the caller may rely on the receipt only after the row and its wake are durable.
 * An identical handoff is a no-op; a different body for the same key is refused, never replaced.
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
  const [active, conflicted, counters] = await Promise.all([
    storage.get<BackupRow>(rowKey(input.key)),
    storage.get<ConflictRow>(conflictKey(input.key)),
    readCounters(storage),
  ]);
  const held = active ?? conflicted;
  if (held) {
    if (held.digest !== digest || held.size !== bytes.byteLength) {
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
  // One atomic write (no await between the calls): the row, the counters that cap it, and the
  // wake, which only ever moves an existing alarm earlier.
  const commit: Promise<unknown>[] = [
    storage.put<BackupRow>(rowKey(input.key), row),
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

/** A row whose stored bytes, digest, key or object no longer agree is never written. */
async function rowIntact(ctx: BackupContext, storageKey: string, row: BackupRow): Promise<boolean> {
  if (storageKey !== rowKey(row.key)) return false;
  if (!belongsHere(ctx, row.owner, row.key, row.enqueuedAt, row.messageId)) return false;
  if (!(row.bytes instanceof Uint8Array) || row.bytes.byteLength !== row.size) return false;
  return (await sha256Bytes(row.bytes)) === row.digest;
}

function noteForPage(page: BackupPageState, row: BackupRow, reason: string): BackupPageState {
  return {
    ...page,
    sample: page.sample ?? {
      stream: row.owner,
      fromSeq: row.disposition.fromSeq,
      toSeq: row.disposition.toSeq,
      key: row.key,
      reason,
    },
  };
}

/**
 * Moves a row out of the drain: its bytes stay, it is counted against the caps, and it is never
 * retried. Row, counters and page note are one atomic write.
 */
async function park(
  ctx: BackupContext,
  storageKey: string,
  row: BackupRow,
  detail: ConflictRow['conflict']['detail']
): Promise<void> {
  const storage = ctx.storage;
  const [counters, page] = await Promise.all([readCounters(storage), readPage(storage)]);
  const noted = noteForPage(page, row, `conflict_${detail}`);
  await Promise.all([
    storage.delete(storageKey),
    storage.put<ConflictRow>(conflictKey(row.key), {
      ...row,
      conflict: { detail, at: Date.now() },
    }),
    storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
      ...counters,
      conflicts: counters.conflicts + 1,
    }),
    storage.put<BackupPageState>(PAGE_KEY, { ...noted, conflicts: noted.conflicts + 1 }),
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

/**
 * One due row's turn: write it exactly, then release it, park it, or back it off. Returns the
 * row's next retry deadline while it still owes its write, else null.
 */
async function settleRow(
  ctx: BackupContext,
  storageKey: string,
  row: BackupRow
): Promise<number | null> {
  const storage = ctx.storage;
  if (!(await rowIntact(ctx, storageKey, row))) {
    await park(ctx, storageKey, row, 'row_integrity');
    return null;
  }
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
      storage.delete(storageKey),
      storage.put<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        rows: Math.max(0, counters.rows - 1),
        bytes: Math.max(0, counters.bytes - row.size),
        conflicts: counters.conflicts,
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
    return null;
  }
  if (write.kind === 'conflict') {
    await park(ctx, storageKey, row, write.detail);
    return null;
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
  // The page note is read first, so the row and the note are one atomic write.
  const noted = stuck ? noteForPage(await readPage(storage), row, `stuck_${write.stage}`) : null;
  const commit: Promise<unknown>[] = [storage.put<BackupRow>(storageKey, { ...row, retry })];
  if (noted) {
    commit.push(storage.put<BackupPageState>(PAGE_KEY, { ...noted, stuck: noted.stuck + 1 }));
  }
  await Promise.all(commit);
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
  return retry.notBefore;
}

function pageText(page: BackupPageState): string {
  const parts: string[] = [];
  if (page.conflicts > 0) {
    parts.push(
      `${page.conflicts} row(s) whose key already holds other bytes in R2 (kept, never overwritten, no longer retried)`
    );
  }
  if (page.stuck > 0) {
    parts.push(`${page.stuck} row(s) whose R2 write still fails after an hour (kept, retrying)`);
  }
  const sample = page.sample;
  const range =
    sample && sample.fromSeq !== null && sample.toSeq !== null
      ? ` seq ${sample.fromSeq}..${sample.toSeq}`
      : '';
  const first = sample
    ? ` First: ${sample.stream ?? 'unknown stream'}${range} (${sample.reason}) for ${sample.key}.`
    : '';
  return `audit-relay dead-letter backup custody: ${parts.join('; ')}.${first} The bytes stay in the StreamDO; do not delete or rewrite the R2 key. Next step: README "Dead-letter backup custody".`;
}

/**
 * The backup lane of the shared alarm. Writes at most `DEAD_LETTER_BACKUP_ROWS_PER_WAKE` due rows
 * (of the first `DEAD_LETTER_BACKUP_LIST_ROWS`), stopping new rows after the slice budget, and
 * returns the earliest wake it needs: a row's own backoff, an immediate wake for more due work,
 * the watchdog while any row still owes its write, and the page window for a held-back summary.
 * Conflict rows are never listed here again. It reads and writes only its own keys. `counters`
 * is the caller's current read, so an object with no backup rows pays no further I/O here.
 */
export async function drain(
  ctx: BackupContext,
  counters: BackupCounters | undefined
): Promise<number | null> {
  if (counters === undefined || counters.rows === 0) return null;
  const storage = ctx.storage;
  const dues: number[] = [];

  if (hasActiveRows(counters)) {
    const listed = await storage.list<BackupRow>({
      prefix: ROW_PREFIX,
      limit: DEAD_LETTER_BACKUP_LIST_ROWS,
    });
    const deadline = Date.now() + DEAD_LETTER_BACKUP_SLICE_BUDGET_MS;
    let attempted = 0;
    for (const [storageKey, row] of listed) {
      const now = Date.now();
      if (row.retry.notBefore > now) {
        dues.push(row.retry.notBefore);
        continue;
      }
      if (attempted >= DEAD_LETTER_BACKUP_ROWS_PER_WAKE || now >= deadline) {
        dues.push(now);
        break;
      }
      attempted += 1;
      const next = await settleRow(ctx, storageKey, row);
      if (next !== null) dues.push(next);
    }
    if (hasActiveRows(await readCounters(storage))) {
      dues.push(Date.now() + DEAD_LETTER_BACKUP_WATCHDOG_MS);
    }
  }

  const page = await readPage(storage);
  if (page.conflicts + page.stuck > 0) {
    const now = Date.now();
    const openAt =
      page.lastPageAt === null ? now : page.lastPageAt + DEAD_LETTER_BACKUP_PAGE_INTERVAL_MS;
    if (openAt <= now) {
      // The window is written before the page goes out, so a retried run cannot page twice.
      await storage.put<BackupPageState>(PAGE_KEY, {
        lastPageAt: now,
        conflicts: 0,
        stuck: 0,
        sample: null,
      });
      await ctx.page(pageText(page));
    } else {
      dues.push(openAt);
    }
  }
  return dues.length > 0 ? Math.min(...dues) : null;
}
