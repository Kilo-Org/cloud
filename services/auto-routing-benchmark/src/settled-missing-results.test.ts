/**
 * Real-migration regression suite for the absorbing wedge a scheduler lane can leave:
 * a chunk completes after a billed provider stop, writes no `case_results` row, and no
 * dead-letter records the lane, so the run finalizes forever without settling. The
 * reconciliation must record those lanes as dead exactly once on one settled snapshot,
 * and never while a chunk is still live.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { COUNT_CASE_RESULTS_BY_LANE_SQL } from './db';
import { ACTIVE_MEASUREMENT_REVISION, deciderCasesForRouter } from './measurement-revision';
import { dispatchScheduler, finalizeRunIfComplete, getRunState } from './run';
import { SCHEDULER_SETTLED_RUNS_SQL, SETTLED_INCOMPLETE_LANE_FAILURE_SQL } from './scheduler';

const ENGINE = 'engine-test';
const NOW = '2026-12-05T15:25:22.795Z';
const RUN_ID = 'frontier-decider-2026-12-05T15-25-22-795Z-55751fe3';
const MODELS = ['vendor/complete', 'vendor/missing', 'vendor/dead'];

let sqlite: DatabaseSync;
let env: Env;
let warnings: string[];

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  applyBenchmarkMigrations(sqlite);
  sqlite
    .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
    .run('2026-01-01T00:00:00.000Z');
  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('finalization must not reach the network');
  });
  env = {
    BENCH_DB: sqliteD1(sqlite),
    BENCH_QUEUE: { async send() {} },
    BENCH_RUNNER: {
      idFromName: (name: string) => name,
      get: () => {
        throw new Error('finalization must not start a container');
      },
    },
    BENCHMARK_SCHEDULER_CONFIG: '{"slots":2}',
  } as unknown as Env;
});

afterEach(() => {
  sqlite.close();
  vi.restoreAllMocks();
});

function insertRun(options: {
  runId?: string;
  purpose?: 'platform' | 'user';
  models?: readonly string[];
  marker?: boolean;
}): string {
  const runId = options.runId ?? RUN_ID;
  const purpose = options.purpose ?? 'platform';
  sqlite
    .prepare(
      `INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at, min_accuracy, switch_cost_factor,
        max_concurrency, repetitions, engine_identity, benchmark_user_id, benchmark_org_id,
        measurement_revision, admission_marker
      ) VALUES (?, 'efficient', 'decider', ?, 'running', ?, 0.7, 3, 4, 1, ?, 'bot', 'org', ?, ?)`
    )
    .run(runId, purpose, NOW, ENGINE, ACTIVE_MEASUREMENT_REVISION, 'admitted:test');
  for (const model of options.models ?? MODELS) {
    sqlite
      .prepare("INSERT INTO run_models (run_id, model, variant, enqueued) VALUES (?, ?, '', 1)")
      .run(runId, model);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status, run_id,
          requested_at, updated_at, platform_requested, user_requested
        ) VALUES ('efficient', ?, '', ?, 1, 'running', ?, ?, ?, ?, ?)`
      )
      .run(
        model,
        ENGINE,
        runId,
        NOW,
        NOW,
        purpose === 'platform' ? 1 : 0,
        purpose === 'user' ? 1 : 0
      );
  }
  if (options.marker !== false) {
    sqlite.prepare('INSERT INTO scheduler_runs (run_id) VALUES (?)').run(runId);
  }
  return runId;
}

function insertChunk(
  runId: string,
  model: string,
  chunk: number,
  caseIds: readonly string[],
  status: 'pending' | 'queued' | 'active' | 'completed' | 'failed',
  leaseUntil = 0
): void {
  sqlite
    .prepare(
      `INSERT INTO scheduler_chunks (
        id, run_id, model, variant, providers, rep, chunk, case_ids, status, lease_until
      ) VALUES (?, ?, ?, '', '[]', 0, ?, ?, ?, ?)`
    )
    .run(
      `${runId}:${model}:${chunk}`,
      runId,
      model,
      chunk,
      JSON.stringify(caseIds),
      status,
      leaseUntil
    );
}

function insertCaseResult(runId: string, model: string, caseId: string): void {
  sqlite
    .prepare(
      `INSERT INTO case_results (
        run_id, model, variant, case_id, route_key, score, latency_ms, cost_usd,
        error, rep, timed_out, exit_code, prompt_revision
      ) VALUES (?, ?, '', ?, 'debugging/bug_fixing', 1, 10, 0, NULL, 0, 0, 0, ?)`
    )
    .run(runId, model, caseId, ACTIVE_MEASUREMENT_REVISION);
}

function insertLaneFailure(
  runId: string,
  model: string,
  chunk: number,
  failureClass: string
): void {
  sqlite
    .prepare(
      `INSERT INTO run_lane_failures (
        run_id, model, variant, rep, chunk, shard, failed_at, failure_class
      ) VALUES (?, ?, '', 0, ?, 0, ?, ?)`
    )
    .run(runId, model, chunk, NOW, failureClass);
}

/** The exact 55751fe3 shape: one complete lane, one completed-with-missing-row lane, one dead. */
function seedSettledMissingLaneRun(
  options: { runId?: string; purpose?: 'platform' | 'user' } = {}
) {
  const runId = insertRun(options);
  insertChunk(runId, 'vendor/complete', 0, ['case-a'], 'completed');
  insertChunk(runId, 'vendor/complete', 1, ['case-b'], 'completed');
  insertCaseResult(runId, 'vendor/complete', 'case-a');
  insertCaseResult(runId, 'vendor/complete', 'case-b');
  insertChunk(runId, 'vendor/missing', 0, ['case-a'], 'completed');
  insertChunk(runId, 'vendor/missing', 1, ['case-b'], 'completed');
  insertCaseResult(runId, 'vendor/missing', 'case-a');
  insertChunk(runId, 'vendor/dead', 0, ['case-a'], 'failed');
  insertChunk(runId, 'vendor/dead', 1, ['case-b'], 'pending');
  insertLaneFailure(runId, 'vendor/dead', 0, 'ambiguous_execution');
  return runId;
}

