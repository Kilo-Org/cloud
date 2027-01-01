import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  SANDBOX_PROCESS_INVENTORY_MAX,
  type SandboxProcessInventoryEntry,
} from '../../shared/control-plane-protocol.js';
import { sandboxProcesses as sandboxProcessesTable } from './sqlite-schema.js';

export type SandboxProcessDatabase = ReturnType<typeof drizzle>;

/** How long an admitted process may stay unreported before it is lost. */
const STARTING_GRACE_MS = 60_000;
const TERMINAL_RETENTION_MS = 24 * 60 * 60_000;
const TERMINAL_PRUNE_INTERVAL_MS = 5 * 60_000;
const LIVE_PROCESS_STATES = ['starting', 'running'];
/** Bounded inventory slice: all live rows (at most the admission cap) plus recent terminal rows. */
const SANDBOX_PROCESS_LIST_LIMIT = Math.max(200, SANDBOX_PROCESS_INVENTORY_MAX);

/** Last time each database pruned terminal rows from the heartbeat path. */
const lastTerminalPruneAt = new WeakMap<SandboxProcessDatabase, number>();

export const SANDBOX_PROCESS_RECORD_STATES = ['starting', 'running', 'exited', 'lost'] as const;
export type SandboxProcessRecordState = (typeof SANDBOX_PROCESS_RECORD_STATES)[number];

export type SandboxProcessRecord = {
  pid: string;
  idempotencyKey: string | null;
  requestSha256: string | null;
  argv: string[];
  cwd: string | null;
  status: SandboxProcessRecordState;
  allocationGeneration: string | null;
  startedAt: number | null;
  endedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  error: string | null;
  lastSeq: number;
  pendingSignal: string | null;
  pendingSignalExpiresAt: number | null;
  pendingSignalRequestId: string | null;
  updatedAt: number;
};

/** A listed process omits `argv`, which the bounded list query does not select. */
export type SandboxProcessListRecord = Omit<SandboxProcessRecord, 'argv'>;

type SandboxProcessRow = typeof sandboxProcessesTable.$inferSelect;

function toRecord(row: SandboxProcessRow): SandboxProcessRecord {
  let argv: string[] = [];
  try {
    const parsed = JSON.parse(row.argv_json) as unknown;
    if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) argv = parsed;
  } catch {
    argv = [];
  }
  return {
    pid: row.pid,
    idempotencyKey: row.idempotency_key,
    requestSha256: row.request_sha256,
    argv,
    cwd: row.cwd,
    status: row.status as SandboxProcessRecordState,
    allocationGeneration: row.allocation_generation,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    exitCode: row.exit_code,
    signal: row.signal,
    timedOut: row.timed_out,
    error: row.error,
    lastSeq: row.last_seq,
    pendingSignal: row.pending_signal,
    pendingSignalExpiresAt: row.pending_signal_expires_at,
    pendingSignalRequestId: row.pending_signal_request_id,
    updatedAt: row.updated_at,
  };
}

export function readSandboxProcess(
  db: SandboxProcessDatabase,
  pid: string
): SandboxProcessRecord | null {
  const row = db
    .select()
    .from(sandboxProcessesTable)
    .where(eq(sandboxProcessesTable.pid, pid))
    .get();
  return row === undefined ? null : toRecord(row);
}

export type SandboxProcessStatus = Pick<
  SandboxProcessRecord,
  'status' | 'exitCode' | 'signal' | 'timedOut' | 'error' | 'lastSeq'
>;

