import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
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
/** Each terminal probe is bounded independently, then merged with every live row. */
const SANDBOX_PROCESS_TERMINAL_LIST_LIMIT = SANDBOX_PROCESS_LIST_LIMIT;
/** Output sequence coalescing interval, retry cap, and per-database pending bound. */
const OUTPUT_SEQ_FLUSH_INTERVAL_MS = 50;
const OUTPUT_SEQ_FLUSH_RETRY_MAX_MS = 1_000;
const OUTPUT_SEQ_PENDING_MAX = SANDBOX_PROCESS_INVENTORY_MAX;

/**
 * Coalesced output sequence marks live in memory: every mark is written within
 * OUTPUT_SEQ_FLUSH_INTERVAL_MS, before reads/lists/exits/reconciliation/deletion
 * and on socket close. A caller that can be evicted inside the interval holds
 * the pending flush with waitUntil so eviction or hibernation cannot drop it.
 */
type PendingOutputSequences = {
  maxSeqByPid: Map<string, number>;
  timer: ReturnType<typeof setTimeout> | null;
  flushWaiter: { promise: Promise<void>; resolve: () => void } | null;
  retryDelayMs: number;
  nextRetryAt: number;
};

const pendingOutputSequences = new WeakMap<object, PendingOutputSequences>();

/**
 * Coalescing state belongs to the underlying Durable Object storage, not the
 * drizzle wrapper: helpers and RPC paths may construct separate database
 * wrappers over the same storage and must observe the same pending marks.
 */
function outputSequenceKey(db: SandboxProcessDatabase): object {
  const client = (db as unknown as { $client?: object }).$client;
  return client ?? db;
}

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

/** The public process-list projection: only fields the `/v1` process route presents. */
export type SandboxProcessSummaryRecord = Pick<
  SandboxProcessRecord,
  'pid' | 'status' | 'exitCode' | 'signal' | 'startedAt' | 'endedAt'
>;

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
  flushSandboxProcessOutputs(db);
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
  flushSandboxProcessOutputs(db);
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

const sandboxProcessListColumns = {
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
};

const sandboxProcessSummaryColumns = {
  pid: sandboxProcessesTable.pid,
  status: sandboxProcessesTable.status,
  exitCode: sandboxProcessesTable.exit_code,
  signal: sandboxProcessesTable.signal,
  startedAt: sandboxProcessesTable.started_at,
  endedAt: sandboxProcessesTable.ended_at,
};

type SandboxProcessListRow = {
  pid: string;
  idempotencyKey: string | null;
  requestSha256: string | null;
  cwd: string | null;
  status: string;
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

type SandboxProcessSummaryRow = {
  pid: string;
  status: string;
  exitCode: number | null;
  signal: string | null;
  startedAt: number | null;
  endedAt: number | null;
};

function boundedProcessRows<T>(
  db: SandboxProcessDatabase,
  columns: Record<string, SQLiteColumn>,
  status: SandboxProcessRecordState,
  limit: number
): T[] {
  return db
    .select(columns)
    .from(sandboxProcessesTable)
    .where(eq(sandboxProcessesTable.status, status))
    .orderBy(desc(sandboxProcessesTable.ended_at))
    .limit(limit)
    .all() as unknown as T[];
}

function collectProcessListRows<T extends { startedAt: number | null; endedAt: number | null }>(
  db: SandboxProcessDatabase,
  columns: Record<string, SQLiteColumn>
): T[] {
  flushSandboxProcessOutputs(db);
  const live = [
    ...boundedProcessRows<T>(db, columns, 'starting', SANDBOX_PROCESS_LIST_LIMIT),
    ...boundedProcessRows<T>(db, columns, 'running', SANDBOX_PROCESS_LIST_LIMIT),
  ];
  const terminal = [
    ...boundedProcessRows<T>(db, columns, 'exited', SANDBOX_PROCESS_TERMINAL_LIST_LIMIT),
    ...boundedProcessRows<T>(db, columns, 'lost', SANDBOX_PROCESS_TERMINAL_LIST_LIMIT),
  ].sort((left, right) => {
    const ended = (right.endedAt ?? -1) - (left.endedAt ?? -1);
    if (ended !== 0) return ended;
    return (right.startedAt ?? 0) - (left.startedAt ?? 0);
  });
  const terminalBudget = Math.max(0, SANDBOX_PROCESS_LIST_LIMIT - live.length);
  const selected = [
    ...live.slice(0, SANDBOX_PROCESS_LIST_LIMIT),
    ...terminal.slice(0, terminalBudget),
  ];
  return selected.sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));
}

