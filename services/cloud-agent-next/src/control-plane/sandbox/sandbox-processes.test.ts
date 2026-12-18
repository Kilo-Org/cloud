import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  abandonSandboxProcesses,
  classifySandboxProcessStart,
  countLiveSandboxProcesses,
  deleteSandboxProcesses,
  hasLiveSandboxProcesses,
  nextRunningSandboxProcessSignalAt,
  readPendingSandboxProcessSignals,
  reconcileSandboxProcesses,
  recordSandboxProcessOutput,
  type SandboxProcessDatabase,
} from './sandbox-processes.js';

const CREATE_PROCESS_TABLE = `
CREATE TABLE sandbox_processes (
  pid text PRIMARY KEY NOT NULL,
  idempotency_key text,
  request_sha256 text,
  argv_json text NOT NULL,
  cwd text,
  status text NOT NULL,
  allocation_generation text,
  started_at integer,
  ended_at integer,
  exit_code integer,
  signal text,
  timed_out integer DEFAULT false NOT NULL,
  error text,
  last_seq integer DEFAULT 0 NOT NULL,
  pending_signal text,
  pending_signal_expires_at integer,
  pending_signal_request_id text,
  updated_at integer NOT NULL
)`;

type ProcessSeed = {
  pid: string;
  argv_json?: string;
  status?: string;
  allocation_generation?: string | null;
  started_at?: number | null;
  ended_at?: number | null;
  last_seq?: number;
  pending_signal?: string | null;
  pending_signal_expires_at?: number | null;
  pending_signal_request_id?: string | null;
  updated_at: number;
};

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  sqlite.exec(CREATE_PROCESS_TABLE);
  const statements: Array<{ sql: string; params: SQLInputValue[] }> = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage) as unknown as SandboxProcessDatabase;
  const seed = (row: ProcessSeed) => {
    sqlite
      .prepare(
        `INSERT INTO sandbox_processes (
          pid, argv_json, status, allocation_generation, started_at, ended_at, last_seq,
          pending_signal, pending_signal_expires_at, pending_signal_request_id, updated_at,
          timed_out
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(
        row.pid,
        row.argv_json ?? '["echo","hello"]',
        row.status ?? 'running',
        row.allocation_generation === undefined ? 'alloc-1' : row.allocation_generation,
        row.started_at === undefined ? 1_000 : row.started_at,
        row.ended_at ?? null,
        row.last_seq ?? 0,
        row.pending_signal ?? null,
        row.pending_signal_expires_at ?? null,
        row.pending_signal_request_id ?? null,
        row.updated_at
      );
  };
  const row = (pid: string) =>
    sqlite.prepare('SELECT * FROM sandbox_processes WHERE pid = ?').get(pid) as
      | Record<string, unknown>
      | undefined;
  const statementsFor = (verb: 'select' | 'delete') =>
    statements.filter(statement => {
      const sql = statement.sql.trim().toLowerCase();
      return sql.startsWith(verb) && sql.includes('sandbox_processes');
    });
  const clearStatements = () => {
    statements.length = 0;
  };
  return { db, sqlite, seed, row, statements, statementsFor, clearStatements };
}

describe('sandbox process heartbeat queries', () => {
  it('projects reconciliation columns and never parses argv on heartbeat reconcile', () => {
    const { db, seed, statementsFor, clearStatements } = fixture();
    seed({ pid: 'p-running', status: 'running', updated_at: 5_000 });
    seed({ pid: 'p-starting', status: 'starting', updated_at: 5_000 });
    seed({
      pid: 'p-exited',
      status: 'exited',
      started_at: 1_000,
      ended_at: 2_000,
      updated_at: 2_000,
    });
    const parse = vi.spyOn(JSON, 'parse');
    onTestFinished(() => parse.mockRestore());
    clearStatements();

    reconcileSandboxProcesses(
      db,
      [
        { processId: 'p-running', status: 'running' },
        { processId: 'p-starting', status: 'running' },
      ],
      10_000,
      'alloc-1'
    );

    expect(parse).not.toHaveBeenCalled();
    const selects = statementsFor('select');
    expect(selects).toHaveLength(1);
    const sql = selects[0]?.sql.toLowerCase() ?? '';
    expect(sql).toContain('pid');
    expect(sql).toContain('status');
    expect(sql).toContain('allocation_generation');
    expect(sql).toContain('started_at');
    expect(sql).toContain('updated_at');
    expect(sql).not.toContain('argv_json');
    expect(sql).not.toMatch(/select\s+\*/);
  });

  it('throttles terminal pruning across heartbeats and refreshes on start/delete', () => {
    const { db, seed, row, statementsFor, clearStatements } = fixture();
    const DAY = 24 * 60 * 60_000;
    const FIVE_MINUTES = 5 * 60_000;
    seed({
      pid: 'p-old',
      status: 'exited',
      ended_at: 1_000,
      updated_at: 1_000,
    });
    const expiredNow = 1_000 + DAY + 1;
    clearStatements();

    reconcileSandboxProcesses(db, [], expiredNow, 'alloc-1');
    expect(statementsFor('delete')).toHaveLength(1);
    expect(row('p-old')).toBeUndefined();

    seed({ pid: 'p-older', status: 'lost', ended_at: expiredNow - 10, updated_at: expiredNow });
    clearStatements();
    reconcileSandboxProcesses(db, [], expiredNow + 1_000, 'alloc-1');
    expect(statementsFor('delete')).toHaveLength(0);

    clearStatements();
    reconcileSandboxProcesses(db, [], expiredNow + FIVE_MINUTES, 'alloc-1');
    expect(statementsFor('delete')).toHaveLength(1);

    clearStatements();
    reconcileSandboxProcesses(db, [], expiredNow + FIVE_MINUTES - 1, 'alloc-1');
    expect(statementsFor('delete')).toHaveLength(1);

    deleteSandboxProcesses(db);
    clearStatements();
    reconcileSandboxProcesses(db, [], expiredNow + FIVE_MINUTES + 1_000, 'alloc-1');
    expect(statementsFor('delete')).toHaveLength(1);
  });

  it('refreshes the throttle timestamp when a start classification prunes immediately', () => {
    const { db, statementsFor, clearStatements } = fixture();
    reconcileSandboxProcesses(db, [], 10_000, 'alloc-1');
    const startedAt = 20_000;

    clearStatements();
    classifySandboxProcessStart(db, {
      pid: 'p-new',
      idempotencyKey: null,
      requestSha256: null,
      startedAt,
    });
    expect(statementsFor('delete')).toHaveLength(1);

    clearStatements();
    reconcileSandboxProcesses(db, [], startedAt + 1_000, 'alloc-1');
    expect(statementsFor('delete')).toHaveLength(0);

    clearStatements();
    reconcileSandboxProcesses(db, [], startedAt + 5 * 60_000, 'alloc-1');
    expect(statementsFor('delete')).toHaveLength(1);
  });

  it('reads liveness, counts, and pending signals without wide columns or argv parsing', () => {
    const { db, seed, statementsFor, clearStatements } = fixture();
    seed({
      pid: 'p-running',
      status: 'running',
      pending_signal: 'TERM',
      pending_signal_expires_at: 50_000,
      pending_signal_request_id: 'req-1',
      updated_at: 1_000,
    });
    seed({ pid: 'p-exited', status: 'exited', ended_at: 2_000, updated_at: 2_000 });
    const parse = vi.spyOn(JSON, 'parse');
    onTestFinished(() => parse.mockRestore());
    clearStatements();

    expect(hasLiveSandboxProcesses(db)).toBe(true);
    expect(countLiveSandboxProcesses(db)).toBe(1);
    expect(readPendingSandboxProcessSignals(db)).toEqual([
      {
        pid: 'p-running',
        status: 'running',
        allocationGeneration: 'alloc-1',
        pendingSignal: 'TERM',
        pendingSignalExpiresAt: 50_000,
        pendingSignalRequestId: 'req-1',
      },
    ]);
    expect(nextRunningSandboxProcessSignalAt(db)).toBe(50_000);

    expect(parse).not.toHaveBeenCalled();
    const selects = statementsFor('select').map(statement => statement.sql.toLowerCase());
    for (const sql of selects) {
      expect(sql).not.toContain('argv_json');
      expect(sql).not.toMatch(/select\s+\*/);
    }
    expect(selects.some(sql => sql.includes('limit'))).toBe(true);
  });

  it('returns signal schedule bounds and ignores non-running or absent signals', () => {
    const { db, seed } = fixture();
    expect(nextRunningSandboxProcessSignalAt(db)).toBeNull();

    seed({
      pid: 'p-starting',
      status: 'starting',
      pending_signal: 'KILL',
      pending_signal_expires_at: 5_000,
      updated_at: 1_000,
    });
    expect(nextRunningSandboxProcessSignalAt(db)).toBeNull();

    seed({
      pid: 'p-null-expiry',
      status: 'running',
      pending_signal: 'TERM',
      pending_signal_expires_at: null,
      updated_at: 1_000,
    });
    const before = Date.now();
    const fallback = nextRunningSandboxProcessSignalAt(db);
    const after = Date.now();
    expect(fallback).toBeGreaterThanOrEqual(before + 10_000);
    expect(fallback).toBeLessThanOrEqual(after + 10_000);

    seed({
      pid: 'p-expiry',
      status: 'running',
      pending_signal: 'INT',
      pending_signal_expires_at: 8_000,
      updated_at: 1_000,
    });
    expect(nextRunningSandboxProcessSignalAt(db)).toBe(8_000);
  });
});

describe('sandbox process lifecycle queries', () => {
  it('reconciles inventory transitions from projected lifecycle rows', () => {
    const { db, seed, row } = fixture();
    const now = 100_000;
    seed({ pid: 'p-exited-reappears', status: 'exited', ended_at: 2_000, updated_at: 2_000 });
    seed({
      pid: 'p-starting-running',
      status: 'starting',
      started_at: null,
      updated_at: 90_000,
    });
    seed({
      pid: 'p-lost-same-alloc',
      status: 'lost',
      allocation_generation: 'alloc-1',
      started_at: 5_000,
      ended_at: 6_000,
      updated_at: 6_000,
    });
    seed({
      pid: 'p-lost-stale-alloc',
      status: 'lost',
      allocation_generation: 'alloc-0',
      started_at: 5_000,
      ended_at: 6_000,
      updated_at: 6_000,
    });
    seed({ pid: 'p-reported-exited', status: 'running', updated_at: 90_000 });
    seed({ pid: 'p-missing-running', status: 'running', updated_at: 90_000 });
    seed({ pid: 'p-missing-stale', status: 'running', updated_at: 90_000 });
    seed({
      pid: 'p-starting-grace',
      status: 'starting',
      allocation_generation: 'alloc-1',
      updated_at: 90_000,
    });
    seed({
      pid: 'p-starting-old',
      status: 'starting',
      allocation_generation: 'alloc-1',
      updated_at: 1_000,
    });

    const result = reconcileSandboxProcesses(
      db,
      [
        { processId: 'p-exited-reappears', status: 'running' },
        { processId: 'p-starting-running', status: 'running' },
        { processId: 'p-lost-same-alloc', status: 'running' },
        { processId: 'p-lost-stale-alloc', status: 'running' },
        { processId: 'p-reported-exited', status: 'exited' },
        { processId: 'p-adopted', status: 'running' },
      ],
      now,
      'alloc-1'
    );

    expect(row('p-exited-reappears')).toMatchObject({ status: 'exited' });
    expect(row('p-starting-running')).toMatchObject({
      status: 'running',
      started_at: now,
      ended_at: null,
      updated_at: now,
    });
    expect(row('p-lost-same-alloc')).toMatchObject({
      status: 'running',
      started_at: 5_000,
      ended_at: null,
      updated_at: now,
    });
    expect(row('p-lost-stale-alloc')).toMatchObject({ status: 'lost' });
    expect(row('p-reported-exited')).toMatchObject({
      status: 'exited',
      ended_at: now,
      updated_at: now,
    });
    expect(row('p-missing-running')).toMatchObject({ status: 'lost', ended_at: now });
    expect(row('p-missing-stale')).toMatchObject({ status: 'lost', ended_at: now });
    expect(row('p-starting-grace')).toMatchObject({ status: 'starting' });
    expect(row('p-starting-old')).toMatchObject({ status: 'lost', ended_at: now });
    expect(row('p-adopted')).toMatchObject({
      status: 'running',
      allocation_generation: null,
      started_at: null,
    });
    expect(result.adopted).toEqual(['p-adopted']);
    expect(result.exited).toEqual(['p-reported-exited']);
    expect(result.lost.sort()).toEqual(
      ['p-missing-running', 'p-missing-stale', 'p-starting-old'].sort()
    );
  });

  it('updates output sequence without reading or parsing a full row', () => {
    const { db, seed, statements, row } = fixture();
    seed({ pid: 'p-output', status: 'running', last_seq: 2, updated_at: 1_000 });
    const parse = vi.spyOn(JSON, 'parse');
    onTestFinished(() => parse.mockRestore());

    recordSandboxProcessOutput(db, { pid: 'p-output', seq: 5 });
    recordSandboxProcessOutput(db, { pid: 'p-output', seq: 3 });
    recordSandboxProcessOutput(db, { pid: 'p-missing', seq: 5 });

    expect(row('p-output')).toMatchObject({ last_seq: 6 });
    expect(parse).not.toHaveBeenCalled();
    expect(statements.every(statement => !/^\s*select\b/i.test(statement.sql))).toBe(true);
  });

  it('abandons live processes from projected pids without parsing argv', () => {
    const { db, seed, statements, row } = fixture();
    seed({ pid: 'p-live', status: 'running', updated_at: 1_000 });
    seed({ pid: 'p-starting', status: 'starting', updated_at: 1_000 });
    seed({ pid: 'p-exited', status: 'exited', ended_at: 2_000, updated_at: 2_000 });
    const parse = vi.spyOn(JSON, 'parse');
    onTestFinished(() => parse.mockRestore());
    statements.length = 0;

    expect(abandonSandboxProcesses(db, 50_000).sort()).toEqual(['p-live', 'p-starting']);
    expect(parse).not.toHaveBeenCalled();
    const selects = statements.filter(statement => /^\s*select\b/i.test(statement.sql));
    const readsWide = selects.some(statement =>
      statement.sql.toLowerCase().includes('argv_json')
    );
    expect(readsWide).toBe(false);
    expect(row('p-live')).toMatchObject({ status: 'lost', ended_at: 50_000 });
    expect(row('p-starting')).toMatchObject({ status: 'lost', ended_at: 50_000 });
    expect(row('p-exited')).toMatchObject({ status: 'exited', ended_at: 2_000 });
  });
});
