import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES,
  type ControlPlaneControlResult,
} from '../../shared/control-plane-protocol.js';
import { initialAllocationState, type AllocationState } from './allocation.js';
import migrations from './drizzle/migrations.js';
import { createSqliteStorage } from './sqlite-test-storage.js';
import {
  abandonSandboxProcesses,
  acknowledgeSandboxProcessSignal,
  classifySandboxProcessStart,
  countLiveSandboxProcesses,
  deleteSandboxProcess,
  flushSandboxProcessOutputs,
  hasLiveSandboxProcesses,
  listSandboxProcesses,
  liveSandboxProcessPidsForAllocation,
  nextRunningSandboxProcessSignalExpiry,
  pendingSandboxProcessSignals,
  readSandboxProcess,
  readSandboxProcessStatus,
  reconcileSandboxProcesses,
  recordSandboxProcessExit,
  recordSandboxProcessOutput,
  recordSandboxProcessStart,
  waitForSandboxProcessOutputFlush,
  type SandboxProcessDatabase,
} from './sandbox-processes.js';
import { WorkspaceProcesses } from './workspace-processes.js';
import {
  finishWrapperHello,
  handleSandboxDataFrame,
  handleWrapperFrame,
} from './wrapper-frames.js';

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

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: Array<{ sql: string; params: SQLInputValue[] }> = [];
  const transactions = { count: 0 };
  const storage = createSqliteStorage(sqlite, {
    onExec: (query, params) => statements.push({ sql: query, params }),
    onTransaction: () => {
      transactions.count += 1;
    },
  });
  const db = drizzle(storage);
  await migrate(db, migrations);
  statements.length = 0;
  const insert = sqlite.prepare(
    `INSERT INTO sandbox_processes (
      pid, idempotency_key, request_sha256, argv_json, cwd, status, allocation_generation,
      started_at, ended_at, exit_code, signal, timed_out, error, last_seq,
      pending_signal, pending_signal_expires_at, pending_signal_request_id, updated_at
    ) VALUES (?, ?, ?, '["echo"]', '/workspace', ?, ?, ?, ?, NULL, NULL, 0, NULL, 0, ?, ?, ?, ?)`
  );
  const addProcess = (input: {
    pid: string;
    status: string;
    allocationGeneration?: string | null;
    idempotencyKey?: string | null;
    requestSha256?: string | null;
    startedAt?: number;
    endedAt?: number | null;
    pendingSignal?: string | null;
    pendingSignalExpiresAt?: number | null;
    pendingSignalRequestId?: string | null;
    updatedAt?: number;
  }) => {
    insert.run(
      input.pid,
      input.idempotencyKey ?? null,
      input.requestSha256 ?? null,
      input.status,
      input.allocationGeneration ?? null,
      input.startedAt ?? 1,
      input.endedAt ?? null,
      input.pendingSignal ?? null,
      input.pendingSignalExpiresAt ?? null,
      input.pendingSignalRequestId ?? null,
      input.updatedAt ?? 1
    );
  };
  return { db, sqlite, statements, transactions, addProcess, storage };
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
  it('uses the partial pending signal index and ignores retained terminal rows', async () => {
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
    const details = plan.map(row => {
      const detail = (row as { detail?: unknown }).detail;
      return typeof detail === 'string' ? detail : '';
    });
    expect(details.some(detail => detail.includes('sandbox_processes_pending_signal_idx'))).toBe(
      true
    );
    expect(details.some(detail => /^SCAN sandbox_processes\b/i.test(detail))).toBe(false);
  });

  it('acknowledges only live process signals', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    addProcess({
      pid: 'exited-process',
      status: 'exited',
      allocationGeneration: 'alloc-1',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: Date.now() + 30_000,
      pendingSignalRequestId: 'terminal-request',
    });
    statements.length = 0;

    expect(acknowledgeSandboxProcessSignal(db, 'terminal-request', 'alloc-1')).toBe(false);
    expect(readSandboxProcess(db, 'exited-process')?.pendingSignal).toBe('TERM');

    const update = statements.find(
      statement => /^\s*update\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(update).toBeDefined();
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${update!.sql}`)
      .all(...(update!.params as SQLInputValue[]));
    const details = plan.map(row => {
      const detail = (row as { detail?: unknown }).detail;
      return typeof detail === 'string' ? detail : '';
    });
    expect(
      details.some(detail => detail.includes('sandbox_processes_pending_signal_request_id_idx'))
    ).toBe(true);
    expect(details.some(detail => /^SCAN sandbox_processes\b/i.test(detail))).toBe(false);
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
    expect(reconciliation.lost).toContain('reconcile-lost');
    for (const pid of ['reconcile-exit', 'reconcile-lost']) {
      const record = readSandboxProcess(db, pid);
      expect(record).toMatchObject({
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
    expect(abandonSandboxProcesses(db, now)).toContain('abandoned');
    expect(readSandboxProcess(db, 'abandoned')).toMatchObject({
      status: 'lost',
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

  it('reconciles multiple transitions in one transaction with set-based statements', async () => {
    const { db, statements, transactions, addProcess } = await sqliteFixture();
    const now = 10_000_000;
    reconcileSandboxProcesses(db, [], now);
    statements.length = 0;
    transactions.count = 0;
    for (const pid of ['start-1', 'start-2'])
      addProcess({ pid, status: 'starting', allocationGeneration: 'alloc-1', updatedAt: now });
    for (const pid of ['exit-1', 'exit-2'])
      addProcess({ pid, status: 'running', allocationGeneration: 'alloc-1', updatedAt: now });
    for (const pid of ['lost-1', 'lost-2'])
      addProcess({ pid, status: 'running', allocationGeneration: 'alloc-1', updatedAt: now });

    const reconciliation = reconcileSandboxProcesses(
      db,
      [
        { processId: 'start-1', status: 'running' },
        { processId: 'start-2', status: 'running' },
        { processId: 'exit-1', status: 'exited' },
        { processId: 'exit-2', status: 'exited' },
        { processId: 'adopt-1', status: 'running' },
        { processId: 'adopt-2', status: 'running' },
      ],
      now + 1_000,
      'alloc-1'
    );

    expect(transactions.count).toBe(1);
    expect(reconciliation.adopted.sort()).toEqual(['adopt-1', 'adopt-2']);
    expect(reconciliation.lost.sort()).toEqual(['lost-1', 'lost-2']);
    expect(reconciliation.exited.sort()).toEqual(['exit-1', 'exit-2']);
    const writes = statements.filter(statement =>
      /^\s*(update|insert|delete)\b/i.test(statement.sql)
    );
    expect(writes).toHaveLength(4);
    expect(writes.filter(statement => /^\s*update\b/i.test(statement.sql))).toHaveLength(3);
    expect(writes.filter(statement => /^\s*insert\b/i.test(statement.sql))).toHaveLength(1);
    expect(readSandboxProcess(db, 'start-1')?.status).toBe('running');
    expect(readSandboxProcess(db, 'exit-1')?.status).toBe('exited');
    expect(readSandboxProcess(db, 'lost-1')?.status).toBe('lost');
    expect(readSandboxProcess(db, 'adopt-1')?.status).toBe('running');
  });

  it('chunks adopted process inserts under the DO bound-parameter limit', async () => {
    const { db, statements } = await sqliteFixture();
    const now = 10_000_000;
    reconcileSandboxProcesses(db, [], now);
    statements.length = 0;
    const adoptedPids = Array.from({ length: 64 }, (_, index) => `adopt-${index}`);

    const reconciliation = reconcileSandboxProcesses(
      db,
      adoptedPids.map(processId => ({ processId, status: 'running' as const })),
      now + 1_000,
      'alloc-1'
    );

    expect(reconciliation.adopted).toEqual(adoptedPids);
    const writes = statements.filter(statement =>
      /^\s*(update|insert|delete)\b/i.test(statement.sql)
    );
    expect(writes.length).toBeGreaterThan(1);
    for (const statement of writes) expect(statement.params.length).toBeLessThanOrEqual(100);
    const running = liveSandboxProcessPidsForAllocation(db, 'alloc-1');
    expect(running.sort()).toEqual([...adoptedPids].sort());
  });

  it('performs no writes or transactions for unchanged heartbeats', async () => {
    const { db, statements, transactions, addProcess } = await sqliteFixture();
    const now = 10_000_000;
    addProcess({
      pid: 'steady',
      status: 'running',
      allocationGeneration: 'alloc-1',
      updatedAt: now,
    });
    reconcileSandboxProcesses(db, [{ processId: 'steady', status: 'running' }], now, 'alloc-1');
    statements.length = 0;
    transactions.count = 0;

    const reconciliation = reconcileSandboxProcesses(
      db,
      [{ processId: 'steady', status: 'running' }],
      now + 1_000,
      'alloc-1'
    );

    expect(reconciliation).toEqual({ adopted: [], lost: [], exited: [] });
    expect(transactions.count).toBe(0);
    expect(statements.some(statement => /^\s*(update|insert|delete)\b/i.test(statement.sql))).toBe(
      false
    );
  });

  it('uses index-only queries for live process probes and signal expiry aggregates', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    for (let index = 0; index < 500; index++)
      addProcess({ pid: `exited-${index}`, status: 'exited' });
    addProcess({
      pid: 'live',
      status: 'running',
      allocationGeneration: 'alloc-1',
      pendingSignal: 'TERM',
      pendingSignalExpiresAt: 2_000,
      pendingSignalRequestId: 'request-live',
    });

    const planFor = (run: () => unknown) => {
      statements.length = 0;
      run();
      const query = statements.find(
        statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
      );
      expect(query).toBeDefined();
      expect(query!.sql).not.toMatch(/argv_json/i);
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${query!.sql}`)
        .all(...(query!.params as SQLInputValue[]));
      return plan.map(row => {
        const detail = (row as { detail?: unknown }).detail;
        return typeof detail === 'string' ? detail : '';
      });
    };

    const livePlan = planFor(() => expect(hasLiveSandboxProcesses(db)).toBe(true));
    expect(
      livePlan.some(detail =>
        detail.includes('COVERING INDEX sandbox_processes_status_ended_at_idx')
      )
    ).toBe(true);

    const countPlan = planFor(() => expect(countLiveSandboxProcesses(db)).toBe(1));
    expect(
      countPlan.some(detail =>
        detail.includes('COVERING INDEX sandbox_processes_status_ended_at_idx')
      )
    ).toBe(true);

    const pidsPlan = planFor(() =>
      expect(liveSandboxProcessPidsForAllocation(db, 'alloc-1')).toEqual(['live'])
    );
    expect(pidsPlan.some(detail => detail.includes('sandbox_processes_status_ended_at_idx'))).toBe(
      true
    );
    expect(pidsPlan.some(detail => /^SCAN sandbox_processes\b/i.test(detail))).toBe(false);

    const expiryPlan = planFor(() => expect(nextRunningSandboxProcessSignalExpiry(db)).toBe(2_000));
    expect(expiryPlan.some(detail => detail.includes('sandbox_processes_pending_signal_idx'))).toBe(
      true
    );
    expect(expiryPlan.some(detail => /^SCAN sandbox_processes\b/i.test(detail))).toBe(false);
  });

  it('returns null or a bounded default when running pending signals have no expiry', async () => {
    const { db, addProcess } = await sqliteFixture();
    addProcess({ pid: 'exited-signal', status: 'exited', pendingSignal: 'TERM' });
    expect(nextRunningSandboxProcessSignalExpiry(db, 5_000)).toBeNull();

    addProcess({ pid: 'running-null', status: 'running', pendingSignal: 'KILL' });
    expect(nextRunningSandboxProcessSignalExpiry(db, 5_000)).toBe(15_000);
  });

  it('checks live processes with a LIMIT 1 pid-only query', async () => {
    const { db, statements, addProcess } = await sqliteFixture();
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
  });

  it('throttles terminal pruning during reconciliation but prunes on start classification', async () => {
    const { db, addProcess } = await sqliteFixture();
    const now = 10_000_000;
    const retention = 24 * 60 * 60_000;
    const expires = 5 * 60_000;

    addProcess({ pid: 'expired-1', status: 'exited', endedAt: now - retention - 1 });
    addProcess({ pid: 'expired-2', status: 'lost', endedAt: now - retention - 1 });
    reconcileSandboxProcesses(db, [], now);
    expect(readSandboxProcess(db, 'expired-1')).toBeNull();

    // A second reconciliation inside the interval leaves terminal rows untouched.
    addProcess({ pid: 'expired-3', status: 'exited', endedAt: now - retention - 1 });
    addProcess({ pid: 'expired-4', status: 'lost', endedAt: now - retention - 1 });
    reconcileSandboxProcesses(db, [], now + 1_000);
    expect(readSandboxProcess(db, 'expired-3')).not.toBeNull();
    expect(readSandboxProcess(db, 'expired-4')).not.toBeNull();

    // Once the interval elapses, reconciliation prunes again.
    reconcileSandboxProcesses(db, [], now + expires);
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

describe('sandbox process narrow hot-path reads', () => {
  it('queries workspace_spec once during start and projects start reads without argv_json', async () => {
    const { db, statements } = await sqliteFixture();
    const h = createExecHarness({ db });
    statements.length = 0;

    const result = await h.processes.start({
      processId: 'p-narrow-start',
      argv: ['echo', 'hello'],
      timeoutMs: 60_000,
    });

    expect(result).toEqual({ ok: true, processId: 'p-narrow-start', replayed: false });
    const selects = statements.filter(statement => /^\s*select\b/i.test(statement.sql));
    expect(
      selects.filter(statement => /from\s+"?workspace_spec"?\b/i.test(statement.sql))
    ).toHaveLength(1);
    for (const statement of selects) expect(statement.sql).not.toMatch(/argv_json/i);

    const stored = readSandboxProcess(db, 'p-narrow-start');
    expect(stored?.argv).toEqual(['echo', 'hello']);
    expect(stored?.status).toBe('running');
  });

  it('classifies and records starts without reading or re-parsing argv_json', async () => {
    const { db, statements } = await sqliteFixture();
    const startedAt = 1_000;
    const created = recordSandboxProcessStart(db, {
      pid: 'p-classify',
      argv: ['sleep', '60'],
      cwd: null,
      allocationGeneration: 'alloc-1',
      idempotencyKey: 'idem-1',
      requestSha256: 'sha-1',
      startedAt,
    });
    expect(created.record.argv).toEqual(['sleep', '60']);
    statements.length = 0;

    const replayed = classifySandboxProcessStart(db, {
      pid: 'p-classify',
      idempotencyKey: 'idem-1',
      requestSha256: 'sha-1',
      startedAt: startedAt + 1,
    });
    expect(replayed).toEqual({
      kind: 'replayed',
      record: {
        pid: 'p-classify',
        idempotencyKey: 'idem-1',
        requestSha256: 'sha-1',
        status: 'starting',
      },
    });
    if (replayed?.kind !== 'replayed') throw new Error('expected replay classification');
    expect(replayed.record).not.toHaveProperty('argv');
    for (const statement of statements) {
      if (/^\s*select\b/i.test(statement.sql)) expect(statement.sql).not.toMatch(/argv_json/i);
    }

    const conflict = classifySandboxProcessStart(db, {
      pid: 'p-classify',
      idempotencyKey: 'idem-1',
      requestSha256: 'sha-other',
      startedAt: startedAt + 1,
    });
    expect(conflict?.kind).toBe('conflict');
  });

  it('reads synchronous exec exit status once without argv_json projections', async () => {
    const { db, sqlite, statements } = await sqliteFixture();
    const h = createExecHarness({
      db,
      start: async (_frame, onWrapperReply) => {
        sqlite
          .prepare(`UPDATE sandbox_processes SET status = 'exited', exit_code = 3 WHERE pid = ?`)
          .run('p-sync-exit');
        onWrapperReply?.();
        return { ok: true as const, result: { processId: 'p-sync-exit' } };
      },
    });
    statements.length = 0;

    const result = await h.processes.exec({
      processId: 'p-sync-exit',
      argv: ['echo'],
      timeoutMs: 60_000,
    });

    expect(result).toMatchObject({
      ok: true,
      processId: 'p-sync-exit',
      exitCode: 3,
      signal: null,
      timedOut: false,
      truncated: false,
    });
    const selects = statements.filter(statement => /^\s*select\b/i.test(statement.sql));
    for (const statement of selects) expect(statement.sql).not.toMatch(/argv_json/i);
    const statusReads = selects.filter(statement => /last_seq/i.test(statement.sql));
    expect(statusReads).toHaveLength(1);
  });

  it('reads exec exit status at most twice for asynchronous exits and preserves terminal fields', async () => {
    const { db, sqlite, statements } = await sqliteFixture();
    const h = createExecHarness({ db });
    statements.length = 0;
    const execution = observeExec(
      h.processes.exec({ processId: 'p-async-exit', argv: ['echo'], timeoutMs: 60_000 })
    );
    const readStatus = () => {
      const statusRow = sqlite
        .prepare(`SELECT status FROM sandbox_processes WHERE pid = ?`)
        .get('p-async-exit') as { status?: string } | undefined;
      return statusRow?.status;
    };
    await waitFor(
      () => readStatus() === 'running' && creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    recordSandboxProcessExit(db, {
      pid: 'p-async-exit',
      exitCode: 7,
      signal: 'TERM',
      timedOut: true,
      error: 'sync_exit',
      endedAt: Date.now(),
    });
    h.processes.acceptExit(exitFrame('p-async-exit'));

    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: true,
      processId: 'p-async-exit',
      exitCode: 7,
      signal: 'TERM',
      timedOut: true,
      truncated: false,
      exitError: 'sync_exit',
    });
    const selects = statements.filter(statement => /^\s*select\b/i.test(statement.sql));
    for (const statement of selects) expect(statement.sql).not.toMatch(/argv_json/i);
    const statusReads = selects.filter(statement => /last_seq/i.test(statement.sql));
    expect(statusReads.length).toBeLessThanOrEqual(2);
  });

  it('bounds and orders the process list without selecting argv_json', async () => {
    const { db, statements, addProcess } = await sqliteFixture();
    addProcess({ pid: 'live-starting', status: 'starting', startedAt: 10 });
    addProcess({ pid: 'live-running', status: 'running', startedAt: 20 });
    for (let index = 0; index < 250; index += 1) {
      addProcess({
        pid: `term-${index}`,
        status: 'exited',
        startedAt: 100 + index,
        endedAt: 100 + index,
      });
    }
    const processes = new WorkspaceProcesses({} as never, db, {} as never);
    statements.length = 0;

    const listed = processes.list();

    const listSelect = statements.find(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(listSelect).toBeDefined();
    expect(listSelect!.sql).not.toMatch(/argv_json/i);
    expect(listSelect!.sql).toMatch(/order by/i);
    expect(listSelect!.sql).toMatch(/limit/i);
    expect(
      /limit\s+(?:200)\b/i.test(listSelect!.sql) ||
        listSelect!.params.some(param => typeof param === 'number' && param >= 64)
    ).toBe(true);

    expect(listed.length).toBeLessThanOrEqual(200);
    for (const record of listed) expect(record).not.toHaveProperty('argv');
    expect(listed.map(record => record.pid)).toContain('live-starting');
    expect(listed.map(record => record.pid)).toContain('live-running');
    expect(listed.map(record => record.pid)).not.toContain('term-0');
    expect(listed.map(record => record.pid)).toContain('term-249');
    for (let index = 1; index < listed.length; index += 1) {
      expect(listed[index]!.startedAt ?? 0).toBeGreaterThanOrEqual(
        listed[index - 1]!.startedAt ?? 0
      );
    }
  });

  it('lists bounded indexed live and terminal probes as the public summary projection', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    addProcess({ pid: 'live-starting', status: 'starting', startedAt: 10 });
    addProcess({ pid: 'live-running', status: 'running', startedAt: 20 });
    for (let index = 0; index < 150; index += 1) {
      addProcess({
        pid: `exited-${index}`,
        status: 'exited',
        startedAt: 100 + index,
        endedAt: 1_000 + index,
      });
    }
    for (let index = 0; index < 100; index += 1) {
      addProcess({
        pid: `lost-${index}`,
        status: 'lost',
        startedAt: 500 + index,
        endedAt: 5_000 + index,
      });
    }
    const processes = new WorkspaceProcesses({} as never, db, {} as never);
    statements.length = 0;

    const listed = processes.list();

    const selects = statements.filter(
      statement => /^\s*select\b/i.test(statement.sql) && /sandbox_processes/i.test(statement.sql)
    );
    expect(selects).toHaveLength(4);
    expect(selects.some(statement => statement.params.includes('exited'))).toBe(true);
    expect(selects.some(statement => statement.params.includes('lost'))).toBe(true);
    for (const statement of selects) {
      expect(statement.sql).not.toMatch(/argv_json/i);
      expect(statement.sql).toMatch(/order by/i);
      expect(statement.sql).toMatch(/limit/i);
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${statement.sql}`)
        .all(...(statement.params as SQLInputValue[]));
      const details = plan.map(row => {
        const detail = (row as { detail?: unknown }).detail;
        return typeof detail === 'string' ? detail : '';
      });
      expect(details.some(detail => detail.includes('sandbox_processes_status_ended_at_idx'))).toBe(
        true
      );
      expect(details.some(detail => /^SCAN sandbox_processes\b/i.test(detail))).toBe(false);
      expect(details.some(detail => /TEMP B-TREE/i.test(detail))).toBe(false);
    }

    expect(listed.length).toBeLessThanOrEqual(200);
    expect(listed.map(record => record.pid)).toEqual(
      expect.arrayContaining(['live-starting', 'live-running', 'lost-99', 'exited-149'])
    );
    expect(listed.map(record => record.pid)).not.toContain('exited-0');
    expect(Object.keys(listed[0]!).sort()).toEqual([
      'endedAt',
      'exitCode',
      'pid',
      'signal',
      'startedAt',
      'status',
    ]);
    for (let index = 1; index < listed.length; index += 1) {
      expect(listed[index]!.startedAt ?? 0).toBeGreaterThanOrEqual(
        listed[index - 1]!.startedAt ?? 0
      );
    }

    const full = listSandboxProcesses(db);
    expect(full.find(record => record.pid === 'live-running')).toMatchObject({
      pid: 'live-running',
      status: 'running',
      lastSeq: 0,
    });
    expect(full[0]).toHaveProperty('idempotencyKey');
    expect(full[0]).toHaveProperty('pendingSignal');
  });

  it('validates signals with a narrow process read without selecting argv_json', async () => {
    const { db, statements, addProcess } = await sqliteFixture();
    addProcess({
      pid: 'signal-target',
      status: 'running',
      allocationGeneration: 'alloc-1',
      startedAt: 1,
    });
    const state = connectedState();
    const socket = { readyState: WebSocket.OPEN } as unknown as WebSocket;
    const owners = {
      allocation: { read: async () => state },
      wrapper: {
        bound: () => socket,
        send: () => true,
      },
      stop: { inFlight: () => false },
      prepare: { ready: () => true },
      io: { request: async () => ({ ok: true as const, result: null }) },
      workspace: { networkSecretGrants: () => undefined },
    };
    const platform = {
      sandboxId: 'sbx-test',
      enqueue: async <T>(task: () => Promise<T>): Promise<T> => await task(),
      reschedule: async () => {},
    };
    const processes = new WorkspaceProcesses(platform as never, db, owners as never);
    statements.length = 0;

    const result = await processes.signal({ processId: 'signal-target', signal: 'TERM' });

    expect(result).toEqual({ ok: true });
    const selects = statements.filter(statement => /^\s*select\b/i.test(statement.sql));
    for (const statement of selects) expect(statement.sql).not.toMatch(/argv_json/i);
    expect(
      selects.some(
        statement =>
          /sandbox_processes/i.test(statement.sql) &&
          /allocation_generation/i.test(statement.sql) &&
          !/argv_json/i.test(statement.sql)
      )
    ).toBe(true);
  });
});

describe('sandbox process output sequence coalescing', () => {
  const outputFrame = (pid: string, seq: number) =>
    JSON.stringify({
      type: 'sandbox.process.output',
      processId: pid,
      seq,
      stream: 'stdout',
      data: Buffer.from('x').toString('base64'),
    });

  const frameOwners = {
    io: { acceptData: () => {} },
    processes: { acceptOutput: () => {} },
  };

  it('coalesces output frames into one high-water write and flushes on reads and exit', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    addProcess({
      pid: 'p-stream',
      status: 'running',
      allocationGeneration: 'alloc-1',
      startedAt: 1,
    });
    statements.length = 0;

    for (const seq of [0, 1, 2]) {
      expect(handleSandboxDataFrame(db, frameOwners as never, outputFrame('p-stream', seq))).toBe(
        true
      );
    }
    expect(statements.filter(statement => /^\s*update\b/i.test(statement.sql))).toHaveLength(0);
    expect(
      (
        sqlite.prepare('SELECT last_seq FROM sandbox_processes WHERE pid = ?').get('p-stream') as {
          last_seq: number;
        }
      ).last_seq
    ).toBe(0);

    // Out-of-order and lower sequences never lower the pending high-water mark.
    for (const seq of [6, 3, 5]) {
      handleSandboxDataFrame(db, frameOwners as never, outputFrame('p-stream', seq));
    }
    expect(statements.filter(statement => /^\s*update\b/i.test(statement.sql))).toHaveLength(0);

    const status = readSandboxProcessStatus(db, 'p-stream');
    expect(status?.lastSeq).toBe(7);
    const updates = statements.filter(statement => /^\s*update\b/i.test(statement.sql));
    expect(updates).toHaveLength(1);
    expect(updates[0]!.sql).toMatch(/last_seq/i);

    handleSandboxDataFrame(db, frameOwners as never, outputFrame('p-stream', 9));
    const exited = recordSandboxProcessExit(db, {
      pid: 'p-stream',
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: 2_000,
    });
    expect(exited).toMatchObject({ status: 'exited', lastSeq: 10 });
    expect(readSandboxProcessStatus(db, 'p-stream')).toMatchObject({
      status: 'exited',
      lastSeq: 10,
    });
  });

  it('shares pending output across database wrappers over the same storage', async () => {
    const { db, storage, addProcess } = await sqliteFixture();
    addProcess({ pid: 'p-wrapper', status: 'running', startedAt: 1 });
    recordSandboxProcessOutput(db, { pid: 'p-wrapper', seq: 4 });
    const otherDb = drizzle(storage);
    expect(readSandboxProcessStatus(otherDb, 'p-wrapper')?.lastSeq).toBe(5);
    expect(flushSandboxProcessOutputs(db)).toBe(true);
  });

  it('flushes pending output on the bounded interval', async () => {
    const { db, statements, addProcess } = await sqliteFixture();
    addProcess({ pid: 'p-interval', status: 'running', startedAt: 1 });
    statements.length = 0;
    try {
      vi.useFakeTimers();
      recordSandboxProcessOutput(db, { pid: 'p-interval', seq: 2 });
      let flushed = false;
      const pending = waitForSandboxProcessOutputFlush(db).then(() => {
        flushed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(flushed).toBe(false);
      expect(statements.filter(statement => /^\s*update\b/i.test(statement.sql))).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(100);
      await pending;
      expect(flushed).toBe(true);
      const updates = statements.filter(statement => /^\s*update\b/i.test(statement.sql));
      expect(updates).toHaveLength(1);
      expect(readSandboxProcessStatus(db, 'p-interval')?.lastSeq).toBe(3);
    } finally {
      vi.useRealTimers();
      flushSandboxProcessOutputs(db);
    }
  });

  it('flushes rather than drops at pending capacity and retains pending work on write failure', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    for (let index = 0; index < 70; index += 1) {
      addProcess({ pid: `p-cap-${index}`, status: 'running', startedAt: index + 1 });
    }
    statements.length = 0;

    for (let index = 0; index < 70; index += 1) {
      recordSandboxProcessOutput(db, { pid: `p-cap-${index}`, seq: 7 });
    }
    const updatesDuringEnqueue = statements.filter(statement =>
      /^\s*update\b/i.test(statement.sql)
    );
    expect(updatesDuringEnqueue.length).toBeGreaterThan(0);
    expect(updatesDuringEnqueue.length).toBeLessThan(70);
    expect(flushSandboxProcessOutputs(db)).toBe(true);
    for (let index = 0; index < 70; index += 1) {
      const row = sqlite
        .prepare('SELECT last_seq FROM sandbox_processes WHERE pid = ?')
        .get(`p-cap-${index}`) as { last_seq: number };
      expect(row.last_seq).toBe(8);
    }

    addProcess({ pid: 'p-fail', status: 'running', startedAt: 100 });
    sqlite.exec(
      `CREATE TRIGGER fail_output_seq BEFORE UPDATE OF last_seq ON sandbox_processes WHEN NEW.pid = 'p-fail' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`
    );
    recordSandboxProcessOutput(db, { pid: 'p-fail', seq: 4 });
    expect(flushSandboxProcessOutputs(db)).toBe(false);
    expect(
      (
        sqlite.prepare('SELECT last_seq FROM sandbox_processes WHERE pid = ?').get('p-fail') as {
          last_seq: number;
        }
      ).last_seq
    ).toBe(0);
    sqlite.exec('DROP TRIGGER fail_output_seq');
    expect(flushSandboxProcessOutputs(db)).toBe(true);
    expect(
      (
        sqlite.prepare('SELECT last_seq FROM sandbox_processes WHERE pid = ?').get('p-fail') as {
          last_seq: number;
        }
      ).last_seq
    ).toBe(5);
  });

  it('bounds pending work and backs off retries when output flushes keep failing', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    for (let index = 0; index < 70; index += 1) {
      addProcess({ pid: `p-stuck-${index}`, status: 'running', startedAt: index + 1 });
    }
    sqlite.exec(
      `CREATE TRIGGER fail_all_output_seq BEFORE UPDATE OF last_seq ON sandbox_processes WHEN NEW.last_seq > 0 BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`
    );
    statements.length = 0;
    try {
      vi.useFakeTimers();
      for (let index = 0; index < 70; index += 1) {
        recordSandboxProcessOutput(db, { pid: `p-stuck-${index}`, seq: 7 });
      }
      statements.length = 0;
      // The retry timer has not fired yet, so capacity overflow was dropped
      // instead of repeating a full failing flush for every new pid.
      expect(
        statements.filter(statement => /^\s*update\b/i.test(statement.sql)).length
      ).toBeLessThanOrEqual(64);
      await vi.advanceTimersByTimeAsync(100);
      const firstRetry = statements.filter(statement => /^\s*update\b/i.test(statement.sql));
      expect(firstRetry.length).toBeGreaterThan(0);
      statements.length = 0;
      await vi.advanceTimersByTimeAsync(100);
      // Failed flushes back off instead of retrying every interval.
      expect(statements.filter(statement => /^\s*update\b/i.test(statement.sql))).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(300);
      expect(
        statements.filter(statement => /^\s*update\b/i.test(statement.sql)).length
      ).toBeGreaterThan(0);
    } finally {
      sqlite.exec('DROP TRIGGER IF EXISTS fail_all_output_seq');
      vi.useRealTimers();
      flushSandboxProcessOutputs(db);
    }
    const persisted = sqlite
      .prepare('SELECT COUNT(*) AS count FROM sandbox_processes WHERE last_seq > 0')
      .get() as { count: number };
    expect(persisted.count).toBe(64);
  });

  it('keeps the output flush waiter pending across failed flushes until pending marks persist', async () => {
    const { db, sqlite, addProcess } = await sqliteFixture();
    addProcess({ pid: 'p-waiter-fail', status: 'running', startedAt: 1 });
    sqlite.exec(
      `CREATE TRIGGER fail_waiter_seq BEFORE UPDATE OF last_seq ON sandbox_processes WHEN NEW.pid = 'p-waiter-fail' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`
    );
    try {
      vi.useFakeTimers();
      recordSandboxProcessOutput(db, { pid: 'p-waiter-fail', seq: 4 });
      let settled = false;
      const pending = waitForSandboxProcessOutputFlush(db).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(settled).toBe(false);
      expect(flushSandboxProcessOutputs(db)).toBe(false);
      expect(settled).toBe(false);
      sqlite.exec('DROP TRIGGER fail_waiter_seq');
      expect(flushSandboxProcessOutputs(db)).toBe(true);
      await pending;
      expect(settled).toBe(true);
      expect(readSandboxProcessStatus(db, 'p-waiter-fail')?.lastSeq).toBe(5);
    } finally {
      sqlite.exec('DROP TRIGGER IF EXISTS fail_waiter_seq');
      vi.useRealTimers();
      flushSandboxProcessOutputs(db);
    }
  });

  it('flushes before abandonment and reconciliation and invalidates deleted or reused processes', async () => {
    const { db, sqlite, statements, addProcess } = await sqliteFixture();
    addProcess({
      pid: 'p-abandon',
      status: 'running',
      allocationGeneration: 'alloc-1',
      startedAt: 1,
    });
    recordSandboxProcessOutput(db, { pid: 'p-abandon', seq: 3 });
    statements.length = 0;
    expect(abandonSandboxProcesses(db, 5_000)).toContain('p-abandon');
    expect(readSandboxProcessStatus(db, 'p-abandon')).toMatchObject({
      status: 'lost',
      lastSeq: 4,
    });
    const abandonWrites = statements.filter(statement => /^\s*update\b/i.test(statement.sql));
    expect(abandonWrites.some(statement => /last_seq/i.test(statement.sql))).toBe(true);
    expect(abandonWrites.some(statement => /status/i.test(statement.sql))).toBe(true);

    addProcess({
      pid: 'p-reconcile',
      status: 'running',
      allocationGeneration: 'alloc-1',
      startedAt: 2,
    });
    recordSandboxProcessOutput(db, { pid: 'p-reconcile', seq: 4 });
    reconcileSandboxProcesses(db, [], 6_000, 'alloc-1');
    expect(readSandboxProcessStatus(db, 'p-reconcile')).toMatchObject({
      status: 'lost',
      lastSeq: 5,
    });

    addProcess({ pid: 'p-reuse', status: 'starting', startedAt: 3 });
    recordSandboxProcessOutput(db, { pid: 'p-reuse', seq: 9 });
    deleteSandboxProcess(db, 'p-reuse');
    recordSandboxProcessStart(db, {
      pid: 'p-reuse',
      argv: ['echo'],
      cwd: null,
      allocationGeneration: 'alloc-1',
      idempotencyKey: null,
      requestSha256: null,
      startedAt: 4,
    });
    statements.length = 0;
    expect(
      (
        sqlite.prepare('SELECT last_seq FROM sandbox_processes WHERE pid = ?').get('p-reuse') as {
          last_seq: number;
        }
      ).last_seq
    ).toBe(0);
    expect(readSandboxProcessStatus(db, 'p-reuse')?.lastSeq).toBe(0);
    expect(statements.filter(statement => /^\s*update\b/i.test(statement.sql))).toHaveLength(0);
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

type ExecResult = Awaited<ReturnType<WorkspaceProcesses['exec']>>;
type ProcessInventory = Array<{ processId: string; status: 'running' | 'exited' }>;
type SentFrame = { type: string; processId?: string; bytes?: number; [key: string]: unknown };

function connectedState(now = Date.now()): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: 'alloc-1',
    connectionId: 'conn-1',
    providerRef: 'provider-ref-1',
    wrapperId: 'wrapper-1',
    lastFrameAt: now,
    lastActivityAt: now,
  };
}

function createExecHarness(options: {
  db: SandboxProcessDatabase;
  state?: AllocationState;
  start?: (
    frame: { processId: string },
    onWrapperReply?: () => void
  ) => Promise<ControlPlaneControlResult>;
  onAllocationRead?: (readIndex: number) => void;
}) {
  const state = options.state ?? connectedState();
  const sent: SentFrame[] = [];
  const socket = { readyState: WebSocket.OPEN } as unknown as WebSocket;
  const startCalls: Array<{ processId?: string }> = [];
  let allocationReads = 0;
  const owners = {
    allocation: {
      read: async () => {
        allocationReads += 1;
        options.onAllocationRead?.(allocationReads);
        return state;
      },
    },
    wrapper: {
      bound: (_state: AllocationState) => socket,
      send: (_socket: WebSocket, frame: unknown) => {
        sent.push(frame as SentFrame);
        return true;
      },
    },
    stop: { inFlight: () => false },
    prepare: { ready: () => true },
    io: {
      request: async (
        frame: { processId?: string },
        _timeoutMs?: number,
        onWrapperReply?: () => void
      ): Promise<ControlPlaneControlResult> => {
        startCalls.push(frame);
        if (options.start !== undefined)
          return options.start(frame as { processId: string }, onWrapperReply);
        onWrapperReply?.();
        return { ok: true, result: { processId: frame.processId } };
      },
    },
    workspace: { networkSecretGrants: () => undefined },
  };
  const platform = {
    sandboxId: 'sbx-test',
    enqueue: async <T>(task: () => Promise<T>): Promise<T> => await task(),
    reschedule: async () => {},
  };
  const processes = new WorkspaceProcesses(platform as never, options.db, owners as never);
  return { processes, owners, platform, state, sent, socket, startCalls };
}

function observeExec(promise: Promise<ExecResult>) {
  let settled = false;
  const tracked = promise.then(result => {
    settled = true;
    return result;
  });
  return { promise: tracked, isSettled: () => settled };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error(message);
}

function creditFrames(sent: SentFrame[]): SentFrame[] {
  return sent.filter(frame => frame.type === 'sandbox.process.credit');
}

function execCollectorCount(processes: WorkspaceProcesses): number {
  const output = (processes as unknown as { execOutput: Map<string, Set<unknown>> }).execOutput;
  let count = 0;
  for (const collectors of output.values()) count += collectors.size;
  return count;
}

async function deliverHeartbeat(
  db: SandboxProcessDatabase,
  processes: WorkspaceProcesses,
  state: AllocationState,
  inventory: ProcessInventory
): Promise<void> {
  const ws = { readyState: WebSocket.OPEN } as unknown as WebSocket;
  const platform = {
    sandboxId: 'sbx-test',
    env: () => ({}),
    timers: () => ({
      sandbox: { providerStopAttemptMs: 1_000 },
      wrapper: { heartbeatAckTimeoutMs: 1_000 },
    }),
    dispatch: async () => state,
    reschedule: async () => {},
    waitUntil: () => {},
    enqueue: async <T>(task: () => Promise<T>): Promise<T> => await task(),
  };
  const owners = {
    allocation: { read: async () => state },
    wrapper: {
      attachment: () => ({
        allocationId: state.allocationId,
        connectionId: state.connectionId,
        wrapperId: state.wrapperId,
        billingCheckedAt: Date.now(),
      }),
      send: () => true,
      write: () => {},
    },
    processes,
    snapshots: { fence: () => {} },
    workspace: { idleTimeoutMs: () => 600_000 },
  };
  await handleWrapperFrame(
    platform as never,
    {} as never,
    db,
    owners as never,
    ws,
    JSON.stringify({
      type: 'heartbeat',
      active: false,
      degraded: false,
      processes: inventory,
    })
  );
}

async function deliverHello(
  db: SandboxProcessDatabase,
  processes: WorkspaceProcesses,
  state: AllocationState,
  inventory: ProcessInventory
): Promise<void> {
  const values = new Map<string, unknown>();
  const storage = {
    kv: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      put: (key: string, value: unknown) => values.set(key, value),
      delete: (key: string) => values.delete(key),
    },
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => {
      values.set(key, value);
    },
  };
  const ws = { readyState: WebSocket.OPEN } as unknown as WebSocket;
  const credential = 'test-credential';
  const adapter = {};
  const provider = {
    adapter: () => adapter,
    kind: () => 'cloudflare-containers' as const,
    pin: () => ({ allocationName: 'sbx-test' }),
    durable: () => false,
  };
  const owners = {
    allocation: { read: async () => state },
    provider,
    wrapper: {
      attachment: () => ({ credential }),
      accepts: async () => 'accepted' as const,
      bind: () => state.connectionId ?? 'conn-1',
      send: () => true,
      expireUnbound: () => {},
    },
    processes,
    pending: { keepUploadsOn: () => {}, disconnect: () => {} },
    snapshots: { fence: () => {} },
    workspace: { idleTimeoutMs: () => 600_000 },
  };
  const platform = {
    sandboxId: 'sbx-test',
    env: () => ({}),
    timers: () => ({
      sandbox: { providerStopAttemptMs: 1_000 },
      wrapper: { wrapperHelloMs: 30_000 },
    }),
    dispatch: async () => state,
    reschedule: async () => {},
    waitUntil: () => {},
    enqueue: async <T>(task: () => Promise<T>): Promise<T> => await task(),
  };
  const frame = {
    type: 'hello' as const,
    wrapperId: 'wrapper-1',
    allocationId: state.allocationId,
    protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    sandboxV1: true as const,
    processes: inventory,
  };
  await finishWrapperHello(
    platform as never,
    storage as never,
    db,
    owners as never,
    ws,
    {
      frame,
      provider: adapter,
      providerRef: state.providerRef,
      connectionId: state.connectionId,
      credential,
      deadlineAt: undefined,
    } as never,
    { kind: 'bind' }
  );
}

function exitFrame(processId: string, droppedBytes?: number) {
  return {
    type: 'sandbox.process.exit' as const,
    processId,
    exitCode: 0,
    ...(droppedBytes === undefined ? {} : { droppedBytes }),
  };
}

describe('WorkspaceProcesses.exec fault-injection resilience', () => {
  beforeEach(() => {
    // The wrapper stub is local and deterministic: only the wait deadline is faked, so a lost
    // notification fails fast instead of waiting out timeoutMs + 5_000.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['heartbeat', 'lost'],
    ['heartbeat', 'exited'],
    ['hello', 'lost'],
    ['hello', 'exited'],
  ] as const)(
    'settles a waiting exec when %s inventory reports it %s without an exit frame',
    async (source, outcome) => {
      const { db } = await sqliteFixture();
      const h = createExecHarness({ db });
      const processId = `p-${source}-${outcome}`;
      const execution = observeExec(
        h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
      );
      await waitFor(
        () =>
          readSandboxProcess(db, processId)?.status === 'running' &&
          creditFrames(h.sent).length === 1,
        'exec did not start'
      );

      const inventory: ProcessInventory =
        outcome === 'lost' ? [] : [{ processId, status: 'exited' }];
      if (source === 'heartbeat') await deliverHeartbeat(db, h.processes, h.state, inventory);
      else await deliverHello(db, h.processes, h.state, inventory);

      await waitFor(
        () => execution.isSettled(),
        `${source} reconciliation left the exec waiter hanging`
      );
      const result = await execution.promise;
      expect(result.processId).toBe(processId);
      expect(result.ok).toBe(outcome === 'exited');
      if (outcome === 'lost') {
        expect(result.error).toMatchObject({ code: 'terminal_result_missing', retryable: true });
      } else {
        expect(result.exitCode).toBeNull();
      }
    }
  );

  it('reports an exitless inventory settlement at the output credit limit as truncated', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-exitless-full';
    const execution = observeExec(
      h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    const chunkBytes = SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES;
    const chunk = Buffer.alloc(chunkBytes, 'a').toString('base64');
    for (let seq = 0; seq < (1024 * 1024) / chunkBytes; seq += 1) {
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId,
        seq,
        stream: 'stdout',
        data: chunk,
      });
    }

    await deliverHeartbeat(db, h.processes, h.state, [{ processId, status: 'exited' }]);
    await waitFor(
      () => execution.isSettled(),
      'exitless inventory settlement left the exec waiter hanging'
    );
    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: true,
      processId,
      exitCode: null,
      truncated: true,
    });
    expect(result.stdout.length).toBe(1024 * 1024);
    expect(execCollectorCount(h.processes)).toBe(0);
  });

  it('reports an exitless inventory settlement below the output credit limit as truncated', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-exitless-withheld';
    const execution = observeExec(
      h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    const chunkBytes = SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES;
    const chunk = Buffer.alloc(chunkBytes, 'a').toString('base64');
    const sentChunks = (1024 * 1024) / chunkBytes - 1;
    for (let seq = 0; seq < sentChunks; seq += 1) {
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId,
        seq,
        stream: 'stdout',
        data: chunk,
      });
    }

    await deliverHeartbeat(db, h.processes, h.state, [{ processId, status: 'exited' }]);
    await waitFor(
      () => execution.isSettled(),
      'exitless inventory settlement left the exec waiter hanging'
    );
    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: true,
      processId,
      exitCode: null,
      truncated: true,
    });
    expect(result.stdout.length).toBe(sentChunks * chunkBytes);
    expect(execCollectorCount(h.processes)).toBe(0);
  });

  it('reports an exitless inventory settlement after one byte of stderr as truncated', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-exitless-stderr-byte';
    const execution = observeExec(
      h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    h.processes.acceptOutput({
      type: 'sandbox.process.output',
      processId,
      seq: 0,
      stream: 'stderr',
      data: Buffer.from('x').toString('base64'),
    });

    await deliverHeartbeat(db, h.processes, h.state, [{ processId, status: 'exited' }]);
    await waitFor(
      () => execution.isSettled(),
      'exitless inventory settlement left the exec waiter hanging'
    );
    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: true,
      processId,
      exitCode: null,
      stdout: '',
      stderr: 'x',
      truncated: true,
    });
    expect(execCollectorCount(h.processes)).toBe(0);
  });

  it('does not report an exitless inventory settlement without output as truncated', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-exitless-empty';
    const execution = observeExec(
      h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    await deliverHeartbeat(db, h.processes, h.state, [{ processId, status: 'exited' }]);
    await waitFor(
      () => execution.isSettled(),
      'exitless inventory settlement left the exec waiter hanging'
    );
    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: true,
      processId,
      exitCode: null,
      truncated: false,
    });
    expect(result.stdout).toBe('');
    expect(execCollectorCount(h.processes)).toBe(0);
  });

  it('does not report an exit frame at the output credit limit as truncated', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-exit-metadata-full';
    const execution = observeExec(
      h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    const chunkBytes = SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES;
    const chunk = Buffer.alloc(chunkBytes, 'a').toString('base64');
    for (let seq = 0; seq < (1024 * 1024) / chunkBytes; seq += 1) {
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId,
        seq,
        stream: 'stdout',
        data: chunk,
      });
    }
    recordSandboxProcessExit(db, {
      pid: processId,
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: Date.now(),
    });
    h.processes.acceptExit(exitFrame(processId));

    await waitFor(() => execution.isSettled(), 'exec did not settle');
    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: true,
      processId,
      exitCode: 0,
      truncated: false,
    });
    expect(result.stdout.length).toBe(1024 * 1024);
    expect(execCollectorCount(h.processes)).toBe(0);
  });

  it('settles a truncated output stream when heartbeat reconciliation marks the process lost', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const execution = observeExec(
      h.processes.exec({ processId: 'p-truncated', argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, 'p-truncated')?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    const partial = Buffer.from('partial output').toString('base64');
    h.processes.acceptOutput({
      type: 'sandbox.process.output',
      processId: 'p-truncated',
      seq: 0,
      stream: 'stdout',
      data: partial,
    });
    expect(creditFrames(h.sent)).toHaveLength(1);

    await deliverHeartbeat(db, h.processes, h.state, []);

    await waitFor(() => execution.isSettled(), 'truncated stream left the exec waiter hanging');
    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: false,
      processId: 'p-truncated',
      stdout: 'partial output',
      error: { code: 'terminal_result_missing' },
    });
  });

  it('settles a waiting exec only after stop or teardown abandonment commits', async () => {
    const { db, storage } = await sqliteFixture();
    const h = createExecHarness({ db });
    const execution = observeExec(
      h.processes.exec({ processId: 'p-abandoned', argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, 'p-abandoned')?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    expect(() =>
      storage.transactionSync(() => {
        abandonSandboxProcesses(db);
        throw new Error('injected rollback');
      })
    ).toThrow('injected rollback');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(readSandboxProcess(db, 'p-abandoned')?.status).toBe('running');
    expect(execution.isSettled()).toBe(false);

    const abandoned = storage.transactionSync(() => abandonSandboxProcesses(db));
    expect(abandoned).toEqual(['p-abandoned']);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(execution.isSettled()).toBe(false);

    h.processes.settleProcesses(abandoned);
    await waitFor(
      () => execution.isSettled(),
      'committed abandonment left the exec waiter hanging'
    );
    expect(await execution.promise).toMatchObject({
      ok: false,
      processId: 'p-abandoned',
      error: { code: 'terminal_result_missing' },
    });
  });

  it.each([
    ['server-pid', 'client-alias'],
    ['same-pid', 'same-pid'],
  ] as const)(
    'tracks the started process id for a replay from input %s to %s',
    async (serverPid, inputPid) => {
      const { db, addProcess } = await sqliteFixture();
      addProcess({
        pid: serverPid,
        status: 'running',
        allocationGeneration: 'alloc-1',
        idempotencyKey: 'idem-replay',
        requestSha256: 'sha-replay',
        updatedAt: Date.now(),
      });
      const h = createExecHarness({ db });
      const execution = observeExec(
        h.processes.exec({
          processId: inputPid,
          argv: ['echo'],
          idempotencyKey: 'idem-replay',
          requestSha256: 'sha-replay',
          timeoutMs: 60_000,
        })
      );
      await waitFor(
        () =>
          creditFrames(h.sent).some(
            frame => frame.type === 'sandbox.process.credit' && frame.processId === serverPid
          ),
        'replayed exec did not credit the started process'
      );

      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId: serverPid,
        seq: 0,
        stream: 'stdout',
        data: Buffer.from('replayed').toString('base64'),
      });
      recordSandboxProcessExit(db, {
        pid: serverPid,
        exitCode: 0,
        signal: null,
        timedOut: false,
        error: null,
        endedAt: Date.now(),
      });
      h.processes.acceptExit(exitFrame(serverPid));

      await waitFor(
        () => execution.isSettled(),
        'replayed exec did not settle from the started process id'
      );
      expect(await execution.promise).toMatchObject({
        ok: true,
        processId: serverPid,
        exitCode: 0,
        stdout: 'replayed',
        truncated: true,
      });
      expect(h.startCalls).toHaveLength(0);
    }
  );

  it.each(['exit', 'lost'] as const)(
    'ignores alias output after replay rekeying and cleans up the rekeyed collector after %s',
    async outcome => {
      const { db, addProcess } = await sqliteFixture();
      const serverPid = 'p-rekeyed';
      const aliasPid = 'p-rekey-alias';
      const idempotencyKey = 'idem-rekey-cleanup';
      const requestSha256 = 'sha-rekey-cleanup';
      addProcess({
        pid: serverPid,
        status: 'running',
        allocationGeneration: 'alloc-1',
        idempotencyKey,
        requestSha256,
        updatedAt: Date.now(),
      });
      const h = createExecHarness({ db });
      const execution = observeExec(
        h.processes.exec({
          processId: aliasPid,
          argv: ['echo'],
          idempotencyKey,
          requestSha256,
          timeoutMs: 60_000,
        })
      );
      await waitFor(
        () =>
          creditFrames(h.sent).some(
            frame => frame.type === 'sandbox.process.credit' && frame.processId === serverPid
          ),
        'replayed exec did not credit the started process'
      );
      expect(h.startCalls).toHaveLength(0);

      const creditsAfterStart = creditFrames(h.sent).length;
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId: aliasPid,
        seq: 0,
        stream: 'stdout',
        data: Buffer.from('from-alias').toString('base64'),
      });
      expect(creditFrames(h.sent)).toHaveLength(creditsAfterStart);

      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId: serverPid,
        seq: 1,
        stream: 'stdout',
        data: Buffer.from('kept').toString('base64'),
      });
      expect(creditFrames(h.sent)).toHaveLength(creditsAfterStart);

      if (outcome === 'exit') {
        recordSandboxProcessExit(db, {
          pid: serverPid,
          exitCode: 0,
          signal: null,
          timedOut: false,
          error: null,
          endedAt: Date.now(),
        });
        h.processes.acceptExit(exitFrame(serverPid));
      } else {
        await deliverHeartbeat(db, h.processes, h.state, []);
      }

      await waitFor(() => execution.isSettled(), `replayed exec did not settle after ${outcome}`);
      const result = await execution.promise;
      if (outcome === 'exit') {
        expect(result).toMatchObject({
          ok: true,
          processId: serverPid,
          exitCode: 0,
          stdout: 'kept',
          stderr: '',
          truncated: true,
        });
      } else {
        expect(result).toMatchObject({
          ok: false,
          processId: serverPid,
          exitCode: null,
          stdout: 'kept',
          stderr: '',
          truncated: true,
          error: { code: 'terminal_result_missing', retryable: true },
        });
      }

      expect(execCollectorCount(h.processes)).toBe(0);
      for (const processId of [serverPid, aliasPid]) {
        h.processes.acceptOutput({
          type: 'sandbox.process.output',
          processId,
          seq: 2,
          stream: 'stdout',
          data: Buffer.from('stale').toString('base64'),
        });
      }
      expect(execCollectorCount(h.processes)).toBe(0);
    }
  );

  it('cleans up the rekeyed collector when credit fails after rekeying', async () => {
    const { db, addProcess } = await sqliteFixture();
    const serverPid = 'p-credit-error';
    const aliasPid = 'p-credit-alias';
    const idempotencyKey = 'idem-credit-error';
    const requestSha256 = 'sha-credit-error';
    addProcess({
      pid: serverPid,
      status: 'running',
      allocationGeneration: 'alloc-1',
      idempotencyKey,
      requestSha256,
      updatedAt: Date.now(),
    });
    const h = createExecHarness({
      db,
      onAllocationRead: readIndex => {
        if (readIndex === 2) throw new Error('injected send credit failure');
      },
    });

    await expect(
      h.processes.exec({
        processId: aliasPid,
        argv: ['echo'],
        idempotencyKey,
        requestSha256,
        timeoutMs: 60_000,
      })
    ).rejects.toThrow('injected send credit failure');
    expect(creditFrames(h.sent)).toHaveLength(0);
    expect(execCollectorCount(h.processes)).toBe(0);

    for (const processId of [serverPid, aliasPid]) {
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId,
        seq: 0,
        stream: 'stdout',
        data: Buffer.from('stale').toString('base64'),
      });
    }
    expect(execCollectorCount(h.processes)).toBe(0);
  });

  it('settles concurrent original and alias-replayed waiters when the process is marked lost', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-concurrent-lost';
    const aliasPid = 'p-concurrent-alias';
    const request = {
      argv: ['echo'],
      idempotencyKey: 'idem-concurrent-loss',
      requestSha256: 'sha-concurrent-loss',
      timeoutMs: 60_000,
    };
    const original = observeExec(h.processes.exec({ ...request, processId }));
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'original exec did not start'
    );

    h.processes.acceptOutput({
      type: 'sandbox.process.output',
      processId,
      seq: 0,
      stream: 'stdout',
      data: Buffer.from('early-').toString('base64'),
    });
    expect(creditFrames(h.sent)).toHaveLength(1);

    const replayed = observeExec(h.processes.exec({ ...request, processId: aliasPid }));
    await waitFor(
      () => creditFrames(h.sent).length === 2,
      'alias replay did not credit the started process'
    );
    expect(creditFrames(h.sent).map(frame => frame.processId)).toEqual([processId, processId]);

    h.processes.acceptOutput({
      type: 'sandbox.process.output',
      processId,
      seq: 1,
      stream: 'stdout',
      data: Buffer.from('shared').toString('base64'),
    });
    expect(creditFrames(h.sent)).toHaveLength(2);

    await deliverHeartbeat(db, h.processes, h.state, []);
    await waitFor(
      () => original.isSettled() && replayed.isSettled(),
      'lost process left a concurrent exec waiter hanging'
    );
    const [originalResult, replayedResult] = await Promise.all([
      original.promise,
      replayed.promise,
    ]);
    expect(originalResult).toMatchObject({
      ok: false,
      processId,
      exitCode: null,
      stdout: 'early-shared',
      stderr: '',
      truncated: true,
      error: { code: 'terminal_result_missing', retryable: true },
    });
    expect(replayedResult).toMatchObject({
      ok: false,
      processId,
      exitCode: null,
      stdout: 'shared',
      stderr: '',
      truncated: true,
      error: { code: 'terminal_result_missing', retryable: true },
    });

    expect(execCollectorCount(h.processes)).toBe(0);
    for (const pid of [processId, aliasPid]) {
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId: pid,
        seq: 2,
        stream: 'stdout',
        data: Buffer.from('stale').toString('base64'),
      });
    }
    expect(execCollectorCount(h.processes)).toBe(0);
  });

  it('does not let a conflicting concurrent retry evict the first waiter', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const first = observeExec(
      h.processes.exec({
        processId: 'p-conflict',
        argv: ['echo'],
        idempotencyKey: 'idem-conflict',
        requestSha256: 'sha-1',
        timeoutMs: 60_000,
      })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, 'p-conflict')?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'first exec did not start'
    );

    const second = observeExec(
      h.processes.exec({
        processId: 'p-conflict',
        argv: ['echo'],
        idempotencyKey: 'idem-conflict',
        requestSha256: 'sha-2',
        timeoutMs: 60_000,
      })
    );
    await waitFor(() => second.isSettled(), 'conflicting exec did not return');
    expect(await second.promise).toMatchObject({
      ok: false,
      processId: 'p-conflict',
      error: { code: 'idempotency_conflict' },
    });

    recordSandboxProcessExit(db, {
      pid: 'p-conflict',
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: Date.now(),
    });
    h.processes.acceptExit(exitFrame('p-conflict'));

    await waitFor(() => first.isSettled(), 'conflicting retry stranded the original exec waiter');
    expect(await first.promise).toMatchObject({
      ok: true,
      processId: 'p-conflict',
      exitCode: 0,
    });
  });

  it('fans output to concurrent collectors with one initial credit per exec and independent limits', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const input = {
      processId: 'p-multi',
      argv: ['echo'],
      idempotencyKey: 'idem-multi',
      requestSha256: 'sha-multi',
      timeoutMs: 60_000,
    };
    const first = observeExec(h.processes.exec(input));
    await waitFor(
      () =>
        readSandboxProcess(db, 'p-multi')?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'first concurrent exec did not start'
    );
    const second = observeExec(h.processes.exec(input));
    await waitFor(() => creditFrames(h.sent).length === 2, 'replayed exec did not start');
    expect(creditFrames(h.sent).map(frame => frame.processId)).toEqual(['p-multi', 'p-multi']);
    const startsSent = creditFrames(h.sent).length;

    const chunkBytes = SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES;
    const chunk = Buffer.alloc(chunkBytes, 'a').toString('base64');
    const acceptedFrames = Math.floor((1024 * 1024) / chunkBytes);
    for (let seq = 0; seq < acceptedFrames; seq += 1) {
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId: 'p-multi',
        seq,
        stream: 'stdout',
        data: chunk,
      });
      expect(creditFrames(h.sent).length).toBe(startsSent);
    }

    h.processes.acceptOutput({
      type: 'sandbox.process.output',
      processId: 'p-multi',
      seq: acceptedFrames,
      stream: 'stdout',
      data: chunk,
    });
    expect(creditFrames(h.sent).length).toBe(startsSent);

    recordSandboxProcessExit(db, {
      pid: 'p-multi',
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: Date.now(),
    });
    h.processes.acceptExit(exitFrame('p-multi', 7));

    await waitFor(
      () => first.isSettled() && second.isSettled(),
      'concurrent collectors did not all settle'
    );
    const [firstResult, secondResult] = await Promise.all([first.promise, second.promise]);
    for (const result of [firstResult, secondResult]) {
      expect(result).toMatchObject({
        ok: true,
        processId: 'p-multi',
        exitCode: 0,
        truncated: true,
        droppedBytes: 7,
      });
      expect(result.stdout.length).toBe(acceptedFrames * chunkBytes);
    }
  });

  it('keeps independent limits without returning credit when a replayed collector attaches mid-stream', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const input = {
      processId: 'p-asymmetric',
      argv: ['echo'],
      idempotencyKey: 'idem-asymmetric',
      requestSha256: 'sha-asymmetric',
      timeoutMs: 60_000,
    };
    const first = observeExec(h.processes.exec(input));
    await waitFor(
      () =>
        readSandboxProcess(db, 'p-asymmetric')?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'first asymmetric exec did not start'
    );

    const chunkBytes = SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES;
    const acceptedFrames = (1024 * 1024) / chunkBytes;
    const leadingFrames = 4;
    const send = (seq: number, fill: string) => {
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId: 'p-asymmetric',
        seq,
        stream: 'stdout',
        data: Buffer.alloc(chunkBytes, fill).toString('base64'),
      });
    };

    for (let seq = 0; seq < leadingFrames; seq += 1) send(seq, 'a');
    expect(creditFrames(h.sent)).toHaveLength(1);

    const second = observeExec(h.processes.exec(input));
    await waitFor(
      () => creditFrames(h.sent).length === 2,
      'replayed asymmetric exec did not start'
    );
    const secondAttachCredits = creditFrames(h.sent).length;

    let sentFrames = leadingFrames;
    for (let seq = leadingFrames; seq < acceptedFrames; seq += 1) {
      send(seq, 'b');
      sentFrames += 1;
      expect(creditFrames(h.sent)).toHaveLength(secondAttachCredits);
    }

    // The initial collector is now full; the replayed collector still has its own window.
    send(sentFrames, 'c');
    sentFrames += 1;
    expect(creditFrames(h.sent)).toHaveLength(secondAttachCredits);

    for (let seq = sentFrames; seq < leadingFrames + acceptedFrames; seq += 1) {
      send(seq, 'c');
      sentFrames += 1;
      expect(creditFrames(h.sent)).toHaveLength(secondAttachCredits);
    }

    // Both collectors are full, so further frames are accepted by neither and earn no credit.
    const creditsAtSaturation = creditFrames(h.sent).length;
    send(sentFrames, 'z');
    expect(creditFrames(h.sent)).toHaveLength(creditsAtSaturation);

    recordSandboxProcessExit(db, {
      pid: 'p-asymmetric',
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: Date.now(),
    });
    h.processes.acceptExit(exitFrame('p-asymmetric'));

    await waitFor(
      () => first.isSettled() && second.isSettled(),
      'asymmetric collectors did not all settle'
    );
    const [firstResult, secondResult] = await Promise.all([first.promise, second.promise]);
    expect(firstResult).toMatchObject({ ok: true, truncated: true, exitCode: 0 });
    expect(secondResult).toMatchObject({ ok: true, truncated: true, exitCode: 0 });
    expect(firstResult.stdout.length).toBe(acceptedFrames * chunkBytes);
    expect(secondResult.stdout.length).toBe(acceptedFrames * chunkBytes);
    expect(firstResult.stdout.startsWith('aaaa')).toBe(true);
    expect(firstResult.stdout.includes('z')).toBe(false);
    expect(secondResult.stdout.startsWith('bbbb')).toBe(true);
    expect(secondResult.stdout.includes('a')).toBe(false);
    expect(secondResult.stdout.includes('z')).toBe(false);
  });

  it.each<
    [
      string,
      {
        droppedBytes?: number;
        withheldBytes?: number;
        outputGaps?: Array<{ fromSeq: number; toSeq: number; reason: 'ring_trim' }>;
      },
    ]
  >([
    ['dropped bytes', { droppedBytes: 5 }],
    ['withheld bytes', { withheldBytes: 11 }],
    ['output gaps', { outputGaps: [{ fromSeq: 2, toSeq: 3, reason: 'ring_trim' }] }],
  ])('reports %s as incomplete', async (_label, exitMetadata) => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-incomplete';
    const execution = observeExec(
      h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );
    const chunk = Buffer.alloc(SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES, 'a').toString('base64');
    for (let seq = 0; seq < 2; seq += 1) {
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId,
        seq,
        stream: 'stdout',
        data: chunk,
      });
    }
    expect(creditFrames(h.sent)).toHaveLength(1);

    recordSandboxProcessExit(db, {
      pid: processId,
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: Date.now(),
    });
    h.processes.acceptExit({
      type: 'sandbox.process.exit',
      processId,
      exitCode: 0,
      ...exitMetadata,
    });

    await waitFor(() => execution.isSettled(), 'exec did not settle');
    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: true,
      processId,
      exitCode: 0,
      truncated: true,
      droppedBytes: exitMetadata.droppedBytes ?? 0,
      ...(exitMetadata.outputGaps === undefined ? {} : { outputGaps: exitMetadata.outputGaps }),
    });
    expect(result.stdout.length).toBe(2 * SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES);
    expect(creditFrames(h.sent)).toHaveLength(1);
  });

  it('reports an exit frame with output gaps and no output as incomplete', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-gap-no-output';
    const execution = observeExec(
      h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );

    const outputGaps = [{ fromSeq: 2, toSeq: 3, reason: 'ring_trim' as const }];
    recordSandboxProcessExit(db, {
      pid: processId,
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: null,
      endedAt: Date.now(),
    });
    h.processes.acceptExit({
      type: 'sandbox.process.exit',
      processId,
      exitCode: 0,
      outputGaps,
    });

    await waitFor(() => execution.isSettled(), 'exec did not settle');
    const result = await execution.promise;
    expect(result).toMatchObject({
      ok: true,
      processId,
      exitCode: 0,
      stdout: '',
      stderr: '',
      truncated: true,
      droppedBytes: 0,
      outputGaps,
    });
    expect(execCollectorCount(h.processes)).toBe(0);
  });

  it('reports an output drain failure as incomplete', async () => {
    const { db } = await sqliteFixture();
    const h = createExecHarness({ db });
    const processId = 'p-drain-timeout';
    const execution = observeExec(
      h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(
      () =>
        readSandboxProcess(db, processId)?.status === 'running' &&
        creditFrames(h.sent).length === 1,
      'exec did not start'
    );
    recordSandboxProcessExit(db, {
      pid: processId,
      exitCode: 0,
      signal: null,
      timedOut: false,
      error: 'output_drain_timeout',
      endedAt: Date.now(),
    });
    h.processes.acceptExit(exitFrame(processId));

    await waitFor(() => execution.isSettled(), 'exec did not settle');
    await expect(execution.promise).resolves.toMatchObject({
      ok: true,
      processId,
      exitCode: 0,
      truncated: true,
      exitError: 'output_drain_timeout',
    });
    expect(creditFrames(h.sent)).toHaveLength(1);
  });

  it('settles immediately when the process row is deleted before the waiter starts', async () => {
    const { db, sqlite } = await sqliteFixture();
    const h = createExecHarness({
      db,
      onAllocationRead: readIndex => {
        if (readIndex === 2)
          sqlite.prepare('DELETE FROM sandbox_processes WHERE pid = ?').run('p-vanished');
      },
    });
    const execution = observeExec(
      h.processes.exec({ processId: 'p-vanished', argv: ['echo'], timeoutMs: 60_000 })
    );
    await waitFor(() => execution.isSettled(), 'missing process row left the exec waiter hanging');
    expect(await execution.promise).toMatchObject({
      ok: false,
      processId: 'p-vanished',
      error: { code: 'terminal_result_missing' },
    });
  });

  it.each([
    ['429 rate limited', 'rate_limited', true],
    ['502 bad gateway', 'bad_gateway', true],
    ['start timeout', 'timeout', false],
  ] as const)(
    'propagates a seeded wrapper %s fault without leaking a collector',
    async (label, code, wrapperReplied) => {
      const { db } = await sqliteFixture();
      const processId = `p-fault-${code}`;
      const h = createExecHarness({
        db,
        start: async (_frame, onWrapperReply) => {
          if (wrapperReplied) onWrapperReply?.();
          return {
            ok: false,
            error: { code, message: `injected ${label}`, retryable: true },
          };
        },
      });
      const execution = observeExec(
        h.processes.exec({ processId, argv: ['echo'], timeoutMs: 60_000 })
      );
      await waitFor(() => execution.isSettled(), `${label} did not fail promptly`);
      expect(await execution.promise).toMatchObject({
        ok: false,
        processId,
        error: { code: wrapperReplied ? code : 'unavailable', retryable: true },
      });

      expect(execCollectorCount(h.processes)).toBe(0);
      h.processes.acceptOutput({
        type: 'sandbox.process.output',
        processId,
        seq: 0,
        stream: 'stdout',
        data: Buffer.from('stale').toString('base64'),
      });
      expect(execCollectorCount(h.processes)).toBe(0);
    }
  );
});