/**
 * Wraps one query: after its first `all()` returns, runs `hook` before the caller sees
 * the rows. Used to move a chunk or insert a result in the window between finalization's
 * plain accounting read and its atomic snapshot batch.
 */
function hookAfterQuery(base: D1Database, sqlText: string, hook: () => void): D1Database {
  let fired = false;
  const prepare = (sql: string) => {
    const statement = base.prepare(sql);
    if (fired || sql !== sqlText) return statement;
    return {
      bind: (...values: unknown[]) => {
        const bound = statement.bind(...values);
        return {
          ...bound,
          all: async (...args: unknown[]) => {
            const result = await (bound.all as (...a: unknown[]) => Promise<unknown>)(...args);
            if (!fired) {
              fired = true;
              hook();
            }
            return result;
          },
        } as D1PreparedStatement;
      },
    } as D1PreparedStatement;
  };
  return { ...base, prepare } as D1Database;
}

function profile(model: string): Record<string, unknown> | undefined {
  return sqlite
    .prepare(
      `SELECT status, run_id, failure_class, failure_attempts FROM benchmark_profiles
      WHERE router = 'efficient' AND model = ? AND variant = '' AND engine_identity = ?
        AND repetitions = 1`
    )
    .get(model, ENGINE);
}

function laneFailures(runId: string): Record<string, unknown>[] {
  return sqlite
    .prepare(
      `SELECT model, variant, rep, chunk, shard, failure_class FROM run_lane_failures
      WHERE run_id = ? ORDER BY model`
    )
    .all(runId) as Record<string, unknown>[];
}

function runStatus(runId: string): string {
  const row = sqlite.prepare('SELECT status FROM benchmark_runs WHERE id = ?').get(runId);
  return String(row?.status);
}

function attempts(runId: string): { model: string; outcome: string }[] {
  return sqlite
    .prepare('SELECT model, outcome FROM profile_attempt_history WHERE run_id = ? ORDER BY model')
    .all(runId) as { model: string; outcome: string }[];
}

