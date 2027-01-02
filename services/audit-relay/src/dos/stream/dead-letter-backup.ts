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
 * Retry-state sidecar: one compact record per active row, `<prefix><R2 key>`. Retry updates
 * change only this key, leaving the row's immutable payload bytes untouched. It is removed in
 * the same atomic batch as the row's delivery, parking, expiry or malformed-row removal.
 */
export const RETRY_PREFIX = 'dead_letter_backup_retry:';
/**
 * The due index: one key per active row, `<prefix><notBefore, 15 digits>:<R2 key>`, so a listing
 * is deadline order and a wake reads only rows that are due. It is written in the same atomic
 * write as the row it points at, so it always names exactly the active rows.
 */
const DUE_PREFIX = 'dead_letter_backup_due:';
const DUE_DIGITS = 15;
/**
 * The compact expiry index: one key per retained row, ordered by immutable intake timestamp.
 * Keys are `<prefix><intake, 15 digits>:<a|c>:<stored row key>` so a planner reads the first
 * entry and a sweep reads only entries whose intake is already due. Values carry expiry,
 * accounting, log and ownership metadata only, never the raw payload bytes.
 */
const EXPIRY_PREFIX = 'dead_letter_backup_expiry:';
const EXPIRY_MIGRATION_KEY = 'dead_letter_backup_expiry_migration';
export const CONFLICT_PREFIX = 'dead_letter_backup_conflict:';
export const DEAD_LETTER_BACKUP_COUNTERS_KEY = 'dead_letter_backup_counters';
const PAGE_KEY = 'dead_letter_backup_page';
/** Bounded rows inspected by one expiry sweep page per dead-letter prefix. */
const SWEEP_LIMIT = DEAD_LETTER_BACKUP_MAX_ROWS + 1;
/** Bounded raw rows indexed by one backfill page per lane. */
const BACKFILL_LIMIT = DEAD_LETTER_BACKUP_MAX_ROWS;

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

type ExpiryLane = 'active' | 'conflict';

type ExpiryLogFields = {
  queue: string | null;
  stream: string | null;
  fromSeq: number | null;
  toSeq: number | null;
  fate: 'waiting' | 'lost' | 'refused' | null;
};

/** Compact index metadata: enough to expire, account, log and discover custody, no bytes. */
type ExpiryEntry = {
  lane: ExpiryLane;
  at: number | null;
  size: number;
  malformed: boolean;
  log: ExpiryLogFields;
  detail?: ParkDetail | 'legacy';
  conflictAt?: number | null;
  owner?: string | null;
};

