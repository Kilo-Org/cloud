import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { claimScheduledChunks } from './scheduler';
import type { SchedulerClaim, SchedulerConfig } from './scheduler';

export const NOW = Date.parse('2026-10-15T12:00:00.000Z');

export function useSchedulerSqliteLifecycle(
  onDatabase: (sqlite: DatabaseSync, db: D1Database) => void,
  prefix = 'benchmark-scheduler-'
) {
  let directory = '';
  let filename = '';
  let current: DatabaseSync | undefined;

  const open = () => {
    current = new DatabaseSync(filename);
    onDatabase(current, sqliteD1(current));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    directory = mkdtempSync(join(tmpdir(), prefix));
    filename = join(directory, 'scheduler.sqlite');
    current = new DatabaseSync(filename);
    applyBenchmarkMigrations(current);
    current
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('1970-01-01T00:00:00.000Z');
    onDatabase(current, sqliteD1(current));
  });

  afterEach(() => {
    current?.close();
    current = undefined;
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  return {
    reopen() {
      current?.close();
      open();
    },
  };
}

export type TestEntry = { model: string; variant: string | null };
export type StoredChunk = Omit<SchedulerClaim, 'slot' | 'token'> & {
  status: 'pending' | 'queued' | 'active' | 'completed' | 'failed';
  token: string | null;
  slot: number | null;
  lease_until: number;
  available_at: number;
};
export type RunOptions = {
  router?: 'efficient' | 'frontier';
  purpose?: 'platform' | 'user';
  kind?: 'classifier' | 'decider';
  startedAt?: string;
};

export function insertRun(sqlite: DatabaseSync, id: string, options: RunOptions = {}) {
  sqlite
    .prepare(`
    INSERT INTO benchmark_runs (
      id, router, kind, purpose, status, started_at,
      min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
      admission_marker
    ) VALUES (?, ?, ?, ?, 'running', ?, 0.7, 3, 4, 1, 'scheduler-storage-test', ?)
  `)
    .run(
      id,
      options.router ?? 'efficient',
      options.kind ?? 'decider',
      options.purpose ?? 'platform',
      options.startedAt ?? new Date(NOW).toISOString(),
      // These fixtures are post-cutover work: a real admission marker is what makes a run
      // claimable at all.
      crypto.randomUUID()
    );
}

export function storedChunks(sqlite: DatabaseSync): StoredChunk[] {
  return sqlite.prepare('SELECT * FROM scheduler_chunks ORDER BY id').all() as StoredChunk[];
}

export function liveChunks(sqlite: DatabaseSync): StoredChunk[] {
  return sqlite
    .prepare(`
    SELECT * FROM scheduler_chunks WHERE status IN ('queued', 'active') ORDER BY slot
  `)
    .all() as StoredChunk[];
}

export function storedChunk(sqlite: DatabaseSync, id: string): StoredChunk {
  const row = sqlite.prepare('SELECT * FROM scheduler_chunks WHERE id = ?').get(id);
  if (!row) throw new Error(`Missing persisted scheduler chunk ${id}`);
  return row as StoredChunk;
}

export async function claimMany(
  db: D1Database,
  config: SchedulerConfig,
  count: number,
  prefix: string,
  now = NOW
) {
  const claims: SchedulerClaim[] = [];
  while (claims.length < count) {
    const claimed = await claimScheduledChunks(db, config, now, `${prefix}-${claims.length}`);
    if (claimed.length === 0) break;
    claims.push(...claimed);
  }
  return claims;
}

export function recordingD1(target: D1Database, statements: string[]): D1Database {
  return {
    prepare(sql: string) {
      statements.push(sql);
      return target.prepare(sql);
    },
    batch(list: D1PreparedStatement[]) {
      return target.batch(list);
    },
    exec(sql: string) {
      return target.exec(sql);
    },
  } as D1Database;
}

export function explainPlan(sqlite: DatabaseSync, sql: string): string {
  return (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map(row => row.detail)
    .join('\n');
}

export function paidCase(claim: SchedulerClaim, caseId: string) {
  return {
    runId: claim.run_id,
    model: claim.model,
    variant: claim.variant,
    rep: claim.rep,
    caseId,
    token: claim.token,
  };
}

export const independentEntries = (count: number): TestEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    model: `model-${index.toString().padStart(3, '0')}`,
    variant: '',
  }));
