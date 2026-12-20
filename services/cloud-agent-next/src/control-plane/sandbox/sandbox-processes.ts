import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import type { SandboxProcessInventoryEntry } from '../../shared/control-plane-protocol.js';
import { sandboxProcesses as sandboxProcessesTable } from './sqlite-schema.js';

export type SandboxProcessDatabase = ReturnType<typeof drizzle>;

/** How long an admitted process may stay unreported before it is lost. */
const STARTING_GRACE_MS = 60_000;
const TERMINAL_RETENTION_MS = 24 * 60 * 60_000;
const TERMINAL_PRUNE_INTERVAL_MS = 5 * 60_000;
const LIVE_PROCESS_STATES = ['starting', 'running'];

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
export function isLiveSandboxProcess(record: Pick<SandboxProcessRecord, 'status'>): boolean {
  return record.status === 'starting' || record.status === 'running';
}

/** Whether any process is starting or running, from a covering-index probe. */
export function hasLiveSandboxProcesses(db: SandboxProcessDatabase): boolean {
  return (
    db
      .select({ one: sql<number>`1` })
      .from(sandboxProcessesTable)
      .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
      .limit(1)
      .get() !== undefined
  );
}

/** How many processes are starting or running, from a covering-index scan. */
export function countLiveSandboxProcesses(db: SandboxProcessDatabase): number {
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(sandboxProcessesTable)
    .where(inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES))
    .get();
  return row?.count ?? 0;
}

/** Live process ids, optionally filtered to one allocation, without reading full rows. */
export function liveSandboxProcessPids(
  db: SandboxProcessDatabase,
  allocationId?: string
): string[] {
  const live = inArray(sandboxProcessesTable.status, LIVE_PROCESS_STATES);
  const generation =
    allocationId === undefined
      ? undefined
      : or(
          isNull(sandboxProcessesTable.allocation_generation),
          eq(sandboxProcessesTable.allocation_generation, allocationId)
        );
  return db
    .select({ pid: sandboxProcessesTable.pid })
    .from(sandboxProcessesTable)
    .where(generation === undefined ? live : and(live, generation))
    .all()
    .map(row => row.pid);
}

/** Running pending-signal counts and earliest expiry in one aggregate query. */
export function runningPendingSandboxProcessSignalSummary(db: SandboxProcessDatabase): {
  count: number;
  minExpiresAt: number | null;
} {
  const row = db
    .select({
      count: sql<number>`count(*)`,
      minExpiresAt: sql<number | null>`min(${sandboxProcessesTable.pending_signal_expires_at})`,
    })
    .from(sandboxProcessesTable)
    .where(
      and(
        eq(sandboxProcessesTable.status, 'running'),
        isNotNull(sandboxProcessesTable.pending_signal)
      )
    )
    .get();
  return { count: row?.count ?? 0, minExpiresAt: row?.minExpiresAt ?? null };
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
  const record = db
    .insert(sandboxProcessesTable)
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
    .returning()
    .get();
  if (record === undefined) throw new Error(`Sandbox process ${input.pid} was not recorded`);
  return { kind: 'created', record: toRecord(record) };
}