/** Reads only the lifecycle and exit fields by primary key, without parsing argv. */
export function readSandboxProcessStatus(
  db: SandboxProcessDatabase,
  pid: string
): SandboxProcessStatus | null {
  const row = db
    .select({
      status: sandboxProcessesTable.status,
      exitCode: sandboxProcessesTable.exit_code,
      signal: sandboxProcessesTable.signal,
      timedOut: sandboxProcessesTable.timed_out,
      error: sandboxProcessesTable.error,
      lastSeq: sandboxProcessesTable.last_seq,
    })
    .from(sandboxProcessesTable)
    .where(eq(sandboxProcessesTable.pid, pid))
    .get();
  if (row === undefined) return null;
  return {
    status: row.status as SandboxProcessRecordState,
    exitCode: row.exitCode,
    signal: row.signal,
    timedOut: row.timedOut,
    error: row.error,
    lastSeq: row.lastSeq,
  };
}

export type SandboxProcessControl = Pick<SandboxProcessRecord, 'status' | 'allocationGeneration'>;

/** Reads only the lifecycle state and allocation generation by primary key, without parsing argv. */
export function readSandboxProcessControl(
  db: SandboxProcessDatabase,
  pid: string
): SandboxProcessControl | null {
  const row = db
    .select({
      status: sandboxProcessesTable.status,
      allocationGeneration: sandboxProcessesTable.allocation_generation,
    })
    .from(sandboxProcessesTable)
    .where(eq(sandboxProcessesTable.pid, pid))
    .get();
  if (row === undefined) return null;
  return {
    status: row.status as SandboxProcessRecordState,
    allocationGeneration: row.allocationGeneration,
  };
}

export type SandboxProcessStartRecord = Pick<
  SandboxProcessRecord,
  'pid' | 'idempotencyKey' | 'requestSha256' | 'status'
>;

const sandboxProcessStartColumns = {
  pid: sandboxProcessesTable.pid,
  idempotencyKey: sandboxProcessesTable.idempotency_key,
  requestSha256: sandboxProcessesTable.request_sha256,
  status: sandboxProcessesTable.status,
};

function projectSandboxProcessStart(row: {
  pid: string;
  idempotencyKey: string | null;
  requestSha256: string | null;
  status: string;
}): SandboxProcessStartRecord {
  return {
    pid: row.pid,
    idempotencyKey: row.idempotencyKey,
    requestSha256: row.requestSha256,
    status: row.status as SandboxProcessRecordState,
  };
}

function readSandboxProcessStart(
  db: SandboxProcessDatabase,
  pid: string
): SandboxProcessStartRecord | null {
  const row = db
    .select(sandboxProcessStartColumns)
    .from(sandboxProcessesTable)
    .where(eq(sandboxProcessesTable.pid, pid))
    .get();
  return row === undefined ? null : projectSandboxProcessStart(row);
}

/** The process a client idempotency key already names, or null. */
function findSandboxProcessByIdempotencyKey(
  db: SandboxProcessDatabase,
  idempotencyKey: string
): SandboxProcessStartRecord | null {
  const row = db
    .select(sandboxProcessStartColumns)
    .from(sandboxProcessesTable)
    .where(eq(sandboxProcessesTable.idempotency_key, idempotencyKey))
    .get();
  return row === undefined ? null : projectSandboxProcessStart(row);
}

