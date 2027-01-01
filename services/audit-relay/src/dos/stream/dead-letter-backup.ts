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
  /** Parked keys not yet summarised; legacy page records may omit this field. */
  unpagedKeys: string[];
};

/**
 * Rows (parked rows included) and bytes charged, plus the pending parked-row summary. `conflicts`
 * are all parked rows, never retried; `unpaged` are parked rows not yet summarised, which the
 * drain logs once and clears. Both the counters and the summary live in this one record.
 */
export type BackupCounters = {
  rows: number;
  bytes: number;
  conflicts: number;
  unpaged: number;
  /** Consolidated pending parked-row summary; absent only on legacy records. */
  page?: BackupPageState;
};

/** Normalised in-memory state: the canonical record always carries its summary. */
type BackupState = BackupCounters & { page: BackupPageState };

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function emptyPageState(): BackupPageState {
  return { lastPageAt: null, conflicts: 0, invalid: 0, sample: null, unpagedKeys: [] };
}

function clonePageState(page: BackupPageState): BackupPageState {
  return {
    lastPageAt: page.lastPageAt,
    conflicts: page.conflicts,
    invalid: page.invalid,
    sample: page.sample ? { ...page.sample } : null,
    unpagedKeys: [...page.unpagedKeys],
  };
}

function cloneState(state: BackupState): BackupState {
  return { ...state, page: clonePageState(state.page) };
}

function normalizeSample(value: unknown): PageSample | null {
  if (!isRecord(value)) return null;
  const detail = asParkDetail(value.detail);
  if (detail === null) return null;
  return {
    stream: typeof value.stream === 'string' ? value.stream : null,
    fromSeq: finiteNumberOrNull(value.fromSeq),
    toSeq: finiteNumberOrNull(value.toSeq),
    detail,
  };
}

function normalizeKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && !seen.has(item)) {
      seen.add(item);
      keys.push(item);
    }
  }
  return keys;
}

function normalizePage(value: unknown): BackupPageState {
  const raw: Record<string, unknown> = isRecord(value) ? value : {};
  const conflicts = nonNegativeInt(raw.conflicts);
  const invalid = nonNegativeInt(raw.invalid);
  const total = conflicts + invalid;
  return {
    lastPageAt: finiteNumberOrNull(raw.lastPageAt),
    conflicts,
    invalid,
    sample: total > 0 ? normalizeSample(raw.sample) : null,
    unpagedKeys: total > 0 ? normalizeKeys(raw.unpagedKeys) : [],
  };
}

/**
 * Reads and normalises the canonical record, falling back to the legacy page key only when the
 * canonical record predates the consolidated summary. Legacy shapes, missing fields and invalid
 * counters are clamped or sanitised so every reader sees one consistent record.
 */
async function readState(
  storage: DurableObjectStorage
): Promise<{ state: BackupState; legacyPage: boolean }> {
  const [rawCounters, rawPage] = await Promise.all([
    storage.get<unknown>(DEAD_LETTER_BACKUP_COUNTERS_KEY),
    storage.get<unknown>(PAGE_KEY),
  ]);
  const countersRaw: Record<string, unknown> = isRecord(rawCounters) ? rawCounters : {};
  const page = normalizePage('page' in countersRaw ? countersRaw.page : rawPage);
  const rows = nonNegativeInt(countersRaw.rows);
  const conflicts = Math.min(nonNegativeInt(countersRaw.conflicts), rows);
  const pageTotal = page.conflicts + page.invalid;
  const total = Math.max(nonNegativeInt(countersRaw.unpaged), pageTotal, page.unpagedKeys.length);
  const normalizedPage: BackupPageState = {
    lastPageAt: page.lastPageAt,
    conflicts: page.conflicts + Math.max(0, total - pageTotal),
    invalid: page.invalid,
    sample: total > 0 ? page.sample : null,
    unpagedKeys: total > 0 ? page.unpagedKeys : [],
  };
  return {
    state: {
      rows,
      bytes: nonNegativeNumber(countersRaw.bytes),
      conflicts,
      unpaged: total,
      page: normalizedPage,
    },
    legacyPage: rawPage !== undefined,
  };
}

