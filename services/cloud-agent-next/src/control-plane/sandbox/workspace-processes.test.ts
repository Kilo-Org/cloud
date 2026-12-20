import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { AllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import {
  abandonSandboxProcesses,
  acknowledgeSandboxProcessSignal,
  classifySandboxProcessStart,
  countLiveSandboxProcesses,
  hasLiveSandboxProcesses,
  liveSandboxProcessPids,
  pendingSandboxProcessSignals,
  readSandboxProcess,
  reconcileSandboxProcesses,
  recordSandboxProcessExit,
  type SandboxProcessDatabase,
} from './sandbox-processes.js';
import { WorkspaceProcesses } from './workspace-processes.js';

const row = (index: number) => ({
  pid: `p-${index}`,
  idempotency_key: null,
  request_sha256: null,
  argv_json: '["echo"]',
  cwd: '/workspace',
  status: 'exited',
  allocation_generation: 'alloc-1',
  started_at: index,
  ended_at: index + 1,
  exit_code: 0 as number | null,
  signal: null,
  timed_out: false,
  error: null,
  last_seq: 0,
  pending_signal: null,
  pending_signal_expires_at: null,
  pending_signal_request_id: null,
  updated_at: index + 1,
});

function extractPid(condition: unknown): string | undefined {
  const chunks = (condition as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
  for (const chunk of chunks) {
    const value = (chunk as { value?: unknown } | null)?.value;
    if (typeof value === 'string' && /^p-/.test(value)) return value;
  }
  return undefined;
}

function planDetails(rows: unknown[]): string[] {
  return rows.map(row => {
    const detail = (row as { detail?: unknown }).detail;
    return typeof detail === 'string' ? detail : '';
  });
}

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: Array<{ sql: string; params: SQLInputValue[] }> = [];
  const transactions = { count: 0 };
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
      transactions.count += 1;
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
  const db = drizzle(storage);
  await migrate(db, migrations);
  statements.length = 0;
  const insert = sqlite.prepare(
    `INSERT INTO sandbox_processes (
      pid, idempotency_key, request_sha256, argv_json, cwd, status, allocation_generation,
      started_at, ended_at, exit_code, signal, timed_out, error, last_seq,
      pending_signal, pending_signal_expires_at, pending_signal_request_id, updated_at
    ) VALUES (?, NULL, NULL, '["echo"]', '/workspace', ?, ?, 1, ?, NULL, NULL, 0, NULL, 0, ?, ?, ?, ?)`
  );
  const addProcess = (input: {
    pid: string;
    status: string;
    allocationGeneration?: string | null;
    endedAt?: number | null;
    pendingSignal?: string | null;
    pendingSignalExpiresAt?: number | null;
    pendingSignalRequestId?: string | null;
    updatedAt?: number;
  }) => {
    insert.run(
      input.pid,
      input.status,
      input.allocationGeneration ?? null,
      input.endedAt ?? null,
      input.pendingSignal ?? null,
      input.pendingSignalExpiresAt ?? null,
      input.pendingSignalRequestId ?? null,
      input.updatedAt ?? 1
    );
  };
  return { db, sqlite, statements, addProcess, transactions };
}

function fakeDb(
  rows: ReturnType<typeof row>[],
  counters: { rowsRead: number; projections: Array<Record<string, unknown> | undefined> }
) {
  const db = {
    select: (columns?: Record<string, { name: string }>) => {
      counters.projections.push(columns);
      return {
        from: () => ({
          where: (condition: unknown) => {
            const pid = extractPid(condition);
            const match = rows.find(candidate => candidate.pid === pid);
            return {
              get: () => {
                counters.rowsRead += match === undefined ? 0 : 1;
                if (match === undefined || columns === undefined) return match;
                const projected: Record<string, unknown> = {};
                for (const [key, column] of Object.entries(columns)) {
                  projected[key] = match[column.name as keyof typeof match];
                }
                return projected;
              },
            };
          },
          all: () => {
            counters.rowsRead += rows.length;
            return rows;
          },
        }),
      };
    },
  };
  return db as unknown as SandboxProcessDatabase;
}

describe('WorkspaceProcesses.get', () => {
  it('reads a single process by primary key without scanning retained history', () => {
    const rows = Array.from({ length: 500 }, (_, index) => row(index));
    const counters = { rowsRead: 0, projections: [] as Array<Record<string, unknown> | undefined> };
    const processes = new WorkspaceProcesses({} as never, fakeDb(rows, counters), {} as never);

    const record = processes.get('p-250');

    expect(record).toMatchObject({ pid: 'p-250', argv: ['echo'], status: 'exited' });
    expect(counters.rowsRead).toBe(1);
  });

  it('returns null for an unknown process id', () => {
    const rows = Array.from({ length: 500 }, (_, index) => row(index));
    const counters = { rowsRead: 0, projections: [] as Array<Record<string, unknown> | undefined> };
    const processes = new WorkspaceProcesses({} as never, fakeDb(rows, counters), {} as never);

    expect(processes.get('p-unknown')).toBeNull();
    expect(counters.rowsRead).toBe(0);
  });
});

describe('pending process signals', () => {
  it('uses the status index and ignores retained terminal rows', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    for (let index = 0; index < 500; index++) {
      addProcess({
        pid: `exited-${index}`,
        status: 'exited',
        pendingSignal: index === 0 ? 'TERM' : null,
        pendingSignalExpiresAt: Date.now() + 30_000,
        pendingSignalRequestId: `stale-request-${index}`,
      });
    }
    addProcess({
      pid: 'live-run',
      status: 'running',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: Date.now() + 30_000,
      pendingSignalRequestId: 'request-live',
    });

    statements.length = 0;
    const pending = pendingSandboxProcessSignals(db);

    expect(pending.map(record => record.pid)).toEqual(['live-run']);
    const query = statements.find(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(query).toBeDefined();
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${query!.sql}`)
      .all(...(query!.params as SQLInputValue[]));
    const details = planDetails(plan);
    expect(details.some(detail => detail.includes('sandbox_processes_status_ended_at_idx'))).toBe(
      true
    );
    expect(details.some(detail => /^SEARCH sandbox_processes\b/i.test(detail))).toBe(true);
    expect(details.some(detail => /^SCAN sandbox_processes\b/i.test(detail))).toBe(false);
  });

  it('acknowledges only live process signals', async () => {
    const { db, addProcess } = await sqliteFixture();
    addProcess({
      pid: 'exited-process',
      status: 'exited',
      allocationGeneration: 'alloc-1',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: Date.now() + 30_000,
      pendingSignalRequestId: 'terminal-request',
    });

    expect(acknowledgeSandboxProcessSignal(db, 'terminal-request', 'alloc-1')).toBe(false);
    expect(readSandboxProcess(db, 'exited-process')?.pendingSignal).toBe('TERM');
  });

  it('clears pending signals when reconciliation or abandonment ends live processes', async () => {
    const { db, addProcess } = await sqliteFixture();
    const now = 1_000_000;
    for (const pid of ['reconcile-exit', 'reconcile-lost']) {
      addProcess({
        pid,
        status: 'running',
        allocationGeneration: 'alloc-1',
        pendingSignal: 'TERM',
        pendingSignalExpiresAt: now + 30_000,
        pendingSignalRequestId: `request-${pid}`,
        updatedAt: now,
      });
    }

    const reconciliation = reconcileSandboxProcesses(
      db,
      [{ processId: 'reconcile-exit', status: 'exited' }],
      now,
      'alloc-1'
    );
    expect(reconciliation.exited).toEqual(['reconcile-exit']);
    expect(reconciliation.lost).toEqual(['reconcile-lost']);
    for (const pid of ['reconcile-exit', 'reconcile-lost']) {
      const record = readSandboxProcess(db, pid);
      expect(record).toMatchObject({
        endedAt: now,
        pendingSignal: null,
        pendingSignalExpiresAt: null,
        pendingSignalRequestId: null,
      });
    }

    addProcess({
      pid: 'abandoned',
      status: 'running',
      allocationGeneration: 'alloc-1',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: now + 30_000,
      pendingSignalRequestId: 'request-abandoned',
      updatedAt: now,
    });
    expect(abandonSandboxProcesses(db, now)).toEqual(['abandoned']);
    expect(readSandboxProcess(db, 'abandoned')).toMatchObject({
      status: 'lost',
      endedAt: now,
      pendingSignal: null,
      pendingSignalExpiresAt: null,
      pendingSignalRequestId: null,
    });
  });

  it('redelivers live signals and clears expired or stale-generation ones', async () => {
    const { db, addProcess } = await sqliteFixture();
    const now = Date.now();
    addProcess({
      pid: 'live',
      status: 'running',
      allocationGeneration: 'alloc-1',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: now + 30_000,
      pendingSignalRequestId: 'request-live',
    });
    addProcess({
      pid: 'expired',
      status: 'running',
      allocationGeneration: 'alloc-1',
      pendingSignal: 'KILL',
      pendingSignalExpiresAt: now - 1,
      pendingSignalRequestId: 'request-expired',
    });
    addProcess({
      pid: 'stale',
      status: 'running',
      allocationGeneration: 'alloc-old',
      pendingSignal: 'INT',
      pendingSignalExpiresAt: now + 30_000,
      pendingSignalRequestId: 'request-stale',
    });
    const sent: unknown[] = [];
    const state = { allocationId: 'alloc-1' } as AllocationState;
    const socket = { readyState: WebSocket.OPEN } as unknown as WebSocket;
    const owners = {
      allocation: { read: async () => state },
      wrapper: {
        bound: () => socket,
        send: (_socket: WebSocket, frame: unknown) => {
          sent.push(frame);
          return true;
        },
      },
      stop: { inFlight: () => false },
      prepare: { ready: () => true },
      io: { request: async () => ({ ok: true as const, result: null }) },
      workspace: { networkSecretGrants: () => undefined },
    };
    const processes = new WorkspaceProcesses({} as never, db, owners as never);

    processes.reconcileWorkspaceProcessSignals(state);

    expect(sent).toEqual([
      {
        type: 'sandbox.process.signal',
        requestId: 'request-live',
        processId: 'live',
        signal: 'TERM',
      },
    ]);
    expect(readSandboxProcess(db, 'live')?.pendingSignal).toBe('TERM');
    for (const pid of ['expired', 'stale']) {
      expect(readSandboxProcess(db, pid)).toMatchObject({
        pendingSignal: null,
        pendingSignalExpiresAt: null,
        pendingSignalRequestId: null,
      });
    }
  });

  it('keeps the first terminal exit record when a duplicate exit frame arrives', async () => {
    const { db, statements, addProcess } = await sqliteFixture();
    addProcess({
      pid: 'duplicate-exit',
      status: 'running',
      allocationGeneration: 'alloc-1',
    });
    statements.length = 0;

    const first = recordSandboxProcessExit(db, {
      pid: 'duplicate-exit',
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: 100,
    });
    const duplicate = recordSandboxProcessExit(db, {
      pid: 'duplicate-exit',
      exitCode: 1,
      signal: 'KILL',
      timedOut: true,
      error: 'late',
      endedAt: 200,
    });

    expect(first).toMatchObject({
      status: 'exited',
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: 100,
    });
    expect(duplicate).toEqual(first);
    expect(statements).toHaveLength(3);
    for (const statement of statements.slice(0, 2)) {
      expect(statement.sql).toMatch(/^\s*update\b/i);
      expect(statement.sql).toMatch(/\breturning\b/i);
    }
    expect(statements[2].sql).toMatch(/^\s*select\b/i);
    expect(readSandboxProcess(db, 'duplicate-exit')).toEqual(first);
  });

  it('schedules the earliest running pending signal expiry', async () => {
    const { db, addProcess } = await sqliteFixture();
    const now = Date.now();
    addProcess({
      pid: 'exited-sooner',
      status: 'exited',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: now + 1_000,
      pendingSignalRequestId: 'request-exited',
    });
    addProcess({
      pid: 'running-later',
      status: 'running',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: now + 20_000,
      pendingSignalRequestId: 'request-later',
    });
    addProcess({
      pid: 'running-sooner',
      status: 'running',
      pendingSignal: 'KILL',
      pendingSignalExpiresAt: now + 10_000,
      pendingSignalRequestId: 'request-sooner',
    });
    const processes = new WorkspaceProcesses({} as never, db, {} as never);

    expect(processes.nextWorkspaceProcessSignalAt()).toBe(now + 10_000);
  });

  it('schedules running pending signals with one aggregate query and handles null expiries', async () => {
    const { db, statements, addProcess } = await sqliteFixture();
    const processes = new WorkspaceProcesses({} as never, db, {} as never);

    expect(processes.nextWorkspaceProcessSignalAt()).toBeNull();

    addProcess({
      pid: 'no-signal',
      status: 'running',
      pendingSignal: null,
      pendingSignalExpiresAt: 1,
      pendingSignalRequestId: null,
    });
    expect(processes.nextWorkspaceProcessSignalAt()).toBeNull();

    addProcess({
      pid: 'starting-sooner',
      status: 'starting',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: 1,
      pendingSignalRequestId: 'request-starting',
    });

    addProcess({
      pid: 'null-expiry',
      status: 'running',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: null,
      pendingSignalRequestId: 'request-null',
    });
    addProcess({
      pid: 'exited-sooner',
      status: 'exited',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: 1,
      pendingSignalRequestId: 'request-exited',
    });
    statements.length = 0;
    const before = Date.now();
    const scheduledAt = processes.nextWorkspaceProcessSignalAt();

    expect(scheduledAt).not.toBeNull();
    expect(scheduledAt!).toBeGreaterThanOrEqual(before + 10_000);
    expect(scheduledAt!).toBeLessThanOrEqual(Date.now() + 10_000);
    const queries = statements.filter(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toMatch(/count\s*\(/i);
    expect(queries[0].sql).toMatch(/min\s*\(/i);
    expect(queries[0].sql).not.toMatch(/argv_json/i);
  });
});

describe('sandbox process query projections and pruning', () => {
  it('projects reconcile and pending-signal reads without selecting argv_json', async () => {
    const { db, statements, addProcess } = await sqliteFixture();
    addProcess({
      pid: 'running-signal',
      status: 'running',
      allocationGeneration: 'alloc-1',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: 2_000,
      pendingSignalRequestId: 'request-1',
    });

    statements.length = 0;
    reconcileSandboxProcesses(
      db,
      [{ processId: 'running-signal', status: 'running' }],
      1_000,
      'alloc-1'
    );

    const reconcileSelect = statements.find(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(reconcileSelect).toBeDefined();
    expect(reconcileSelect!.sql).not.toMatch(/argv_json/i);
    expect(reconcileSelect!.sql).toMatch(/allocation_generation/i);
    expect(reconcileSelect!.sql).toMatch(/updated_at/i);

    statements.length = 0;
    const pending = pendingSandboxProcessSignals(db);
    expect(pending).toEqual([
      {
        pid: 'running-signal',
        status: 'running',
        allocationGeneration: 'alloc-1',
        pendingSignal: 'TERM',
        pendingSignalExpiresAt: 2_000,
        pendingSignalRequestId: 'request-1',
      },
    ]);
    const pendingSelect = statements.find(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(pendingSelect).toBeDefined();
    expect(pendingSelect!.sql).not.toMatch(/argv_json/i);
    expect(pendingSelect!.sql).toMatch(/pending_signal_request_id/i);
  });

  it('checks live processes with a LIMIT 1 pid-only query', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    for (let index = 0; index < 500; index++) {
      addProcess({ pid: `exited-${index}`, status: 'exited' });
    }
    expect(hasLiveSandboxProcesses(db)).toBe(false);

    addProcess({ pid: 'live-starting', status: 'starting' });
    statements.length = 0;
    expect(hasLiveSandboxProcesses(db)).toBe(true);
    const query = statements.find(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(query).toBeDefined();
    expect(query!.sql).not.toMatch(/argv_json/i);
    expect(query!.sql).toMatch(/limit/i);
    expect(/limit\s+1\b/i.test(query!.sql) || query!.params.some(param => param === 1)).toBe(true);
    const plan = planDetails(
      sqlite.prepare(`EXPLAIN QUERY PLAN ${query!.sql}`).all(...(query!.params as SQLInputValue[]))
    );
    expect(
      plan.some(detail => detail.includes('COVERING INDEX sandbox_processes_status_ended_at_idx'))
    ).toBe(true);
    expect(plan.some(detail => /^SEARCH sandbox_processes\b/i.test(detail))).toBe(true);
    expect(plan.some(detail => /\bSCAN sandbox_processes\b/i.test(detail))).toBe(false);
    expect(plan.some(detail => /\bUSING (?!COVERING )INDEX\b/i.test(detail))).toBe(false);

    statements.length = 0;
    expect(countLiveSandboxProcesses(db)).toBe(1);
    const countQuery = statements.find(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(countQuery).toBeDefined();
    expect(countQuery!.sql).toMatch(/count\s*\(/i);
    expect(countQuery!.sql).not.toMatch(/argv_json/i);
    const countPlan = planDetails(
      sqlite
        .prepare(`EXPLAIN QUERY PLAN ${countQuery!.sql}`)
        .all(...(countQuery!.params as SQLInputValue[]))
    );
    expect(
      countPlan.some(detail =>
        detail.includes('COVERING INDEX sandbox_processes_status_ended_at_idx')
      )
    ).toBe(true);
    expect(countPlan.some(detail => /^SEARCH sandbox_processes\b/i.test(detail))).toBe(true);
    expect(countPlan.some(detail => /\bSCAN sandbox_processes\b/i.test(detail))).toBe(false);
    expect(countPlan.some(detail => /\bUSING (?!COVERING )INDEX\b/i.test(detail))).toBe(false);

    addProcess({ pid: 'live-current', status: 'running', allocationGeneration: 'alloc-1' });
    addProcess({ pid: 'live-other', status: 'running', allocationGeneration: 'alloc-2' });
    statements.length = 0;
    expect(liveSandboxProcessPids(db, 'alloc-1').sort()).toEqual(['live-current', 'live-starting']);
    expect(liveSandboxProcessPids(db).sort()).toEqual([
      'live-current',
      'live-other',
      'live-starting',
    ]);
    const pidsQuery = statements.find(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(pidsQuery).toBeDefined();
    expect(pidsQuery!.sql).not.toMatch(/argv_json/i);
    const pidsPlan = planDetails(
      sqlite
        .prepare(`EXPLAIN QUERY PLAN ${pidsQuery!.sql}`)
        .all(...(pidsQuery!.params as SQLInputValue[]))
    );
    expect(pidsPlan.some(detail => detail.includes('sandbox_processes_status_ended_at_idx'))).toBe(
      true
    );
    expect(pidsPlan.some(detail => /^SEARCH sandbox_processes\b/i.test(detail))).toBe(true);
    expect(pidsPlan.some(detail => /\bSCAN sandbox_processes\b/i.test(detail))).toBe(false);
    expect(countLiveSandboxProcesses(db)).toBe(3);
  });

  it('batches reconciliation mutations in one transaction and skips no-op transactions', async () => {
    const { db, statements, addProcess, transactions } = await sqliteFixture();
    const now = 10_000_000;
    reconcileSandboxProcesses(db, [], now);

    addProcess({
      pid: 'starting-to-running',
      status: 'starting',
      allocationGeneration: 'alloc-1',
      updatedAt: now,
    });
    addProcess({
      pid: 'lost-to-running',
      status: 'lost',
      allocationGeneration: 'alloc-1',
      endedAt: now - 5_000,
      updatedAt: now,
    });
    addProcess({
      pid: 'stale-running',
      status: 'running',
      allocationGeneration: 'alloc-old',
      updatedAt: now,
    });
    addProcess({
      pid: 'exit-1',
      status: 'running',
      allocationGeneration: 'alloc-1',
      updatedAt: now,
    });
    addProcess({
      pid: 'exit-2',
      status: 'running',
      allocationGeneration: 'alloc-1',
      updatedAt: now,
    });
    addProcess({
      pid: 'lost-1',
      status: 'running',
      allocationGeneration: 'alloc-1',
      updatedAt: now,
    });
    addProcess({
      pid: 'lost-2',
      status: 'running',
      allocationGeneration: 'alloc-1',
      updatedAt: now,
    });

    statements.length = 0;
    transactions.count = 0;
    const result = reconcileSandboxProcesses(
      db,
      [
        { processId: 'starting-to-running', status: 'running' },
        { processId: 'lost-to-running', status: 'running' },
        { processId: 'exit-1', status: 'exited' },
        { processId: 'exit-2', status: 'exited' },
        { processId: 'adopt-1', status: 'running' },
        { processId: 'adopt-2', status: 'running' },
      ],
      now,
      'alloc-1'
    );

    expect([...result.exited].sort()).toEqual(['exit-1', 'exit-2']);
    expect([...result.lost].sort()).toEqual(['lost-1', 'lost-2', 'stale-running']);
    expect([...result.adopted].sort()).toEqual(['adopt-1', 'adopt-2']);
    expect(transactions.count).toBe(1);
    expect(
      statements.filter(
        statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
      )
    ).toHaveLength(1);
    const updates = statements.filter(statement => /^\s*update\b/i.test(statement.sql));
    expect(updates).toHaveLength(3);
    for (const update of updates) expect(update.sql).toMatch(/\bin\s*\(/i);
    const inserts = statements.filter(statement => /^\s*insert\b/i.test(statement.sql));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].sql).toMatch(/on conflict do nothing/i);
    expect(statements.filter(statement => /^\s*delete\b/i.test(statement.sql))).toHaveLength(0);
    expect(statements).toHaveLength(5);

    expect(readSandboxProcess(db, 'starting-to-running')).toMatchObject({
      status: 'running',
      startedAt: 1,
      endedAt: null,
    });
    expect(readSandboxProcess(db, 'lost-to-running')).toMatchObject({
      status: 'running',
      startedAt: 1,
      endedAt: null,
    });
    for (const pid of ['exit-1', 'exit-2']) {
      expect(readSandboxProcess(db, pid)).toMatchObject({ status: 'exited', endedAt: now });
    }
    for (const pid of ['lost-1', 'lost-2', 'stale-running']) {
      expect(readSandboxProcess(db, pid)).toMatchObject({ status: 'lost', endedAt: now });
    }
    expect(readSandboxProcess(db, 'adopt-1')?.status).toBe('running');
    expect(readSandboxProcess(db, 'adopt-2')?.status).toBe('running');

    statements.length = 0;
    transactions.count = 0;
    const noop = reconcileSandboxProcesses(
      db,
      [
        { processId: 'starting-to-running', status: 'running' },
        { processId: 'lost-to-running', status: 'running' },
        { processId: 'exit-1', status: 'exited' },
        { processId: 'adopt-1', status: 'running' },
        { processId: 'adopt-2', status: 'running' },
      ],
      now + 1_000,
      'alloc-1'
    );
    expect(noop).toEqual({ adopted: [], lost: [], exited: [] });
    expect(readSandboxProcess(db, 'exit-1')?.endedAt).toBe(now);
    expect(transactions.count).toBe(0);
    expect(
      statements.filter(statement => /^\s*(update|insert|delete)\b/i.test(statement.sql))
    ).toHaveLength(0);
  });

  it('skips redundant pid lookup queries when live inventory exceeds one select chunk', async () => {
    const { db, statements, addProcess, transactions } = await sqliteFixture();
    const now = 10_000_000;
    reconcileSandboxProcesses(db, [], now);

    const liveInventory: Array<{ processId: string; status: 'running' | 'exited' }> = [];
    for (let index = 0; index < 40; index += 1) {
      addProcess({
        pid: `live-${index}`,
        status: 'running',
        allocationGeneration: 'alloc-1',
        updatedAt: now,
      });
      liveInventory.push({ processId: `live-${index}`, status: 'running' });
    }

    statements.length = 0;
    transactions.count = 0;
    const steady = reconcileSandboxProcesses(db, liveInventory, now + 1_000, 'alloc-1');

    expect(steady).toEqual({ adopted: [], lost: [], exited: [] });
    expect(transactions.count).toBe(0);
    const steadySelects = statements.filter(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(steadySelects).toHaveLength(1);
    expect(steadySelects[0]!.params.length).toBeLessThanOrEqual(32);

    addProcess({
      pid: 'revived-late',
      status: 'lost',
      allocationGeneration: 'alloc-1',
      endedAt: now - 5_000,
      updatedAt: now,
    });
    addProcess({
      pid: 'already-exited',
      status: 'exited',
      allocationGeneration: 'alloc-1',
      endedAt: now - 5_000,
      updatedAt: now,
    });

    statements.length = 0;
    transactions.count = 0;
    const mixed = reconcileSandboxProcesses(
      db,
      [
        ...liveInventory,
        { processId: 'revived-late', status: 'running' },
        { processId: 'already-exited', status: 'running' },
        { processId: 'adopt-late', status: 'running' },
      ],
      now + 2_000,
      'alloc-1'
    );

    expect(mixed).toEqual({ adopted: ['adopt-late'], lost: [], exited: [] });
    expect(transactions.count).toBe(1);
    const mixedSelects = statements.filter(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(mixedSelects).toHaveLength(2);
    expect(mixedSelects[1]!.params).toEqual(['revived-late', 'already-exited', 'adopt-late']);
    for (const statement of statements) {
      expect(statement.params.length).toBeLessThanOrEqual(32);
    }
    expect(readSandboxProcess(db, 'revived-late')).toMatchObject({
      status: 'running',
      endedAt: null,
    });
    expect(readSandboxProcess(db, 'already-exited')).toMatchObject({
      status: 'exited',
      endedAt: now - 5_000,
    });
    expect(readSandboxProcess(db, 'adopt-late')).toMatchObject({
      status: 'running',
      endedAt: null,
    });
  });

  it('chunks reconciliation statements under the Durable Object 32-parameter limit', async () => {
    const { db, statements, addProcess, transactions } = await sqliteFixture();
    const now = 10_000_000;
    reconcileSandboxProcesses(db, [], now);

    const count = 40;
    const inventory: Array<{ processId: string; status: 'running' | 'exited' }> = [];
    for (let index = 0; index < count; index += 1) {
      addProcess({
        pid: `start-${index}`,
        status: 'starting',
        allocationGeneration: 'alloc-1',
        updatedAt: now,
      });
      inventory.push({ processId: `start-${index}`, status: 'running' });
      addProcess({
        pid: `exit-${index}`,
        status: 'running',
        allocationGeneration: 'alloc-1',
        updatedAt: now,
      });
      inventory.push({ processId: `exit-${index}`, status: 'exited' });
      addProcess({
        pid: `lost-${index}`,
        status: 'running',
        allocationGeneration: 'alloc-1',
        updatedAt: now,
      });
      inventory.push({ processId: `adopt-${index}`, status: 'running' });
    }
    addProcess({
      pid: 'revived-late',
      status: 'lost',
      allocationGeneration: 'alloc-1',
      endedAt: now - 1,
      updatedAt: now,
    });
    inventory.push({ processId: 'revived-late', status: 'running' });

    statements.length = 0;
    transactions.count = 0;
    const result = reconcileSandboxProcesses(db, inventory, now, 'alloc-1');

    expect(transactions.count).toBe(1);
    const expected = (prefix: string) =>
      Array.from({ length: count }, (_, index) => `${prefix}-${index}`).sort();
    expect([...result.adopted].sort()).toEqual(expected('adopt'));
    expect([...result.lost].sort()).toEqual(expected('lost'));
    expect([...result.exited].sort()).toEqual(expected('exit'));
    expect(statements.length).toBeGreaterThan(5);
    for (const statement of statements) {
      expect(statement.params.length).toBeLessThanOrEqual(32);
    }
    expect(readSandboxProcess(db, 'start-39')?.status).toBe('running');
    expect(readSandboxProcess(db, 'exit-39')?.status).toBe('exited');
    expect(readSandboxProcess(db, 'lost-39')?.status).toBe('lost');
    expect(readSandboxProcess(db, 'adopt-39')?.status).toBe('running');
    expect(readSandboxProcess(db, 'revived-late')).toMatchObject({
      status: 'running',
      endedAt: null,
    });
  });

  it('throttles terminal pruning during reconciliation but prunes on start classification', async () => {
    const { db, addProcess, transactions } = await sqliteFixture();
    const now = 10_000_000;
    const retention = 24 * 60 * 60_000;
    const expires = 5 * 60_000;

    addProcess({ pid: 'expired-1', status: 'exited', endedAt: now - retention - 1 });
    addProcess({ pid: 'expired-2', status: 'lost', endedAt: now - retention - 1 });
    transactions.count = 0;
    reconcileSandboxProcesses(db, [], now);
    expect(transactions.count).toBe(1);
    expect(readSandboxProcess(db, 'expired-1')).toBeNull();

    // A second reconciliation inside the interval leaves terminal rows untouched.
    addProcess({ pid: 'expired-3', status: 'exited', endedAt: now - retention - 1 });
    addProcess({ pid: 'expired-4', status: 'lost', endedAt: now - retention - 1 });
    transactions.count = 0;
    reconcileSandboxProcesses(db, [], now + 1_000);
    expect(transactions.count).toBe(0);
    expect(readSandboxProcess(db, 'expired-3')).not.toBeNull();
    expect(readSandboxProcess(db, 'expired-4')).not.toBeNull();

    // Once the interval elapses, reconciliation prunes again.
    transactions.count = 0;
    reconcileSandboxProcesses(db, [], now + expires);
    expect(transactions.count).toBe(1);
    expect(readSandboxProcess(db, 'expired-3')).toBeNull();
    expect(readSandboxProcess(db, 'expired-4')).toBeNull();

    // Start classification always prunes, even within the throttle window.
    addProcess({ pid: 'expired-5', status: 'exited', endedAt: now + 9_000 - retention - 1 });
    classifySandboxProcessStart(db, {
      pid: 'new-process',
      idempotencyKey: null,
      requestSha256: null,
      startedAt: now + 9_000,
    });
    expect(readSandboxProcess(db, 'expired-5')).toBeNull();
  });
});

describe('WorkspaceProcesses.readOutput', () => {
  it('folds a narrow primary-key process status read into the output response', async () => {
    const rows = Array.from({ length: 500 }, (_, index) => ({
      ...row(index),
      status: index === 250 ? 'running' : 'exited',
      exit_code: null,
      last_seq: 7,
    }));
    const counters = { rowsRead: 0, projections: [] as Array<Record<string, unknown> | undefined> };
    const owners = {
      io: {
        request: async () => ({
          ok: true as const,
          result: { chunks: [{ seq: 3, stream: 'stdout', data: 'YQ==' }] },
        }),
      },
    };
    const processes = new WorkspaceProcesses({} as never, fakeDb(rows, counters), owners as never);

    const output = await processes.readOutput({ processId: 'p-250', fromSeq: 3 });

    expect(output).toEqual({
      ok: true,
      chunks: [{ seq: 3, stream: 'stdout', data: 'YQ==' }],
      process: {
        status: 'running',
        exitCode: null,
        signal: null,
        timedOut: false,
        error: null,
        lastSeq: 7,
      },
    });
    expect(counters.rowsRead).toBe(1);
    expect(counters.projections).toHaveLength(1);
    expect(Object.keys(counters.projections[0] ?? {}).sort()).toEqual([
      'error',
      'exitCode',
      'lastSeq',
      'signal',
      'status',
      'timedOut',
    ]);
  });
});