export function listSandboxProcesses(db: SandboxProcessDatabase): SandboxProcessListRecord[] {
  return db
    .select({
      pid: sandboxProcessesTable.pid,
      idempotencyKey: sandboxProcessesTable.idempotency_key,
      requestSha256: sandboxProcessesTable.request_sha256,
      cwd: sandboxProcessesTable.cwd,
      status: sandboxProcessesTable.status,
      allocationGeneration: sandboxProcessesTable.allocation_generation,
      startedAt: sandboxProcessesTable.started_at,
      endedAt: sandboxProcessesTable.ended_at,
      exitCode: sandboxProcessesTable.exit_code,
      signal: sandboxProcessesTable.signal,
      timedOut: sandboxProcessesTable.timed_out,
      error: sandboxProcessesTable.error,
      lastSeq: sandboxProcessesTable.last_seq,
      pendingSignal: sandboxProcessesTable.pending_signal,
      pendingSignalExpiresAt: sandboxProcessesTable.pending_signal_expires_at,
      pendingSignalRequestId: sandboxProcessesTable.pending_signal_request_id,
      updatedAt: sandboxProcessesTable.updated_at,
    })
    .from(sandboxProcessesTable)
    .orderBy(
      sql`case when ${sandboxProcessesTable.status} in ('starting', 'running') then 0 else 1 end`,
      desc(sandboxProcessesTable.started_at)
    )
    .limit(SANDBOX_PROCESS_LIST_LIMIT)
    .all()
    .map(row => ({
      pid: row.pid,
      idempotencyKey: row.idempotencyKey,
      requestSha256: row.requestSha256,
      cwd: row.cwd,
      status: row.status as SandboxProcessRecordState,
      allocationGeneration: row.allocationGeneration,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      exitCode: row.exitCode,
      signal: row.signal,
      timedOut: row.timedOut,
      error: row.error,
      lastSeq: row.lastSeq,
      pendingSignal: row.pendingSignal,
      pendingSignalExpiresAt: row.pendingSignalExpiresAt,
      pendingSignalRequestId: row.pendingSignalRequestId,
      updatedAt: row.updatedAt,
    }))
    .sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));
}

/** Processes a snapshot capture must fence against: they can still write. */
export function isLiveSandboxProcess(record: Pick<SandboxProcessRecord, 'status'>): boolean {
  return record.status === 'starting' || record.status === 'running';
}

/** Whether any process is starting or running, using a covering index probe. */
export function hasLiveSandboxProcesses(db: SandboxProcessDatabase): boolean {
  return (
    db
      .select({ status: sandboxProcessesTable.status })
      .from(sandboxProcessesTable)
      .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
      .limit(1)
      .get() !== undefined
  );
}

/** Counts starting or running processes without loading full rows. */
export function countLiveSandboxProcesses(db: SandboxProcessDatabase): number {
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(sandboxProcessesTable)
    .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
    .get();
  return row?.count ?? 0;
}

/** PIDs of live processes visible to `allocationId`, projecting only the pid column. */
export function liveSandboxProcessPidsForAllocation(
  db: SandboxProcessDatabase,
  allocationId: string
): string[] {
  return db
    .select({ pid: sandboxProcessesTable.pid })
    .from(sandboxProcessesTable)
    .where(
      and(
        inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES),
        or(
          isNull(sandboxProcessesTable.allocation_generation),
          eq(sandboxProcessesTable.allocation_generation, allocationId)
        )
      )
    )
    .all()
    .map(row => row.pid);
}

/** Earliest pending signal expiry of running processes, as one aggregate query. */
export function nextRunningSandboxProcessSignalExpiry(
  db: SandboxProcessDatabase,
  now: number = Date.now()
): number | null {
  const row = db
    .select({
      count: sql<number>`count(*)`,
      expiresAt: sql<number | null>`min(${sandboxProcessesTable.pending_signal_expires_at})`,
    })
    .from(sandboxProcessesTable)
    .where(
      and(
        eq(sandboxProcessesTable.status, 'running'),
        isNotNull(sandboxProcessesTable.pending_signal)
      )
    )
    .get();
  if (row === undefined || row.count === 0) return null;
  return row.expiresAt === null ? now + 10_000 : row.expiresAt;
}

export function liveSandboxProcesses(db: SandboxProcessDatabase): SandboxProcessRecord[] {
  return db
    .select()
    .from(sandboxProcessesTable)
    .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
    .all()
    .map(toRecord);
}

export type PendingSandboxProcessSignal = Pick<
  SandboxProcessRecord,
  | 'pid'
  | 'status'
  | 'allocationGeneration'
  | 'pendingSignal'
  | 'pendingSignalExpiresAt'
  | 'pendingSignalRequestId'
>;