async function writeStateBatch(
  storage: DurableObjectStorage,
  state: BackupState,
  deletes: string[] = [],
  puts: Array<{ key: string; value: unknown }> = [],
  legacyPage = false
): Promise<void> {
  const deleteKeys = new Set(deletes);
  if (legacyPage) deleteKeys.add(PAGE_KEY);
  await Promise.all([
    ...Array.from(deleteKeys, key => storage.delete(key)),
    ...puts.map(({ key, value }) => storage.put(key, value)),
    storage.put<BackupState>(DEAD_LETTER_BACKUP_COUNTERS_KEY, state),
  ]);
}

function samplesEqual(a: PageSample | null, b: PageSample | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.stream === b.stream && a.fromSeq === b.fromSeq && a.toSeq === b.toSeq && a.detail === b.detail
  );
}

function statesEqual(a: BackupState, b: BackupState): boolean {
  return (
    a.rows === b.rows &&
    a.bytes === b.bytes &&
    a.conflicts === b.conflicts &&
    a.unpaged === b.unpaged &&
    a.page.lastPageAt === b.page.lastPageAt &&
    a.page.conflicts === b.page.conflicts &&
    a.page.invalid === b.page.invalid &&
    samplesEqual(a.page.sample, b.page.sample) &&
    a.page.unpagedKeys.length === b.page.unpagedKeys.length &&
    a.page.unpagedKeys.every((key, index) => key === b.page.unpagedKeys[index])
  );
}

function conflictParkedAt(row: unknown): number | null {
  if (!isRecord(row)) return null;
  const conflict = row.conflict;
  if (isRecord(conflict)) {
    const at = conflict.at;
    if (typeof at === 'number' && Number.isFinite(at)) return at;
  }
  return intakeTimestamp(row);
}

function releasePendingOnParkedRemoval(
  state: BackupState,
  key: string,
  detail: ParkDetail | 'legacy' | null,
  parkedAt: number | null = null
): void {
  const page = state.page;
  const keys = page.unpagedKeys;
  const tracked = keys.includes(key);
  const legacyMembership = keys.length === 0;
  if (!tracked && !legacyMembership) return;
  if (
    !tracked &&
    legacyMembership &&
    page.lastPageAt !== null &&
    parkedAt !== null &&
    parkedAt < page.lastPageAt
  ) {
    // A legacy page without keys only tells us its last summary time; a row parked before it
    // was already summarised and expiring it must not cancel a newer pending alert.
    return;
  }
  if (state.unpaged <= 0 && page.conflicts + page.invalid === 0) return;
  if (tracked) page.unpagedKeys = keys.filter(item => item !== key);
  if (detail === 'row_integrity') {
    if (page.invalid > 0) page.invalid -= 1;
    else if (page.conflicts > 0) page.conflicts -= 1;
  } else if (detail !== null && page.conflicts > 0) {
    page.conflicts -= 1;
  } else if (page.invalid > 0) {
    page.invalid -= 1;
  }
  const total = page.conflicts + page.invalid;
  state.unpaged = total;
  if (total === 0) {
    page.sample = null;
    page.unpagedKeys = [];
  }
}

function rowParkDetail(row: unknown): ParkDetail | null {
  if (!isRecord(row)) return null;
  const conflict = row.conflict;
  return isRecord(conflict) ? asParkDetail(conflict.detail) : null;
}

function reconcilePendingState(state: BackupState, parkedRows: Map<string, unknown>): void {
  const page = state.page;
  let keys = page.unpagedKeys.filter(key => parkedRows.has(key));
  const requested = Math.max(0, state.unpaged);
  if (keys.length === 0 && requested > 0) {
    const remaining = [...parkedRows.entries()].filter(([, raw]) => isRecord(raw));
    const selected = new Set<string>();
    const wantInvalid = Math.min(page.invalid, requested);
    for (const [key, raw] of remaining) {
      if (selected.size >= wantInvalid) break;
      if (rowParkDetail(raw) === 'row_integrity') selected.add(key);
    }
    for (const [key, raw] of remaining) {
      if (selected.size >= requested) break;
      if (rowParkDetail(raw) !== 'row_integrity') selected.add(key);
    }
    for (const [key] of remaining) {
      if (selected.size >= requested) break;
      selected.add(key);
    }
    keys = [...selected];
  }
  let conflicts = 0;
  let invalid = 0;
  for (const key of keys) {
    if (rowParkDetail(parkedRows.get(key)) === 'row_integrity') invalid += 1;
    else conflicts += 1;
  }
  page.unpagedKeys = keys;
  page.conflicts = conflicts;
  page.invalid = invalid;
  state.unpaged = conflicts + invalid;
  if (state.unpaged === 0) page.sample = null;
}

