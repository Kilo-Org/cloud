import { and, count, eq, gt, inArray, isNotNull, lt, or } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import type { SandboxProcessInventoryEntry } from '../../shared/control-plane-protocol.js';
import { sandboxProcesses as sandboxProcessesTable } from './sqlite-schema.js';

export type SandboxProcessDatabase = ReturnType<typeof drizzle>;

/** How long an admitted process may stay unreported before it is lost. */
const STARTING_GRACE_MS = 60_000;
const TERMINAL_RETENTION_MS = 24 * 60 * 60_000;
const TERMINAL_PRUNE_INTERVAL_MS = 5 * 60_000;
const LIVE_PROCESS_STATES = ['starting', 'running'];

/** Last terminal-prune timestamp per database instance, so heartbeats do not rescan every time. */
const terminalPrunedAt = new WeakMap<SandboxProcessDatabase, number>();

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

/** The process a client idempotency key already names, or null. */
function findSandboxProcessByIdempotencyKey(
  db: SandboxProcessDatabase,
  idempotencyKey: string
): SandboxProcessRecord | null {
  const row = db
    .select()
    .from(sandboxProcessesTable)
    .where(eq(sandboxProcessesTable.idempotency_key, idempotencyKey))
    .get();
  return row === undefined ? null : toRecord(row);
}

export function listSandboxProcesses(db: SandboxProcessDatabase): SandboxProcessRecord[] {
  return db
    .select()
    .from(sandboxProcessesTable)
    .all()
    .map(toRecord)
    .sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));
}

/** Processes a snapshot capture must fence against: they can still write. */
export function isLiveSandboxProcess(record: SandboxProcessRecord): boolean {
  return record.status === 'starting' || record.status === 'running';
}

export function liveSandboxProcesses(db: SandboxProcessDatabase): SandboxProcessRecord[] {
  return db
    .select()
    .from(sandboxProcessesTable)
    .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
    .all()
    .map(toRecord);
}

/** Narrow live-process handles for callers that need only pid and allocation. */
export function liveSandboxProcessHandles(
  db: SandboxProcessDatabase
): Array<{ pid: string; allocationGeneration: string | null }> {
  return db
    .select({
      pid: sandboxProcessesTable.pid,
      allocationGeneration: sandboxProcessesTable.allocation_generation,
    })
    .from(sandboxProcessesTable)
    .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
    .all();
}

/** True when any starting or running process exists, without materializing records. */
export function hasLiveSandboxProcesses(db: SandboxProcessDatabase): boolean {
  return (
    db
      .select({ pid: sandboxProcessesTable.pid })
      .from(sandboxProcessesTable)
      .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
      .limit(1)
      .get() !== undefined
  );
}

/** Counts live processes without reading wide columns. */
export function countLiveSandboxProcesses(db: SandboxProcessDatabase): number {
  return (
    db
      .select({ count: count() })
      .from(sandboxProcessesTable)
      .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
      .get()?.count ?? 0
  );
}