/** Processes with a signal awaiting acknowledgement, without parsing argv. */
export function pendingSandboxProcessSignals(
  db: SandboxProcessDatabase
): PendingSandboxProcessSignal[] {
  return db
    .select({
      pid: sandboxProcessesTable.pid,
      status: sandboxProcessesTable.status,
      allocationGeneration: sandboxProcessesTable.allocation_generation,
      pendingSignal: sandboxProcessesTable.pending_signal,
      pendingSignalExpiresAt: sandboxProcessesTable.pending_signal_expires_at,
      pendingSignalRequestId: sandboxProcessesTable.pending_signal_request_id,
    })
    .from(sandboxProcessesTable)
    .where(
      and(
        inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES),
        isNotNull(sandboxProcessesTable.pending_signal)
      )
    )
    .all()
    .map(row => ({
      pid: row.pid,
      status: row.status as SandboxProcessRecordState,
      allocationGeneration: row.allocationGeneration,
      pendingSignal: row.pendingSignal,
      pendingSignalExpiresAt: row.pendingSignalExpiresAt,
      pendingSignalRequestId: row.pendingSignalRequestId,
    }));
}

/**
 * One process start. The idempotency key makes a lost response safe: the same
 * key with the same request hash returns the recorded process, and the same key
 * with another request is a conflict.
 */
export type RecordProcessStartInput = {
  pid: string;
  argv: string[];
  cwd: string | null;
  allocationGeneration: string;
  idempotencyKey: string | null;
  requestSha256: string | null;
  startedAt: number;
};

/** Looks up a retained start before the caller checks admission for a new one. */
export function classifySandboxProcessStart(
  db: SandboxProcessDatabase,
  input: Pick<RecordProcessStartInput, 'pid' | 'idempotencyKey' | 'requestSha256' | 'startedAt'>
):
  | { kind: 'replayed'; record: SandboxProcessStartRecord }
  | { kind: 'conflict'; existing: SandboxProcessStartRecord }
  | null {
  pruneTerminalSandboxProcesses(db, input.startedAt);
  const existing = readSandboxProcessStart(db, input.pid);
  if (existing !== null && existing.idempotencyKey !== input.idempotencyKey)
    return { kind: 'conflict', existing };
  const record =
    existing ??
    (input.idempotencyKey === null
      ? null
      : findSandboxProcessByIdempotencyKey(db, input.idempotencyKey));
  if (record !== null) {
    return input.requestSha256 !== null && record.requestSha256 === input.requestSha256
      ? { kind: 'replayed', record }
      : { kind: 'conflict', existing: record };
  }
  return null;
}

/** Records a start after the caller has confirmed it is new and admissible. */
export function recordSandboxProcessStart(
  db: SandboxProcessDatabase,
  input: RecordProcessStartInput
): { kind: 'created'; record: SandboxProcessRecord } {
  db.insert(sandboxProcessesTable)
    .values({
      pid: input.pid,
      idempotency_key: input.idempotencyKey,
      request_sha256: input.requestSha256,
      argv_json: JSON.stringify(input.argv),
      cwd: input.cwd,
      status: 'starting',
      allocation_generation: input.allocationGeneration,
      started_at: input.startedAt,
      ended_at: null,
      exit_code: null,
      signal: null,
      last_seq: 0,
      pending_signal: null,
      pending_signal_expires_at: null,
      pending_signal_request_id: null,
      updated_at: input.startedAt,
    })
    .run();
  return {
    kind: 'created',
    record: {
      pid: input.pid,
      idempotencyKey: input.idempotencyKey,
      requestSha256: input.requestSha256,
      argv: input.argv,
      cwd: input.cwd,
      status: 'starting',
      allocationGeneration: input.allocationGeneration,
      startedAt: input.startedAt,
      endedAt: null,
      exitCode: null,
      signal: null,
      timedOut: false,
      error: null,
      lastSeq: 0,
      pendingSignal: null,
      pendingSignalExpiresAt: null,
      pendingSignalRequestId: null,
      updatedAt: input.startedAt,
    },
  };
}