/** Resumable backfill position for the legacy raw active and parked rows. */
type ExpiryMigration = {
  active: string | null;
  activeDone: boolean;
  conflicts: string | null;
  conflictsDone: boolean;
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

function retryKey(key: string): string {
  return `${RETRY_PREFIX}${key}`;
}

function parseRetryState(value: unknown): BackupRetry | null {
  if (!isRecord(value)) return null;
  const attempts = value.attempts;
  if (typeof attempts !== 'number' || !Number.isFinite(attempts) || attempts < 0) return null;
  const notBefore = value.notBefore;
  if (typeof notBefore !== 'number' || !Number.isFinite(notBefore)) return null;
  const stage: ExactWriteStage | null | undefined =
    value.stage === null
      ? null
      : value.stage === 'put' || value.stage === 'readback'
        ? value.stage
        : undefined;
  const error: string | null | undefined =
    value.error === null ? null : typeof value.error === 'string' ? value.error : undefined;
  const stuck: boolean | undefined = typeof value.stuck === 'boolean' ? value.stuck : undefined;
  if (stage === undefined || error === undefined || stuck === undefined) return null;
  return { attempts, notBefore, stage, error, stuck };
}

function dueStart(notBefore: number): string {
  return `${DUE_PREFIX}${String(notBefore).padStart(DUE_DIGITS, '0')}`;
}

function dueKey(notBefore: number, key: string): string {
  return `${dueStart(notBefore)}:${key}`;
}

const EMPTY_EXPIRY_LOG: ExpiryLogFields = {
  queue: null,
  stream: null,
  fromSeq: null,
  toSeq: null,
  fate: null,
};

function expiryKey(at: number | null, lane: ExpiryLane, key: string): string {
  const ts = at !== null && Number.isFinite(at) && at > 0 ? Math.floor(at) : 0;
  return `${EXPIRY_PREFIX}${String(ts).padStart(DUE_DIGITS, '0')}:${lane === 'active' ? 'a' : 'c'}:${key}`;
}

type ParsedExpiryKey = { ts: number; lane: ExpiryLane; storedKey: string };

function parseExpiryKey(value: string): ParsedExpiryKey | null {
  if (!value.startsWith(EXPIRY_PREFIX)) return null;
  const rest = value.slice(EXPIRY_PREFIX.length);
  if (rest.length < DUE_DIGITS + 3) return null;
  const digits = rest.slice(0, DUE_DIGITS);
  if (!/^\d+$/.test(digits)) return null;
  if (rest[DUE_DIGITS] !== ':') return null;
  const lane = rest[DUE_DIGITS + 1];
  if (lane !== 'a' && lane !== 'c') return null;
  if (rest[DUE_DIGITS + 2] !== ':') return null;
  const storedKey = rest.slice(DUE_DIGITS + 3);
  if (storedKey.length === 0) return null;
  return { ts: Number(digits), lane: lane === 'a' ? 'active' : 'conflict', storedKey };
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

function expiryLogFields(row: unknown): ExpiryLogFields {
  const fields = logFields(row);
  return {
    queue: fields.queue,
    stream: fields.stream,
    fromSeq: fields.fromSeq,
    toSeq: fields.toSeq,
    fate: fields.fate,
  };
}

function rawConflictDetail(row: unknown): ParkDetail | 'legacy' {
  if (!row || typeof row !== 'object') return 'legacy';
  const conflict = (row as { conflict?: unknown }).conflict;
  if (!conflict || typeof conflict !== 'object') return 'legacy';
  return asParkDetail((conflict as { detail?: unknown }).detail) ?? 'legacy';
}

function rawConflictOwner(row: unknown): string | null {
  if (!row || typeof row !== 'object') return UNKNOWN_STREAM_OBJECT;
  const owner = (row as { owner?: unknown }).owner;
  if (typeof owner === 'string') return owner;
  return owner === undefined || owner === null ? UNKNOWN_STREAM_OBJECT : null;
}

function expiryEntryFromRaw(lane: ExpiryLane, row: unknown): ExpiryEntry {
  if (!row || typeof row !== 'object') {
    return {
      lane,
      at: null,
      size: 0,
      malformed: true,
      log: { ...EMPTY_EXPIRY_LOG },
      ...(lane === 'conflict'
        ? { detail: 'legacy' as const, conflictAt: null, owner: UNKNOWN_STREAM_OBJECT }
        : {}),
    };
  }
  const entry: ExpiryEntry = {
    lane,
    at: intakeTimestamp(row),
    size: rowBytes(row),
    malformed: false,
    log: expiryLogFields(row),
  };
  if (lane === 'conflict') {
    entry.detail = rawConflictDetail(row);
    entry.conflictAt = conflictParkedAt(row);
    entry.owner = rawConflictOwner(row);
  }
  return entry;
}

function normalizeExpiryEntry(value: unknown, lane: ExpiryLane): ExpiryEntry {
  if (!isRecord(value)) {
    return {
      lane,
      at: null,
      size: 0,
      malformed: true,
      log: { ...EMPTY_EXPIRY_LOG },
      ...(lane === 'conflict' ? { detail: 'legacy' as const, conflictAt: null, owner: null } : {}),
    };
  }
  const rawLog = isRecord(value.log) ? value.log : {};
  const fate = rawLog.fate;
  const log: ExpiryLogFields = {
    queue: typeof rawLog.queue === 'string' ? rawLog.queue : null,
    stream: typeof rawLog.stream === 'string' ? rawLog.stream : null,
    fromSeq: finiteNumberOrNull(rawLog.fromSeq),
    toSeq: finiteNumberOrNull(rawLog.toSeq),
    fate: fate === 'waiting' || fate === 'lost' || fate === 'refused' ? fate : null,
  };
  const entry: ExpiryEntry = {
    lane,
    at: finiteNumberOrNull(value.at),
    size: nonNegativeNumber(value.size),
    malformed: value.malformed === true,
    log,
  };
  if (lane === 'conflict') {
    entry.detail = asExpiryDetail(value.detail) ?? 'legacy';
    entry.conflictAt = finiteNumberOrNull(value.conflictAt);
    entry.owner = typeof value.owner === 'string' ? value.owner : null;
  }
  return entry;
}

function expiryLogSource(entry: ExpiryEntry): ExpiryLogRow {
  return {
    queue: entry.log.queue ?? undefined,
    owner: entry.log.stream ?? undefined,
    disposition: {
      fromSeq: entry.log.fromSeq ?? undefined,
      toSeq: entry.log.toSeq ?? undefined,
      fate: entry.log.fate ?? undefined,
    },
  };
}

function defaultMigration(): ExpiryMigration {
  return { active: null, activeDone: false, conflicts: null, conflictsDone: false };
}

async function readExpiryMigration(
  storage: DurableObjectStorage
): Promise<{ state: ExpiryMigration; present: boolean }> {
  const raw = await storage.get<unknown>(EXPIRY_MIGRATION_KEY);
  if (!isRecord(raw)) return { state: defaultMigration(), present: raw !== undefined };
  return {
    state: {
      active: typeof raw.active === 'string' ? raw.active : null,
      activeDone: raw.activeDone === true,
      conflicts: typeof raw.conflicts === 'string' ? raw.conflicts : null,
      conflictsDone: raw.conflictsDone === true,
    },
    present: true,
  };
}

async function backfillExpiryIndex(storage: DurableObjectStorage): Promise<{
  done: boolean;
  changed: boolean;
  reconciled: { rows: number; bytes: number; conflicts: number } | null;
}> {
  const { state: current } = await readExpiryMigration(storage);
  if (current.activeDone && current.conflictsDone) {
    return { done: true, changed: false, reconciled: null };
  }
  const next: ExpiryMigration = { ...current };
  const puts: Array<{ key: string; value: unknown }> = [];
  const backfillLane = async (
    lane: ExpiryLane,
    prefix: string,
    cursor: string | null
  ): Promise<{ cursor: string | null; done: boolean }> => {
    const listed = await storage.list<unknown>({
      prefix,
      limit: BACKFILL_LIMIT + 1,
      ...(cursor !== null ? { startAfter: cursor } : {}),
    });
    const all = [...listed.entries()];
    const entries = all.slice(0, BACKFILL_LIMIT);
    const more = all.length > BACKFILL_LIMIT;
    for (const [entryKey, raw] of entries) {
      const storedKey = entryKey.slice(prefix.length);
      const entry = expiryEntryFromRaw(lane, raw);
      puts.push({ key: expiryKey(entry.at, lane, storedKey), value: entry });
    }
    return {
      cursor: more && entries.length > 0 ? entries[entries.length - 1][0] : null,
      done: !more,
    };
  };
  if (!next.activeDone) {
    const active = await backfillLane('active', ROW_PREFIX, next.active);
    next.active = active.cursor;
    next.activeDone = active.done;
  }
  if (!next.conflictsDone) {
    const conflicts = await backfillLane('conflict', CONFLICT_PREFIX, next.conflicts);
    next.conflicts = conflicts.cursor;
    next.conflictsDone = conflicts.done;
  }
  let reconciled: { rows: number; bytes: number; conflicts: number } | null = null;
  if (next.activeDone && next.conflictsDone) {
    // Reconcile counters once from compact metadata as the final backfill page commits; this
    // preserves the legacy first-complete-sweep correction without touching raw payload rows.
    const existing = await listAllRows(storage, EXPIRY_PREFIX);
    const byKey = new Map<string, unknown>(existing);
    for (const { key, value } of puts) {
      if (key.startsWith(EXPIRY_PREFIX)) byKey.set(key, value);
    }
    let rows = 0;
    let bytes = 0;
    let conflicts = 0;
    for (const [key, raw] of byKey) {
      const parsed = parseExpiryKey(key);
      if (!parsed) continue;
      const entry = normalizeExpiryEntry(raw, parsed.lane);
      rows += 1;
      bytes += entry.size;
      if (parsed.lane === 'conflict') conflicts += 1;
    }
    reconciled = { rows, bytes, conflicts };
  }
  puts.push({ key: EXPIRY_MIGRATION_KEY, value: next });
  await Promise.all(puts.map(({ key, value }) => storage.put(key, value)));
  return { done: next.activeDone && next.conflictsDone, changed: true, reconciled };
}

export async function isBackupExpiryIndexReady(storage: DurableObjectStorage): Promise<boolean> {
  const { state } = await readExpiryMigration(storage);
  return state.activeDone && state.conflictsDone;
}

/**
 * Ownership discovery for parked dead-letter rows: once the expiry index is complete, read only
 * compact metadata. Returns `ready: false` while legacy backfill still needs raw-row discovery.
 */
export async function indexedParkedBackupCustodyStream(
  storage: DurableObjectStorage,
  owns: (name: string) => boolean
): Promise<{ ready: boolean; stream: string | null }> {
  const { state } = await readExpiryMigration(storage);
  if (!(state.activeDone && state.conflictsDone)) return { ready: false, stream: null };
  let startAfter: string | undefined;
  for (;;) {
    const listed = await storage.list<unknown>({
      prefix: EXPIRY_PREFIX,
      limit: SWEEP_LIMIT,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    const entries = [...listed.entries()];
    for (const [entryKey, raw] of entries) {
      const parsed = parseExpiryKey(entryKey);
      if (!parsed || parsed.lane !== 'conflict') continue;
      if (!isRecord(raw) || raw.lane !== 'conflict') continue;
      const owner = raw.owner;
      if (typeof owner === 'string' && owns(owner)) return { ready: true, stream: owner };
    }
    if (entries.length < SWEEP_LIMIT || entries.length === 0) break;
    startAfter = entries[entries.length - 1][0];
  }
  return { ready: true, stream: null };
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
    const expiry = expiryEntryFromRaw('active', row);
    const nextState: BackupState = {
      ...checked.counters,
      rows: checked.counters.rows + 1,
      bytes: checked.counters.bytes + row.size,
      page: clonePageState(checked.counters.page),
    };
    await writeStateBatch(
      ctx.storage,
      nextState,
      [retryKey(row.key)],
      [
        { key: rowKey(row.key), value: row },
        { key: dueKey(heldAt, row.key), value: row.key },
        { key: expiryKey(expiry.at, 'active', row.key), value: expiry },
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

type ExpiryLogRow = {
  queue?: unknown;
  owner?: unknown;
  disposition?: { fromSeq?: unknown; toSeq?: unknown; fate?: unknown } | null;
  conflict?: { detail?: unknown } | null;
};

function logFields(row: unknown): ExpiryLogFields {
  const source: ExpiryLogRow = row && typeof row === 'object' ? (row as ExpiryLogRow) : {};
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
  row: ExpiryLogRow,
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
  const migration = await readExpiryMigration(storage);
  if (migration.present && !(migration.state.activeDone && migration.state.conflictsDone)) {
    // A partial index must never be trusted for the next wake: continue backfill immediately.
    return { next: now, truncated: false };
  }
  if (!(migration.state.activeDone && migration.state.conflictsDone)) {
    const counters = await storage.get<unknown>(DEAD_LETTER_BACKUP_COUNTERS_KEY);
    if (
      isRecord(counters) &&
      (nonNegativeInt(counters.rows) > 0 ||
        nonNegativeInt(counters.conflicts) > 0 ||
        nonNegativeInt(counters.unpaged) > 0 ||
        nonNegativeNumber(counters.bytes) > 0)
    ) {
      return { next: now, truncated: false };
    }
    // Absent counters on an empty/unstarted object keep the legacy exact planner until the
    // first drain writes the completion marker; raw rows without counters still get a wake.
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
  // The index is ordered by intake timestamp, so its first entry is the earliest expiry.
  const listed = await storage.list<unknown>({ prefix: EXPIRY_PREFIX, limit: 1 });
  const entries = [...listed.entries()];
  if (entries.length === 0) return { next: null, truncated: false };
  const [entryKey, raw] = entries[0];
  const parsed = parseExpiryKey(entryKey);
  if (
    !parsed ||
    !isRecord(raw) ||
    raw.lane !== parsed.lane ||
    raw.malformed === true ||
    typeof raw.at !== 'number' ||
    !Number.isFinite(raw.at)
  ) {
    return { next: now, truncated: false };
  }
  return { next: raw.at + ARCHIVE_RETENTION_MS, truncated: false };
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
    const conflictAt = Date.now();
    const parked: ConflictRow = { ...row, conflict: { detail, at: conflictAt } };
    const activeAt = intakeTimestamp(row);
    const parkedExpiry = expiryEntryFromRaw('conflict', parked);
    await writeStateBatch(
      storage,
      nextState,
      [indexKey, rowKey(key), expiryKey(activeAt, 'active', key), retryKey(key)],
      [
        { key: conflictKey(key), value: parked },
        {
          key: expiryKey(parkedExpiry.at, 'conflict', key),
          value: parkedExpiry,
        },
      ],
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
        [
          indexKey,
          rowKey(row.key),
          expiryKey(intakeTimestamp(row), 'active', row.key),
          retryKey(row.key),
        ],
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
  // One atomic write: the row's new deadline, moved due entry and refreshed expiry metadata.
  // The active row itself is never rewritten here; only the compact retry sidecar changes.
  const expiry = expiryEntryFromRaw('active', row);
  await ctx.serialiseState(async () => {
    await Promise.all([
      storage.delete(indexKey),
      storage.put<string>(dueKey(retry.notBefore, row.key), row.key),
      storage.put<BackupRetry>(retryKey(row.key), retry),
      storage.put(expiryKey(expiry.at, 'active', row.key), expiry),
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
    deletes.push(rowKey(key), expiryKey(intakeAt, 'active', key), retryKey(key));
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
    const migrated = await backfillExpiryIndex(storage);
    const { state: initialState, legacyPage } = await readState(storage);
    if (!migrated.done) {
      // Finish the bounded backfill before trusting any expiry index view.
      return {
        more: true,
        logs: [] as string[],
        counters: initialState,
      };
    }
    const nextState = cloneState(initialState);
    if (migrated.reconciled !== null) {
      nextState.rows = migrated.reconciled.rows;
      nextState.bytes = migrated.reconciled.bytes;
      nextState.conflicts = migrated.reconciled.conflicts;
    }
    const deletes: string[] = [];
    const deleteSet = new Set<string>();
    const writes: Array<{ key: string; value: unknown }> = [];
    const logs: string[] = [];
    const removedActiveKeys = new Set<string>();
    const removedExpiryIndexKeys = new Set<string>();
    let malformed = false;
    const addDelete = (key: string): void => {
      if (deleteSet.has(key)) return;
      deleteSet.add(key);
      deletes.push(key);
    };

    const dueTs = Math.max(0, Math.floor(now - ARCHIVE_RETENTION_MS));
    const dueEnd = `${EXPIRY_PREFIX}${String(dueTs + 1).padStart(DUE_DIGITS, '0')}`;
    const listed = await storage.list<unknown>({
      prefix: EXPIRY_PREFIX,
      end: dueEnd,
      limit: SWEEP_LIMIT + 1,
    });
    const all = [...listed.entries()];
    const entries = all.slice(0, SWEEP_LIMIT);
    const more = all.length > SWEEP_LIMIT;
    for (const [entryKey, rawMeta] of entries) {
      const parsed = parseExpiryKey(entryKey);
      if (!parsed) {
        addDelete(entryKey);
        removedExpiryIndexKeys.add(entryKey);
        malformed = true;
        continue;
      }
      const rawKey =
        parsed.lane === 'active' ? rowKey(parsed.storedKey) : conflictKey(parsed.storedKey);
      const valueMatchesLane = isRecord(rawMeta) && rawMeta.lane === parsed.lane;
      const meta = normalizeExpiryEntry(rawMeta, parsed.lane);
      if (!valueMatchesLane) {
        meta.malformed = true;
        meta.at = null;
        meta.size = 0;
        meta.log = { ...EMPTY_EXPIRY_LOG };
        if (parsed.lane === 'conflict') {
          meta.detail = 'legacy';
          meta.conflictAt = null;
        }
      }
      if (!meta.malformed && meta.at === null) {
        const raw = await storage.get<unknown>(rawKey);
        if (raw !== undefined && raw !== null && typeof raw === 'object') {
          const stampedAt = now;
          const stampedRaw = { ...(raw as Record<string, unknown>), heldAt: stampedAt };
          writes.push({ key: rawKey, value: stampedRaw });
          const stampedMeta = expiryEntryFromRaw(parsed.lane, stampedRaw);
          addDelete(entryKey);
          writes.push({
            key: expiryKey(stampedAt, parsed.lane, parsed.storedKey),
            value: stampedMeta,
          });
          continue;
        }
        if (raw === undefined) {
          addDelete(entryKey);
          if (parsed.lane === 'active') addDelete(retryKey(parsed.storedKey));
          removedExpiryIndexKeys.add(entryKey);
          malformed = true;
          continue;
        }
        meta.malformed = true;
        meta.at = null;
        meta.size = 0;
        meta.log = { ...EMPTY_EXPIRY_LOG };
        if (parsed.lane === 'conflict') {
          meta.detail = 'legacy';
          meta.conflictAt = null;
        }
      }
      if (meta.malformed) {
        addDelete(entryKey);
        addDelete(rawKey);
        if (parsed.lane === 'active') addDelete(retryKey(parsed.storedKey));
        removedExpiryIndexKeys.add(entryKey);
        nextState.rows = Math.max(0, nextState.rows - 1);
        if (parsed.lane === 'active') {
          removedActiveKeys.add(parsed.storedKey);
          logs.push(expiryLog({}, 'active', null, now, now));
        } else {
          nextState.conflicts = Math.max(0, nextState.conflicts - 1);
          releasePendingOnParkedRemoval(nextState, parsed.storedKey, 'legacy');
          logs.push(expiryLog({}, 'conflict', 'legacy', now, now));
        }
        malformed = true;
        continue;
      }
      const at = meta.at;
      if (at === null) continue;
      const expiry = at + ARCHIVE_RETENTION_MS;
      if (now >= expiry) {
        addDelete(entryKey);
        addDelete(rawKey);
        if (parsed.lane === 'active') addDelete(retryKey(parsed.storedKey));
        removedExpiryIndexKeys.add(entryKey);
        nextState.rows = Math.max(0, nextState.rows - 1);
        nextState.bytes = Math.max(0, nextState.bytes - meta.size);
        if (parsed.lane === 'active') {
          // Delete its due entry by the row's own stored key, never an untrusted field that
          // could collide with another active row's due entry.
          removedActiveKeys.add(parsed.storedKey);
          logs.push(expiryLog(expiryLogSource(meta), 'active', null, at, now));
        } else {
          nextState.conflicts = Math.max(0, nextState.conflicts - 1);
          const detail = asExpiryDetail(meta.detail) ?? 'legacy';
          releasePendingOnParkedRemoval(
            nextState,
            parsed.storedKey,
            detail,
            meta.conflictAt ?? null
          );
          logs.push(expiryLog(expiryLogSource(meta), 'conflict', detail, at, now));
        }
      } else {
        const properKey = expiryKey(at, parsed.lane, parsed.storedKey);
        if (properKey !== entryKey) {
          addDelete(entryKey);
          writes.push({ key: properKey, value: meta });
        }
      }
    }
    if (removedActiveKeys.size > 0) {
      const dueEntries = await storage.list<string>({ prefix: DUE_PREFIX });
      for (const [indexKey] of dueEntries) {
        const suffix = indexKey.slice(DUE_PREFIX.length + DUE_DIGITS + 1);
        if (removedActiveKeys.has(suffix)) addDelete(indexKey);
      }
    }
    if (malformed) {
      // A non-object or stale entry carries no trustworthy size: recompute row/byte/conflict
      // totals from the remaining compact index metadata so counters cannot stay charged.
      const indexRows = await listAllRows(storage, EXPIRY_PREFIX);
      let rows = 0;
      let bytes = 0;
      let conflicts = 0;
      const parkedByKey = new Map<string, unknown>();
      for (const [key, raw] of indexRows) {
        if (removedExpiryIndexKeys.has(key)) continue;
        const parsed = parseExpiryKey(key);
        if (!parsed) continue;
        const entry = normalizeExpiryEntry(raw, parsed.lane);
        rows += 1;
        bytes += entry.size;
        if (parsed.lane === 'conflict') {
          conflicts += 1;
          if (!entry.malformed) {
            parkedByKey.set(parsed.storedKey, {
              conflict: { detail: entry.detail ?? 'legacy' },
            });
          }
        }
      }
      nextState.rows = rows;
      nextState.bytes = bytes;
      nextState.conflicts = conflicts;
      reconcilePendingState(nextState, parkedByKey);
    }
    if (!statesEqual(initialState, nextState) || legacyPage) {
      writes.push({ key: DEAD_LETTER_BACKUP_COUNTERS_KEY, value: nextState });
      if (legacyPage) addDelete(PAGE_KEY);
    }
    if (deletes.length > 0 || writes.length > 0) {
      // One synchronous batch: row removals, stamps, index moves, counters and pending summary
      // commit together with the deletions that produced them.
      await Promise.all([
        ...deletes.map(key => storage.delete(key)),
        ...writes.map(({ key, value }) => storage.put(key, value)),
      ]);
    }
    return { more, logs, counters: nextState };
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
      const [row, sidecar] = await Promise.all([
        storage.get<BackupRow>(rowKey(key)),
        storage.get<unknown>(retryKey(key)),
      ]);
      if (!row || typeof row !== 'object') {
        await Promise.all([storage.delete(indexKey), storage.delete(retryKey(key))]);
        continue;
      }
      const retry: BackupRetry | undefined = parseRetryState(sidecar) ?? row.retry;
      // An entry whose row is gone, malformed, or not the row's current deadline is stale.
      if (
        !retry ||
        typeof retry.notBefore !== 'number' ||
        !Number.isFinite(retry.notBefore) ||
        indexKey !== dueKey(retry.notBefore, key)
      ) {
        await storage.delete(indexKey);
        continue;
      }
      const currentRow: BackupRow = { ...row, retry };
      const at = intakeTimestamp(currentRow);
      const current = Date.now();
      if (at !== null && current >= at + ARCHIVE_RETENTION_MS) {
        await purgeActiveRow(ctx, indexKey, key, currentRow, at, current);
        continue;
      }
      if (await rowIntact(ctx, key, currentRow)) {
        if (currentRow.owner !== null) await ctx.noteStream(currentRow.owner);
        const outcome = await settleRow(ctx, indexKey, currentRow);
        if (outcome === 'parked') {
          parkedDueExpiries.push((at ?? Date.now()) + ARCHIVE_RETENTION_MS);
        }
      } else {
        await park(ctx, indexKey, key, currentRow, 'row_integrity');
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
    // The bounded backfill/sweep has more pages: wake at once for immediate continuation.
    dues.push(Date.now());
  } else {
    // Always re-read the post-loop expiry so a conflict row parked by the due loop gets a wake
    // even when no due row was processed.
    const remaining = await earliestBackupExpiry(storage);
    const candidates = [
      remaining.next,
      ...parkedDueExpiries,
      ...(remaining.truncated ? [Date.now()] : []),
    ].filter((wake): wake is number => wake !== null);
    if (candidates.length > 0) dues.push(Math.min(...candidates));
  }
  return dues.length > 0 ? Math.min(...dues) : null;
}