function isIdleCounters(counters: BackupCounters | undefined): boolean {
  if (!isRecord(counters)) return true;
  if (counters.rows !== 0 || counters.unpaged !== 0) return false;
  const page = counters.page;
  if (!isRecord(page)) return false;
  return (
    page.conflicts === 0 &&
    page.invalid === 0 &&
    page.sample === null &&
    Array.isArray(page.unpagedKeys) &&
    page.unpagedKeys.length === 0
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
  | { kind: 'admissible'; counters: BackupState; legacyPage: boolean };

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
  const { state: counters, legacyPage } = await readState(storage);
  if (
    counters.rows >= DEAD_LETTER_BACKUP_MAX_ROWS ||
    counters.bytes + size > DEAD_LETTER_BACKUP_MAX_BYTES
  ) {
    return { kind: 'blocked', outcome: { kind: 'full' } };
  }
  return { kind: 'admissible', counters, legacyPage };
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
    // The second read happens under the same serialisation lock as the write below.
    const heldAt = Date.now();
    const row: BackupRow = {
      ...input,
      bytes,
      size: bytes.byteLength,
      digest,
      heldAt,
      retry: { attempts: 0, notBefore: heldAt, stage: null, error: null, stuck: false },
    };
    const nextState: BackupState = {
      ...checked.counters,
      rows: checked.counters.rows + 1,
      bytes: checked.counters.bytes + row.size,
      page: clonePageState(checked.counters.page),
    };
    await writeStateBatch(
      ctx.storage,
      nextState,
      [],
      [
        { key: rowKey(row.key), value: row },
        { key: dueKey(heldAt, row.key), value: row.key },
      ],
      checked.legacyPage
    );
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
    const { state, legacyPage } = await readState(storage);
    const invalid = detail === 'row_integrity';
    const page = state.page;
    const unpagedKeys = page.unpagedKeys;
    const nextPage: BackupPageState = {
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
    const nextState: BackupState = {
      ...state,
      conflicts: state.conflicts + 1,
      unpaged: nextPage.conflicts + nextPage.invalid,
      page: nextPage,
    };
    await writeStateBatch(
      storage,
      nextState,
      [indexKey, rowKey(key)],
      [{ key: conflictKey(key), value: { ...row, conflict: { detail, at: Date.now() } } }],
      legacyPage
    );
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
      const { state, legacyPage } = await readState(storage);
      // One atomic write: no crash leaves a released row the counters still charge for.
      await writeStateBatch(
        storage,
        {
          ...state,
          rows: Math.max(0, state.rows - 1),
          bytes: Math.max(0, state.bytes - row.size),
        },
        [indexKey, rowKey(row.key)],
        [],
        legacyPage
      );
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
    const { state, legacyPage } = await readState(storage);
    const deletes = [indexKey];
    if (typeof row.retry?.notBefore === 'number' && Number.isFinite(row.retry.notBefore)) {
      deletes.push(dueKey(row.retry.notBefore, key));
    }
    deletes.push(rowKey(key));
    await writeStateBatch(
      storage,
      {
        ...state,
        rows: Math.max(0, state.rows - 1),
        bytes: Math.max(0, state.bytes - rowBytes(row)),
      },
      deletes,
      [],
      legacyPage
    );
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
 * reads and writes only its own keys, except that each intact active row with a non-null `owner`
 * due for processing triggers `ctx.noteStream(row.owner)` for custody registration. `counters`
 * is the caller's current read, so an object with no backup rows pays nothing.
 */
export async function drain(
  ctx: BackupContext,
  counters: BackupCounters | undefined
): Promise<number | null> {
  if (counters === undefined || isIdleCounters(counters)) return null;
  const storage = ctx.storage;
  const dues: number[] = [];
  const now = Date.now();
  const loaded = await readState(storage);
  if (
    loaded.state.rows === 0 &&
    loaded.state.unpaged === 0 &&
    loaded.state.page.conflicts === 0 &&
    loaded.state.page.invalid === 0 &&
    loaded.state.page.unpagedKeys.length === 0 &&
    !loaded.legacyPage
  ) {
    return null;
  }

  const sweep = await ctx.serialiseState(async () => {
    const saved = await storage.get<BackupSweepCursor>(SWEEP_KEY);
    const { state: initialState, legacyPage } = await readState(storage);
    const nextState = cloneState(initialState);
    const deletes: string[] = [];
    const deletedKeys = new Set<string>();
    const writes: Array<{ key: string; value: unknown }> = [];
    const logs: string[] = [];
    const removedActiveKeys = new Set<string>();
    let malformed = false;
    let nextExpiry = saved?.nextExpiry ?? null;

    const sweepLane = async (
      prefix: string,
      activeLane: boolean,
      after: string | null,
      done: boolean
    ): Promise<{
      cursor: string | null;
      done: boolean;
      more: boolean;
      kept: Map<string, unknown>;
    }> => {
      const kept = new Map<string, unknown>();
      if (done) return { cursor: null, done: true, more: false, kept };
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
          nextState.rows = Math.max(0, nextState.rows - 1);
          if (activeLane) {
            removedActiveKeys.add(key);
            logs.push(expiryLog({}, 'active', null, now, now));
          } else {
            nextState.conflicts = Math.max(0, nextState.conflicts - 1);
            releasePendingOnParkedRemoval(nextState, key, 'legacy');
            logs.push(expiryLog({}, 'conflict', 'legacy', now, now));
          }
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
          nextState.rows = Math.max(0, nextState.rows - 1);
          nextState.bytes = Math.max(0, nextState.bytes - rowBytes(raw));
          if (activeLane) {
            // Delete its due entry by the row's own stored key, never an untrusted field that
            // could collide with another active row's due entry.
            removedActiveKeys.add(key);
            logs.push(expiryLog(raw, 'active', null, at, now));
          } else {
            nextState.conflicts = Math.max(0, nextState.conflicts - 1);
            // Reject a malformed stored detail rather than serialising raw fields into the log.
            const detail = asParkDetail(raw.conflict?.detail) ?? 'legacy';
            releasePendingOnParkedRemoval(nextState, key, detail, conflictParkedAt(raw));
            logs.push(expiryLog(raw, 'conflict', detail, at, now));
          }
        } else {
          kept.set(activeLane ? entryKey : key, raw);
          nextExpiry = nextExpiry === null ? expiry : Math.min(nextExpiry, expiry);
        }
      }
      return {
        cursor: more && entries.length > 0 ? entries[entries.length - 1][0] : null,
        done: !more,
        more,
        kept,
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
    if (saved === undefined && !activeLane.more && !conflictLane.more) {
      let rows = 0;
      let bytes = 0;
      for (const raw of activeLane.kept.values()) {
        rows += 1;
        bytes += rowBytes(raw);
      }
      for (const raw of conflictLane.kept.values()) {
        rows += 1;
        bytes += rowBytes(raw);
      }
      nextState.rows = rows;
      nextState.bytes = bytes;
      nextState.conflicts = conflictLane.kept.size;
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
      const parkedByKey = new Map<string, unknown>();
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
        if (raw && typeof raw === 'object') {
          parkedByKey.set(key.slice(CONFLICT_PREFIX.length), raw);
        }
      }
      nextState.rows = rows;
      nextState.bytes = bytes;
      nextState.conflicts = conflicts;
      reconcilePendingState(nextState, parkedByKey);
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
    if (!statesEqual(initialState, nextState) || legacyPage) {
      writes.push({ key: DEAD_LETTER_BACKUP_COUNTERS_KEY, value: nextState });
      if (legacyPage) deletes.push(PAGE_KEY);
    }
    if (deletes.length > 0 || writes.length > 0) {
      // One synchronous batch: row removals, stamps, counters, pending summary and cursor commit
      // together with the deletions that produced them.
      await Promise.all([
        ...deletes.map(key => storage.delete(key)),
        ...writes.map(({ key, value }) => storage.put(key, value)),
      ]);
    }
    return { next: more ? null : nextExpiry, more, logs, counters: nextState };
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
    const { state, legacyPage } = await readState(storage);
    const current = state.page;
    const pending = current.conflicts + current.invalid;
    if (pending === 0 && state.unpaged === 0 && !legacyPage) return null;
    const cleared: BackupState = {
      ...state,
      unpaged: 0,
      page: { ...emptyPageState(), lastPageAt: current.lastPageAt },
    };
    await writeStateBatch(storage, cleared, [], [], legacyPage);
    return pending > 0 ? current : null;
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