export function markSandboxProcessRunning(
  db: SandboxProcessDatabase,
  pid: string,
  allocationId?: string
): void {
  const now = Date.now();
  const transitionable =
    allocationId === undefined
      ? eq(sandboxProcessesTable.status, 'starting')
      : or(
          eq(sandboxProcessesTable.status, 'starting'),
          and(
            eq(sandboxProcessesTable.status, 'lost'),
            eq(sandboxProcessesTable.allocation_generation, allocationId)
          )
        );
  db.update(sandboxProcessesTable)
    .set({
      status: 'running',
      started_at: sql<number | null>`coalesce(${sandboxProcessesTable.started_at}, ${now})`,
      ended_at: null,
      updated_at: now,
    })
    .where(and(eq(sandboxProcessesTable.pid, pid), transitionable))
    .run();
}

export function recordSandboxProcessOutput(
  db: SandboxProcessDatabase,
  input: { pid: string; seq: number }
): void {
  const nextSeq = input.seq + 1;
  db.update(sandboxProcessesTable)
    .set({ last_seq: nextSeq, updated_at: Date.now() })
    .where(
      and(eq(sandboxProcessesTable.pid, input.pid), lt(sandboxProcessesTable.last_seq, nextSeq))
    )
    .run();
}

export function recordSandboxProcessExit(
  db: SandboxProcessDatabase,
  input: {
    pid: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    error: string | null;
    endedAt: number;
  }
): SandboxProcessRecord | null {
  // A terminal frame is authoritative for the exact allocation the DO has
  // already fenced by generation. It corrects a row the live inventory reported
  // lost, so a recoverable exit is not thrown away. An already exited row is
  // returned unchanged rather than overwritten.
  const updated = db
    .update(sandboxProcessesTable)
    .set({
      status: 'exited',
      exit_code: input.exitCode,
      signal: input.signal,
      timed_out: input.timedOut,
      error: input.error,
      ended_at: input.endedAt,
      updated_at: input.endedAt,
      pending_signal: null,
      pending_signal_expires_at: null,
      pending_signal_request_id: null,
    })
    .where(
      and(eq(sandboxProcessesTable.pid, input.pid), ne(sandboxProcessesTable.status, 'exited'))
    )
    .returning()
    .get();
  return updated === undefined ? readSandboxProcess(db, input.pid) : toRecord(updated);
}

/**
 * A signal the DO wants delivered. It is persisted first so a stop that races
 * eviction is not lost; the wrapper confirms delivery with a correlated result.
 */
export function recordSandboxProcessSignal(
  db: SandboxProcessDatabase,
  input: { pid: string; signal: string; expiresAt: number; requestId: string; allocationId: string }
): SandboxProcessRecord | null {
  const updated = db
    .update(sandboxProcessesTable)
    .set({
      allocation_generation: input.allocationId,
      pending_signal: input.signal,
      pending_signal_expires_at: input.expiresAt,
      pending_signal_request_id: input.requestId,
      updated_at: Date.now(),
    })
    .where(eq(sandboxProcessesTable.pid, input.pid))
    .returning()
    .get();
  return updated === undefined ? null : toRecord(updated);
}

export function clearSandboxProcessSignal(
  db: SandboxProcessDatabase,
  pid: string
): SandboxProcessRecord | null {
  const updated = db
    .update(sandboxProcessesTable)
    .set({
      pending_signal: null,
      pending_signal_expires_at: null,
      pending_signal_request_id: null,
      updated_at: Date.now(),
    })
    .where(eq(sandboxProcessesTable.pid, pid))
    .returning()
    .get();
  return updated === undefined ? null : toRecord(updated);
}