export function listSandboxProcesses(db: SandboxProcessDatabase): SandboxProcessListRecord[] {
  return collectProcessListRows<SandboxProcessListRow>(db, sandboxProcessListColumns).map(row => ({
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
  }));
}

/** Bounded public process-list projection without unrelated row fields. */
export function listSandboxProcessSummaries(
  db: SandboxProcessDatabase
): SandboxProcessSummaryRecord[] {
  return collectProcessListRows<SandboxProcessSummaryRow>(db, sandboxProcessSummaryColumns).map(
    row => ({
      pid: row.pid,
      status: row.status as SandboxProcessRecordState,
      exitCode: row.exitCode,
      signal: row.signal,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
    })
  );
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
  flushSandboxProcessOutputs(db);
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
  flushSandboxProcessOutputs(db);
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
  invalidatePendingOutput(db, input.pid);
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
  flushSandboxProcessOutputs(db);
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

function pendingOutputState(db: SandboxProcessDatabase): PendingOutputSequences {
  const key = outputSequenceKey(db);
  let state = pendingOutputSequences.get(key);
  if (state === undefined) {
    state = {
      maxSeqByPid: new Map(),
      timer: null,
      flushWaiter: null,
      retryDelayMs: OUTPUT_SEQ_FLUSH_INTERVAL_MS,
      nextRetryAt: 0,
    };
    pendingOutputSequences.set(key, state);
  }
  return state;
}

function settleOutputFlushWaiters(state: PendingOutputSequences): void {
  const waiter = state.flushWaiter;
  state.flushWaiter = null;
  waiter?.resolve();
}

function resetOutputRetry(state: PendingOutputSequences): void {
  state.retryDelayMs = OUTPUT_SEQ_FLUSH_INTERVAL_MS;
  state.nextRetryAt = 0;
}

function scheduleOutputFlush(
  db: SandboxProcessDatabase,
  state: PendingOutputSequences,
  delayMs: number = OUTPUT_SEQ_FLUSH_INTERVAL_MS
): void {
  if (state.timer !== null) return;
  const timer = setTimeout(() => {
    const active = pendingOutputSequences.get(outputSequenceKey(db));
    if (active === undefined || active.timer !== timer) return;
    active.timer = null;
    flushSandboxProcessOutputs(db);
  }, delayMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  state.timer = timer;
}

/**
 * Resolves after the next flush attempt covers every pending mark. The Sandbox
 * DO holds this with waitUntil so hibernation cannot evict a pending mark
 * before its bounded coalescing interval writes it.
 */
export function waitForSandboxProcessOutputFlush(db: SandboxProcessDatabase): Promise<void> {
  const state = pendingOutputSequences.get(outputSequenceKey(db));
  if (state === undefined || state.maxSeqByPid.size === 0) return Promise.resolve();
  if (state.timer === null) scheduleOutputFlush(db, state, state.retryDelayMs);
  if (state.flushWaiter !== null) return state.flushWaiter.promise;
  let resolve!: () => void;
  const promise = new Promise<void>(settle => {
    resolve = settle;
  });
  state.flushWaiter = { promise, resolve };
  return promise;
}

function invalidatePendingOutput(db: SandboxProcessDatabase, pid: string): void {
  const state = pendingOutputSequences.get(outputSequenceKey(db));
  if (state === undefined) return;
  state.maxSeqByPid.delete(pid);
  if (state.maxSeqByPid.size === 0) {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    resetOutputRetry(state);
    settleOutputFlushWaiters(state);
  }
}

function invalidateAllPendingOutput(db: SandboxProcessDatabase): void {
  const state = pendingOutputSequences.get(outputSequenceKey(db));
  if (state === undefined) return;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.maxSeqByPid.clear();
  resetOutputRetry(state);
  settleOutputFlushWaiters(state);
}

/**
 * Writes every coalesced output sequence high-water mark for a database. Failed
 * rows stay pending for the next interval or barrier; a later lower sequence
 * can never lower an already recorded mark. Failed flushes back off up to
 * OUTPUT_SEQ_FLUSH_RETRY_MAX_MS so a persistent write failure cannot spin.
 */
export function flushSandboxProcessOutputs(db: SandboxProcessDatabase): boolean {
  const state = pendingOutputSequences.get(outputSequenceKey(db));
  if (state === undefined) return true;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.maxSeqByPid.size === 0) {
    resetOutputRetry(state);
    settleOutputFlushWaiters(state);
    return true;
  }
  let failed = false;
  for (const [pid, maxSeq] of [...state.maxSeqByPid]) {
    try {
      const nextSeq = maxSeq + 1;
      db.update(sandboxProcessesTable)
        .set({ last_seq: nextSeq, updated_at: Date.now() })
        .where(and(eq(sandboxProcessesTable.pid, pid), lt(sandboxProcessesTable.last_seq, nextSeq)))
        .run();
      if (state.maxSeqByPid.get(pid) === maxSeq) state.maxSeqByPid.delete(pid);
    } catch {
      failed = true;
    }
  }
  if (state.maxSeqByPid.size > 0) {
    if (failed) {
      state.retryDelayMs = Math.min(state.retryDelayMs * 2, OUTPUT_SEQ_FLUSH_RETRY_MAX_MS);
      state.nextRetryAt = Date.now() + state.retryDelayMs;
    }
    scheduleOutputFlush(db, state, failed ? state.retryDelayMs : OUTPUT_SEQ_FLUSH_INTERVAL_MS);
  } else {
    resetOutputRetry(state);
  }
  settleOutputFlushWaiters(state);
  return !failed;
}

export function recordSandboxProcessOutput(
  db: SandboxProcessDatabase,
  input: { pid: string; seq: number }
): void {
  const state = pendingOutputState(db);
  if (!state.maxSeqByPid.has(input.pid) && state.maxSeqByPid.size >= OUTPUT_SEQ_PENDING_MAX) {
    // Flush instead of dropping pending work when the bounded map is full. While
    // a failed flush is backing off, keep the map at its cap and drop the new
    // mark instead of growing state or retrying on every frame.
    if (state.nextRetryAt <= Date.now()) flushSandboxProcessOutputs(db);
  }
  if (!state.maxSeqByPid.has(input.pid) && state.maxSeqByPid.size >= OUTPUT_SEQ_PENDING_MAX) {
    return;
  }
  const pending = state.maxSeqByPid.get(input.pid);
  if (pending !== undefined && input.seq <= pending) return;
  state.maxSeqByPid.set(input.pid, input.seq);
  scheduleOutputFlush(
    db,
    state,
    state.nextRetryAt > Date.now() ? state.retryDelayMs : OUTPUT_SEQ_FLUSH_INTERVAL_MS
  );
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
  flushSandboxProcessOutputs(db);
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
  flushSandboxProcessOutputs(db);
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
  flushSandboxProcessOutputs(db);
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
  flushSandboxProcessOutputs(db);
  db.delete(sandboxProcessesTable)
    .where(and(eq(sandboxProcessesTable.pid, pid), eq(sandboxProcessesTable.status, 'starting')))
    .run();
  invalidatePendingOutput(db, pid);
}

export function deleteSandboxProcesses(db: SandboxProcessDatabase): void {
  flushSandboxProcessOutputs(db);
  lastTerminalPruneAt.delete(db);
  db.delete(sandboxProcessesTable).where(isNotNull(sandboxProcessesTable.pid)).run();
  invalidateAllPendingOutput(db);
}