export function markSandboxProcessRunning(
  db: SandboxProcessDatabase,
  pid: string,
  allocationId?: string
): SandboxProcessRecord | null {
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
  const updated = db
    .update(sandboxProcessesTable)
    .set({
      status: 'running',
      started_at: sql<number | null>`coalesce(${sandboxProcessesTable.started_at}, ${now})`,
      ended_at: null,
      updated_at: now,
    })
    .where(and(eq(sandboxProcessesTable.pid, pid), transitionable))
    .returning()
    .get();
  return updated === undefined ? readSandboxProcess(db, pid) : toRecord(updated);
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
  const known = new Map<
    string,
    {
      pid: string;
      status: SandboxProcessRecordState;
      allocationGeneration: string | null;
      updatedAt: number;
    }
  >();
  const reportedPids = [...reported.keys()];
  const selectKnown = (condition: SQL) => {
    for (const row of db
      .select({
        pid: sandboxProcessesTable.pid,
        status: sandboxProcessesTable.status,
        allocationGeneration: sandboxProcessesTable.allocation_generation,
        updatedAt: sandboxProcessesTable.updated_at,
      })
      .from(sandboxProcessesTable)
      .where(condition)
      .all()) {
      known.set(row.pid, {
        pid: row.pid,
        status: row.status as SandboxProcessRecordState,
        allocationGeneration: row.allocationGeneration,
        updatedAt: row.updatedAt,
      });
    }
  };
  if (reportedPids.length === 0) {
    selectKnown(live);
  } else {
    const firstChunk =
      reportedPids.length <= RECONCILE_SELECT_CHUNK_SIZE
        ? reportedPids
        : reportedPids.slice(0, RECONCILE_SELECT_CHUNK_SIZE);
    selectKnown(or(live, inArray(sandboxProcessesTable.pid, firstChunk)) ?? live);
    if (reportedPids.length > RECONCILE_SELECT_CHUNK_SIZE) {
      const remainingPids: string[] = [];
      for (let index = RECONCILE_SELECT_CHUNK_SIZE; index < reportedPids.length; index += 1) {
        const pid = reportedPids[index];
        if (!known.has(pid)) remainingPids.push(pid);
      }
      for (const chunk of chunkStrings(remainingPids, RECONCILE_SELECT_CHUNK_SIZE)) {
        selectKnown(inArray(sandboxProcessesTable.pid, chunk));
      }
    }
  }
  const adopted: string[] = [];
  const lost: string[] = [];
  const exited: string[] = [];
  const runningFromStarting: string[] = [];
  const runningFromLost: string[] = [];
  for (const [pid, record] of known) {
    if (record.status === 'exited') continue;
    const stale =
      allocationId !== undefined &&
      record.allocationGeneration !== null &&
      record.allocationGeneration !== allocationId;
    const status = stale ? undefined : reported.get(pid);
    if (status === 'running') {
      if (record.status === 'starting') runningFromStarting.push(pid);
      else if (
        record.status === 'lost' &&
        allocationId !== undefined &&
        record.allocationGeneration === allocationId
      )
        runningFromLost.push(pid);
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
  const prune = shouldPruneTerminalSandboxProcesses(db, now);
  const runningPids = [...runningFromStarting, ...runningFromLost];
  if (
    runningPids.length > 0 ||
    exited.length > 0 ||
    lost.length > 0 ||
    adopted.length > 0 ||
    prune
  ) {
    db.transaction(tx => {
      if (runningPids.length > 0) {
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
        for (const chunk of chunkStrings(runningPids, RECONCILE_PID_CHUNK_SIZE)) {
          tx.update(sandboxProcessesTable)
            .set({
              status: 'running',
              started_at: sql<number | null>`coalesce(${sandboxProcessesTable.started_at}, ${now})`,
              ended_at: null,
              updated_at: now,
            })
            .where(and(inArray(sandboxProcessesTable.pid, chunk), transitionable))
            .run();
        }
      }
      if (exited.length > 0) {
        for (const chunk of chunkStrings(exited, RECONCILE_PID_CHUNK_SIZE)) {
          tx.update(sandboxProcessesTable)
            .set({
              status: 'exited',
              ended_at: now,
              updated_at: now,
              pending_signal: null,
              pending_signal_expires_at: null,
              pending_signal_request_id: null,
            })
            .where(inArray(sandboxProcessesTable.pid, chunk))
            .run();
        }
      }
      if (lost.length > 0) {
        for (const chunk of chunkStrings(lost, RECONCILE_PID_CHUNK_SIZE)) {
          tx.update(sandboxProcessesTable)
            .set({
              status: 'lost',
              ended_at: now,
              updated_at: now,
              pending_signal: null,
              pending_signal_expires_at: null,
              pending_signal_request_id: null,
            })
            .where(inArray(sandboxProcessesTable.pid, chunk))
            .run();
        }
      }
      if (adopted.length > 0) {
        for (const chunk of chunkStrings(adopted, RECONCILE_ADOPTED_CHUNK_SIZE)) {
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
      }
      if (prune) pruneTerminalSandboxProcesses(tx, now);
    });
  }
  return { adopted, lost, exited };
}

/**
 * Durable Object SQLite limits each statement to 32 bound parameters, so
 * reconciliation statements are chunked to stay within that bound.
 */
const RECONCILE_SELECT_CHUNK_SIZE = 16;
const RECONCILE_PID_CHUNK_SIZE = 16;
// Each adopted row binds 6 columns (including non-null defaults); five rows use 30 of the 32-parameter budget.
const RECONCILE_ADOPTED_CHUNK_SIZE = 5;

function chunkStrings(values: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function shouldPruneTerminalSandboxProcesses(db: SandboxProcessDatabase, now: number): boolean {
  const last = lastTerminalPruneAt.get(db);
  if (last !== undefined && now >= last && now - last < TERMINAL_PRUNE_INTERVAL_MS) return false;
  lastTerminalPruneAt.set(db, now);
  return true;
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