export function acknowledgeSandboxProcessSignal(
  db: SandboxProcessDatabase,
  requestId: string,
  allocationId: string
): boolean {
  return (
    db
      .update(sandboxProcessesTable)
      .set({
        pending_signal: null,
        pending_signal_expires_at: null,
        pending_signal_request_id: null,
        updated_at: Date.now(),
      })
      .where(
        and(
          inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES),
          eq(sandboxProcessesTable.pending_signal_request_id, requestId),
          eq(sandboxProcessesTable.allocation_generation, allocationId),
          gt(sandboxProcessesTable.pending_signal_expires_at, Date.now())
        )
      )
      .returning({ pid: sandboxProcessesTable.pid })
      .get() !== undefined
  );
}

export type ProcessInventoryReconciliation = {
  /** Rows the wrapper reports running but this DO did not record. */
  adopted: string[];
  /** Rows recorded live that the wrapper no longer has. */
  lost: string[];
  /** Rows recorded live that the wrapper already finished. */
  exited: string[];
};

/**
 * Reconciles the SQLite process table from the wrapper's authoritative
 * inventory, which arrives in `hello` and in every heartbeat. The idle check and
 * the snapshot fence read this table, so a DO eviction cannot leave a live
 * process invisible or a dead one busy forever.
 */
export function reconcileSandboxProcesses(
  db: SandboxProcessDatabase,
  inventory: readonly SandboxProcessInventoryEntry[],
  now: number = Date.now(),
  allocationId?: string
): ProcessInventoryReconciliation {
  const reported = new Map(inventory.map(entry => [entry.processId, entry.status]));
  const live = inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES);
  const known = new Map(
    db
      .select({
        pid: sandboxProcessesTable.pid,
        status: sandboxProcessesTable.status,
        allocationGeneration: sandboxProcessesTable.allocation_generation,
        updatedAt: sandboxProcessesTable.updated_at,
      })
      .from(sandboxProcessesTable)
      .where(
        reported.size === 0
          ? live
          : or(live, inArray(sandboxProcessesTable.pid, [...reported.keys()]))
      )
      .all()
      .map(row => [
        row.pid,
        {
          pid: row.pid,
          status: row.status as SandboxProcessRecordState,
          allocationGeneration: row.allocationGeneration,
          updatedAt: row.updatedAt,
        },
      ])
  );
  const adopted: string[] = [];
  const lost: string[] = [];
  const exited: string[] = [];
  const running: string[] = [];
  for (const [pid, record] of known) {
    if (record.status === 'exited') continue;
    const stale =
      allocationId !== undefined &&
      record.allocationGeneration !== null &&
      record.allocationGeneration !== allocationId;
    const status = stale ? undefined : reported.get(pid);
    if (status === 'running') {
      if (record.status !== 'running') running.push(pid);
      continue;
    }
    if (status === 'exited') {
      exited.push(pid);
      continue;
    }
    if (!isLiveSandboxProcess(record)) continue;
    // An empty inventory just after admission does not prove the start was lost.
    if (!stale && record.status === 'starting' && now - record.updatedAt < STARTING_GRACE_MS)
      continue;
    lost.push(pid);
  }
  for (const [pid, status] of reported) {
    if (known.has(pid) || status !== 'running') continue;
    adopted.push(pid);
  }
  const pruneDue = terminalPruneDue(db, now);
  if (
    running.length === 0 &&
    exited.length === 0 &&
    lost.length === 0 &&
    adopted.length === 0 &&
    !pruneDue
  )
    return { adopted, lost, exited };

  const runningNow = Date.now();
  const runningCondition =
    allocationId === undefined
      ? eq(sandboxProcessesTable.status, 'starting')
      : or(
          eq(sandboxProcessesTable.status, 'starting'),
          and(
            eq(sandboxProcessesTable.status, 'lost'),
            eq(sandboxProcessesTable.allocation_generation, allocationId)
          )
        );
  db.transaction(tx => {
    for (const chunk of chunks(running, RECONCILE_UPDATE_CHUNK_SIZE)) {
      tx.update(sandboxProcessesTable)
        .set({
          status: 'running',
          started_at: sql<
            number | null
          >`coalesce(${sandboxProcessesTable.started_at}, ${runningNow})`,
          ended_at: null,
          updated_at: runningNow,
        })
        .where(and(inArray(sandboxProcessesTable.pid, chunk), runningCondition))
        .run();
    }
    for (const chunk of chunks(exited, RECONCILE_UPDATE_CHUNK_SIZE)) {
      tx.update(sandboxProcessesTable)
        .set({
          status: 'exited',
          ended_at: now,
          updated_at: now,
          pending_signal: null,
          pending_signal_expires_at: null,
          pending_signal_request_id: null,
        })
        .where(
          and(inArray(sandboxProcessesTable.pid, chunk), ne(sandboxProcessesTable.status, 'exited'))
        )
        .run();
    }
    for (const chunk of chunks(lost, RECONCILE_UPDATE_CHUNK_SIZE)) {
      tx.update(sandboxProcessesTable)
        .set({
          status: 'lost',
          ended_at: now,
          updated_at: now,
          pending_signal: null,
          pending_signal_expires_at: null,
          pending_signal_request_id: null,
        })
        .where(
          and(
            inArray(sandboxProcessesTable.pid, chunk),
            inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES)
          )
        )
        .run();
    }
    for (const chunk of chunks(adopted, RECONCILE_INSERT_CHUNK_SIZE)) {
      tx.insert(sandboxProcessesTable)
        .values(
          chunk.map(pid => ({
            pid,
            argv_json: '[]',
            status: 'running',
            updated_at: now,
          }))
        )
        .onConflictDoNothing()
        .run();
    }
    if (pruneDue) {
      lastTerminalPruneAt.set(db, now);
      pruneTerminalSandboxProcesses(tx, now);
    }
  });
  return { adopted, lost, exited };
}