function emitted(event: string): Record<string, unknown>[] {
  return warnings.flatMap(line => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      return parsed.event === event ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

function plan(sql: string): string {
  return (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map(row => row.detail)
    .join('\n');
}

describe('settled scheduler lanes missing case results (production migrations)', () => {
  it('settles a platform run, fails only the missing and dead lanes, and keeps the streak', async () => {
    const runId = seedSettledMissingLaneRun();

    await dispatchScheduler(env);

    expect(profile('vendor/complete')).toMatchObject({ status: 'ready', run_id: runId });
    // The missing lane had one fresh valid case and no dead-letter: the progress attempt
    // resets the streak instead of extending it, while the lane still fails.
    expect(profile('vendor/missing')).toMatchObject({
      status: 'failed',
      failure_class: 'ambiguous_execution',
      failure_attempts: 0,
    });
    expect(laneFailures(runId)).toEqual([
      {
        model: 'vendor/dead',
        variant: '',
        rep: 0,
        chunk: 0,
        shard: 0,
        failure_class: 'ambiguous_execution',
      },
      {
        model: 'vendor/missing',
        variant: '',
        rep: 0,
        chunk: 0,
        shard: 0,
        failure_class: 'ambiguous_execution',
      },
    ]);
    expect(attempts(runId)).toEqual([
      { model: 'vendor/complete', outcome: 'progress' },
      { model: 'vendor/dead', outcome: 'failed' },
      { model: 'vendor/missing', outcome: 'progress' },
    ]);
    expect(emitted('benchmark_settled_lane_missing_results')).toEqual([
      {
        event: 'benchmark_settled_lane_missing_results',
        runId,
        purpose: 'platform',
        inserted: 1,
        lanes: [{ model: 'vendor/missing', variant: '', rep: 0 }],
      },
    ]);
    expect(runStatus(runId)).toBe('completed');
  });

  it('never kills a lane whose chunk is still live at snapshot time', async () => {
    const runId = seedSettledMissingLaneRun();
    // Flip the missing lane's second chunk active only after the settled-run sweep has
    // listed the run: finalization then runs, but its snapshot must see the live chunk.
    env.BENCH_DB = hookAfterQuery(env.BENCH_DB, SCHEDULER_SETTLED_RUNS_SQL, () => {
      sqlite
        .prepare(
          `UPDATE scheduler_chunks SET status = 'active', lease_until = ?
          WHERE run_id = ? AND model = 'vendor/missing' AND chunk = 1`
        )
        .run(Date.now() + 3_600_000, runId);
    });

    await dispatchScheduler(env);

    expect(runStatus(runId)).toBe('running');
    expect(laneFailures(runId)).toEqual([
      {
        model: 'vendor/dead',
        variant: '',
        rep: 0,
        chunk: 0,
        shard: 0,
        failure_class: 'ambiguous_execution',
      },
    ]);
    expect(profile('vendor/missing')).toMatchObject({ status: 'running', run_id: runId });
    expect(emitted('benchmark_settled_lane_missing_results')).toEqual([]);
  });

  it('reads one atomic snapshot so a lane that finishes meanwhile is ready, not failed', async () => {
    const runId = insertRun({ models: ['vendor/racing'] });
    insertChunk(runId, 'vendor/racing', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/racing', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/racing', 'case-a');
    // The plain accounting pass sees one row; the result lands right after that read and
    // before the snapshot batch, exactly like a concurrent chunk completion.
    env.BENCH_DB = hookAfterQuery(env.BENCH_DB, COUNT_CASE_RESULTS_BY_LANE_SQL, () => {
      insertCaseResult(runId, 'vendor/racing', 'case-b');
    });

    await dispatchScheduler(env);

    expect(profile('vendor/racing')).toMatchObject({ status: 'ready', run_id: runId });
    expect(laneFailures(runId)).toEqual([]);
    expect(emitted('benchmark_settled_lane_missing_results')).toEqual([]);
    expect(runStatus(runId)).toBe('completed');
  });

  it('settles a paid user run, readies the complete pair and fails the settled missing lane', async () => {
    const cases = deciderCasesForRouter('efficient', ACTIVE_MEASUREMENT_REVISION);
    const caseIds = cases.map(benchCase => benchCase.id);
    const runId = insertRun({ purpose: 'user', models: ['vendor/complete', 'vendor/missing'] });
    insertChunk(runId, 'vendor/complete', 0, caseIds, 'completed');
    insertChunk(runId, 'vendor/missing', 0, caseIds, 'completed');
    for (const caseId of caseIds) insertCaseResult(runId, 'vendor/complete', caseId);
    for (const caseId of caseIds.slice(0, -1)) insertCaseResult(runId, 'vendor/missing', caseId);

    await dispatchScheduler(env);

    expect(profile('vendor/complete')).toMatchObject({ status: 'ready', run_id: runId });
    expect(profile('vendor/missing')).toMatchObject({
      status: 'failed',
      failure_class: 'ambiguous_execution',
    });
    expect(laneFailures(runId)).toEqual([
      {
        model: 'vendor/missing',
        variant: '',
        rep: 0,
        chunk: 0,
        shard: 0,
        failure_class: 'ambiguous_execution',
      },
    ]);
    expect(attempts(runId)).toEqual([
      { model: 'vendor/complete', outcome: 'progress' },
      { model: 'vendor/missing', outcome: 'progress' },
    ]);
    expect(runStatus(runId)).toBe('completed');
  });

  it('leaves a legacy run without a scheduler marker untouched', async () => {
    const runId = insertRun({ marker: false, models: ['vendor/complete', 'vendor/missing'] });
    insertChunk(runId, 'vendor/complete', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/complete', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/complete', 'case-a');
    insertCaseResult(runId, 'vendor/complete', 'case-b');
    insertChunk(runId, 'vendor/missing', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/missing', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/missing', 'case-a');

    await finalizeRunIfComplete(env, runId, 'decider', await getRunState(env, runId));

    expect(laneFailures(runId)).toEqual([]);
    expect(profile('vendor/missing')).toMatchObject({ status: 'running', run_id: runId });
    expect(runStatus(runId)).toBe('running');
  });

  it('plans the settled-lane insert on indexes only', () => {
    const detail = plan(SETTLED_INCOMPLETE_LANE_FAILURE_SQL);
    expect(detail).not.toMatch(/SCAN (scheduler_chunks|chunk)\b/);
    expect(detail).not.toMatch(/SCAN (run_lane_failures|failure)\b/);
    expect(detail).toMatch(/SEARCH (?:benchmark_runs|scheduler_runs)/);
    // The shared predicate still probes lane deaths by full primary key.
    expect(detail).toMatch(
      /SEARCH failure USING (?:COVERING )?(?:PRIMARY KEY|INDEX sqlite_autoindex_run_lane_failures_1)/
    );
    expect(detail).toMatch(/SEARCH chunk USING/);
  });
});