/** Processes with a signal awaiting acknowledgement. */
export function pendingSandboxProcessSignals(db: SandboxProcessDatabase): SandboxProcessRecord[] {
  return db
    .select()
    .from(sandboxProcessesTable)
    .where(isNotNull(sandboxProcessesTable.pending_signal))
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

/** Pending signals without reading argv or other wide columns. */
export function readPendingSandboxProcessSignals(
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
    .where(isNotNull(sandboxProcessesTable.pending_signal))
    .all()
    .map(row => ({
      ...row,
      status: row.status as SandboxProcessRecordState,
    }));
}

/** Earliest running-signal expiry; a null expiry defaults to a short retry window. */
export function nextRunningSandboxProcessSignalAt(db: SandboxProcessDatabase): number | null {
  const rows = db
    .select({ expiresAt: sandboxProcessesTable.pending_signal_expires_at })
    .from(sandboxProcessesTable)
    .where(
      and(
        eq(sandboxProcessesTable.status, 'running'),
        isNotNull(sandboxProcessesTable.pending_signal)
      )
    )
    .all();
  if (rows.length === 0) return null;
  const expiries = rows
    .map(row => row.expiresAt)
    .filter((value): value is number => value !== null);
  return expiries.length === 0 ? Date.now() + 10_000 : Math.min(...expiries);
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
  | { kind: 'replayed'; record: SandboxProcessRecord }
  | { kind: 'conflict'; existing: SandboxProcessRecord }
  | null {
  pruneTerminalSandboxProcesses(db, input.startedAt);
  const existing = readSandboxProcess(db, input.pid);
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
  return { kind: 'created', record: readSandboxProcess(db, input.pid) as SandboxProcessRecord };
}

export function markSandboxProcessRunning(
  db: SandboxProcessDatabase,
  pid: string,
  allocationId?: string
): SandboxProcessRecord | null {
  const record = readSandboxProcess(db, pid);
  if (record === null) return null;
  if (
    record.status !== 'starting' &&
    !(record.status === 'lost' && record.allocationGeneration === allocationId)
  )
    return record;
  const now = Date.now();
  db.update(sandboxProcessesTable)
    .set({
      status: 'running',
      started_at: record.startedAt ?? now,
      ended_at: null,
      updated_at: now,
    })
    .where(eq(sandboxProcessesTable.pid, pid))
    .run();
  return readSandboxProcess(db, pid);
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
  const record = readSandboxProcess(db, input.pid);
  if (record === null) return null;
  // A terminal frame is authoritative for the exact allocation the DO has
  // already fenced by generation. It corrects a row the live inventory reported
  // lost, so a recoverable exit is not thrown away.
  if (record.status === 'exited') return record;
  db.update(sandboxProcessesTable)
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
    .where(eq(sandboxProcessesTable.pid, input.pid))
    .run();
  return readSandboxProcess(db, input.pid);
}

/**
 * A signal the DO wants delivered. It is persisted first so a stop that races
 * eviction is not lost; the wrapper confirms delivery with a correlated result.
 */
export function recordSandboxProcessSignal(
  db: SandboxProcessDatabase,
  input: { pid: string; signal: string; expiresAt: number; requestId: string; allocationId: string }
): SandboxProcessRecord | null {
  db.update(sandboxProcessesTable)
    .set({
      allocation_generation: input.allocationId,
      pending_signal: input.signal,
      pending_signal_expires_at: input.expiresAt,
      pending_signal_request_id: input.requestId,
      updated_at: Date.now(),
    })
    .where(eq(sandboxProcessesTable.pid, input.pid))
    .run();
  return readSandboxProcess(db, input.pid);
}

export function clearSandboxProcessSignal(
  db: SandboxProcessDatabase,
  pid: string
): SandboxProcessRecord | null {
  db.update(sandboxProcessesTable)
    .set({
      pending_signal: null,
      pending_signal_expires_at: null,
      pending_signal_request_id: null,
      updated_at: Date.now(),
    })
    .where(eq(sandboxProcessesTable.pid, pid))
    .run();
  return readSandboxProcess(db, pid);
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
        startedAt: sandboxProcessesTable.started_at,
        updatedAt: sandboxProcessesTable.updated_at,
      })
      .from(sandboxProcessesTable)
      .where(
        reported.size === 0
          ? live
          : or(live, inArray(sandboxProcessesTable.pid, [...reported.keys()]))
      )
      .all()
      .map(row => [row.pid, row] as const)
  );
  const adopted: string[] = [];
  const lost: string[] = [];
  const exited: string[] = [];
  for (const [pid, record] of known) {
    const currentStatus = record.status as SandboxProcessRecordState;
    if (currentStatus === 'exited') continue;
    const stale =
      allocationId !== undefined &&
      record.allocationGeneration !== null &&
      record.allocationGeneration !== allocationId;
    const status = stale ? undefined : reported.get(pid);
    if (status === 'running') {
      if (
        currentStatus === 'starting' ||
        (currentStatus === 'lost' && record.allocationGeneration === allocationId)
      ) {
        db.update(sandboxProcessesTable)
          .set({
            status: 'running',
            started_at: record.startedAt ?? now,
            ended_at: null,
            updated_at: now,
          })
          .where(eq(sandboxProcessesTable.pid, pid))
          .run();
      }
      continue;
    }
    if (status === 'exited') {
      exited.push(pid);
      db.update(sandboxProcessesTable)
        .set({ status: 'exited', ended_at: now, updated_at: now })
        .where(eq(sandboxProcessesTable.pid, pid))
        .run();
      continue;
    }
    if (currentStatus !== 'starting' && currentStatus !== 'running') continue;
    // An empty inventory just after admission does not prove the start was lost.
    if (!stale && currentStatus === 'starting' && now - record.updatedAt < STARTING_GRACE_MS)
      continue;
    lost.push(pid);
    db.update(sandboxProcessesTable)
      .set({ status: 'lost', ended_at: now, updated_at: now })
      .where(eq(sandboxProcessesTable.pid, pid))
      .run();
  }
  for (const [pid, status] of reported) {
    if (known.has(pid) || status !== 'running') continue;
    adopted.push(pid);
    db.insert(sandboxProcessesTable)
      .values({
        pid,
        idempotency_key: null,
        request_sha256: null,
        argv_json: '[]',
        cwd: null,
        status: 'running',
        allocation_generation: null,
        started_at: null,
        ended_at: null,
        exit_code: null,
        signal: null,
        last_seq: 0,
        pending_signal: null,
        pending_signal_expires_at: null,
        pending_signal_request_id: null,
        updated_at: now,
      })
      .onConflictDoNothing()
      .run();
  }
  pruneTerminalSandboxProcessesIfDue(db, now);
  return { adopted, lost, exited };
}