/**
 * Chunks keep every statement under DO SQLite's 100 bound-parameter limit. Drizzle expands
 * every table column in a multi-row insert, binding defaults per row, so inserts use five rows
 * even though the omitted columns are mostly nulls.
 */
const RECONCILE_UPDATE_CHUNK_SIZE = 50;
const RECONCILE_INSERT_CHUNK_SIZE = 5;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function terminalPruneDue(db: SandboxProcessDatabase, now: number): boolean {
  const last = lastTerminalPruneAt.get(db);
  return !(last !== undefined && now >= last && now - last < TERMINAL_PRUNE_INTERVAL_MS);
}

function pruneTerminalSandboxProcesses(
  db: Pick<SandboxProcessDatabase, 'delete'>,
  now: number
): void {
  db.delete(sandboxProcessesTable)
    .where(
      and(
        inArray(sandboxProcessesTable.status, ['exited', 'lost']),
        lt(sandboxProcessesTable.ended_at, now - TERMINAL_RETENTION_MS)
      )
    )
    .run();
}

/** Marks every live process lost when the sandbox stops: the wrapper is gone. */
export function abandonSandboxProcesses(
  db: SandboxProcessDatabase,
  now: number = Date.now()
): string[] {
  return db
    .update(sandboxProcessesTable)
    .set({
      status: 'lost',
      ended_at: now,
      updated_at: now,
      pending_signal: null,
      pending_signal_expires_at: null,
      pending_signal_request_id: null,
    })
    .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
    .returning({ pid: sandboxProcessesTable.pid })
    .all()
    .map(row => row.pid);
}

/** Releases an admission after the wrapper confirms no process started. */
export function deleteSandboxProcess(db: SandboxProcessDatabase, pid: string): void {
  db.delete(sandboxProcessesTable)
    .where(and(eq(sandboxProcessesTable.pid, pid), eq(sandboxProcessesTable.status, 'starting')))
    .run();
}

export function deleteSandboxProcesses(db: SandboxProcessDatabase): void {
  lastTerminalPruneAt.delete(db);
  db.delete(sandboxProcessesTable).where(isNotNull(sandboxProcessesTable.pid)).run();
}