function pruneTerminalSandboxProcesses(db: SandboxProcessDatabase, now: number): void {
  terminalPrunedAt.set(db, now);
  db.delete(sandboxProcessesTable)
    .where(
      and(
        inArray(sandboxProcessesTable.status, ['exited', 'lost']),
        lt(sandboxProcessesTable.ended_at, now - TERMINAL_RETENTION_MS)
      )
    )
    .run();
}

function pruneTerminalSandboxProcessesIfDue(db: SandboxProcessDatabase, now: number): void {
  const last = terminalPrunedAt.get(db);
  if (last !== undefined && now >= last && now - last < TERMINAL_PRUNE_INTERVAL_MS) return;
  pruneTerminalSandboxProcesses(db, now);
}

/** Marks every live process lost when the sandbox stops: the wrapper is gone. */
export function abandonSandboxProcesses(
  db: SandboxProcessDatabase,
  now: number = Date.now()
): string[] {
  const live = db
    .select({ pid: sandboxProcessesTable.pid })
    .from(sandboxProcessesTable)
    .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
    .all();
  if (live.length === 0) return [];
  const pids = live.map(record => record.pid);
  db.update(sandboxProcessesTable)
    .set({ status: 'lost', ended_at: now, updated_at: now })
    .where(
      and(
        inArray(sandboxProcessesTable.pid, pids),
        inArray(sandboxProcessesTable.status, ['starting', 'running'])
      )
    )
    .run();
  return pids;
}

/** Releases an admission after the wrapper confirms no process started. */
export function deleteSandboxProcess(db: SandboxProcessDatabase, pid: string): void {
  db.delete(sandboxProcessesTable)
    .where(and(eq(sandboxProcessesTable.pid, pid), eq(sandboxProcessesTable.status, 'starting')))
    .run();
}

export function deleteSandboxProcesses(db: SandboxProcessDatabase): void {
  terminalPrunedAt.delete(db);
  db.delete(sandboxProcessesTable).where(isNotNull(sandboxProcessesTable.pid)).run();
}
