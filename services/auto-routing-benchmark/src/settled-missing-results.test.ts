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
import { COUNT_CASE_RESULTS_BY_LANE_SQL, completePaidCaseStatements } from './db';
import { ACTIVE_MEASUREMENT_REVISION, deciderCasesForRouter } from './measurement-revision';
import {
  CLOSE_ORPHANED_SETTLED_CASE_RUN_SQL,
  CLOSE_ORPHANED_SETTLED_PAYERS_SQL,
  CLOSE_ORPHANED_SETTLED_REQUEST_CASES_SQL,
} from './paid-case-store';
import { dispatchScheduler, finalizeRunIfComplete, getRunState } from './run';
import {
  SCHEDULER_SETTLED_RUNS_SQL,
  SCHEDULER_UNRECORDED_FAILED_CHUNK_FOR_RUN_SQL,
  SETTLED_INCOMPLETE_LANE_FAILURE_SQL,
} from './scheduler';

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

/**
 * Wraps a D1 binding: the first `db.batch` after `sqlText` was prepared runs `hook` before
 * the batch executes, moving a concurrent write into the transaction's own window.
 */
function hookBeforeBatchContaining(
  base: D1Database,
  sqlText: string,
  hook: () => void
): D1Database {
  let armed = false;
  let fired = false;
  return {
    ...base,
    prepare: (sql: string) => {
      if (!fired && sql === sqlText) armed = true;
      return base.prepare(sql);
    },
    batch: async (statements: D1PreparedStatement[]) => {
      if (armed && !fired) {
        fired = true;
        armed = false;
        hook();
      }
      return base.batch(statements);
    },
  } as D1Database;
}

function insertCaseRun(input: {
  model: string;
  caseId: string;
  generation: number;
  executorRunId: string;
  executorToken: string;
}): void {
  sqlite
    .prepare(
      `INSERT INTO benchmark_case_runs (
        engine_identity, model, variant, rep, case_id, status, generation,
        executor_run_id, executor_token, platform_covered, result_usable, created_at, updated_at
      ) VALUES (?, ?, '', 0, ?, 'running', ?, ?, ?, 0, 0, ?, ?)`
    )
    .run(
      ENGINE,
      input.model,
      input.caseId,
      input.generation,
      input.executorRunId,
      input.executorToken,
      NOW,
      NOW
    );
}

function caseRun(model: string, caseId: string): Record<string, unknown> | undefined {
  return sqlite
    .prepare(
      `SELECT status, generation, executor_run_id, executor_token, result_usable,
        settlement_id, failure_reason
      FROM benchmark_case_runs WHERE engine_identity = ? AND model = ? AND variant = ''
        AND rep = 0 AND case_id = ?`
    )
    .get(ENGINE, model, caseId);
}

function insertPayer(input: { model: string; caseId: string; generation: number }): void {
  sqlite
    .prepare(
      `INSERT INTO benchmark_case_payers (
        engine_identity, model, variant, rep, case_id, generation, owner_type, owner_id,
        request_id, status, reason, created_at, updated_at
      ) VALUES (?, ?, '', 0, ?, ?, 'user', 'user-1', 'request-1', 'eligible', NULL, ?, ?)`
    )
    .run(ENGINE, input.model, input.caseId, input.generation, NOW, NOW);
}

function insertRequest(): void {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_requests (
        id, owner_type, owner_id, router, router_id, pool_version, engine_identity, status,
        quote_id, estimate_microdollars, maximum_microdollars, charged_microdollars,
        plan_cases, staged_cases, actor_user_id, context, created_at, updated_at, activated_at
      ) VALUES ('request-1', 'user', 'user-1', 'efficient', 'router-1', 'pool-v1', ?, 'active',
        'quote-1', 0, 0, 0, 1, 1, 'user-1', '{}', ?, ?, ?)`
    )
    .run(ENGINE, NOW, NOW, NOW);
}

function insertRequestCase(input: { model: string; caseId: string; generation: number }): void {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_request_cases (
        request_id, engine_identity, model, variant, rep, case_id, status, generation,
        covered_by_kilo, charged_microdollars, reason, updated_at
      ) VALUES ('request-1', ?, ?, '', 0, ?, 'queued', ?, 0, 0, NULL, ?)`
    )
    .run(ENGINE, input.model, input.caseId, input.generation, NOW);
}

function insertModelRequest(input: { model: string; caseId: string; generation: number }): void {
  sqlite
    .prepare(
      `INSERT INTO paid_model_requests (
        id, engine_identity, model, variant, rep, case_id, generation, state,
        platform_covered, created_at, updated_at
      ) VALUES ('mr-1', ?, ?, '', 0, ?, ?, 'used', 0, ?, ?)`
    )
    .run(ENGINE, input.model, input.caseId, input.generation, NOW, NOW);
}

function insertAttemptUsage(input: { model: string; caseId: string; generation: number }): void {
  sqlite
    .prepare(
      `INSERT INTO paid_attempt_usage (
        usage_id, model_request_id, request_id, engine_identity, model, variant, rep, case_id,
        generation, owner_type, owner_id, microdollars, platform_covered, created_at
      ) VALUES ('usage-1', 'mr-1', 'request-1', ?, ?, '', 0, ?, ?, 'user', 'user-1', 1234, 0, ?)`
    )
    .run(ENGINE, input.model, input.caseId, input.generation, NOW);
}

function billingRows(): { requests: unknown[]; usage: unknown[] } {
  return {
    requests: sqlite.prepare('SELECT * FROM paid_model_requests').all(),
    usage: sqlite.prepare('SELECT * FROM paid_attempt_usage').all(),
  };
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

  it('closes this run’s orphaned paid generation without touching billing or foreign claims', async () => {
    const runId = insertRun({ models: ['vendor/complete', 'vendor/missing'] });
    insertChunk(runId, 'vendor/complete', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/complete', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/complete', 'case-a');
    insertCaseResult(runId, 'vendor/complete', 'case-b');
    insertChunk(runId, 'vendor/missing', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/missing', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/missing', 'case-a');
    insertCaseRun({
      model: 'vendor/missing',
      caseId: 'case-b',
      generation: 7,
      executorRunId: runId,
      executorToken: 'tok-1',
    });
    insertCaseRun({
      model: 'vendor/complete',
      caseId: 'case-a',
      generation: 1,
      executorRunId: 'other-run',
      executorToken: 'tok-other',
    });
    insertPayer({ model: 'vendor/missing', caseId: 'case-b', generation: 7 });
    insertRequest();
    insertRequestCase({ model: 'vendor/missing', caseId: 'case-b', generation: 7 });
    insertModelRequest({ model: 'vendor/missing', caseId: 'case-b', generation: 7 });
    insertAttemptUsage({ model: 'vendor/missing', caseId: 'case-b', generation: 7 });
    const before = billingRows();

    await dispatchScheduler(env);

    expect(caseRun('vendor/missing', 'case-b')).toMatchObject({
      status: 'failed',
      generation: 7,
      executor_run_id: runId,
      executor_token: 'tok-1',
      result_usable: 0,
      settlement_id: `settled-missing:${runId}`,
      failure_reason: 'Settled benchmark run ended without a graded case result.',
    });
    // Another run's claim on a different case is untouched.
    expect(caseRun('vendor/complete', 'case-a')).toMatchObject({
      status: 'running',
      executor_run_id: 'other-run',
    });
    expect(
      sqlite
        .prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/missing'`)
        .get()
    ).toEqual({ status: 'closed' });
    expect(
      sqlite
        .prepare(
          `SELECT status, reason FROM paid_benchmark_request_cases
          WHERE model = 'vendor/missing'`
        )
        .get()
    ).toEqual({
      status: 'failed',
      reason: 'Settled benchmark run ended without a graded case result.',
    });
    // Billing receipts are never part of the close.
    expect(billingRows()).toEqual(before);
    expect(emitted('benchmark_settled_orphaned_case_runs_closed')).toEqual([
      { event: 'benchmark_settled_orphaned_case_runs_closed', runId, closed: 1 },
    ]);

    // Late recoverable output still grades into the terminal generation.
    await env.BENCH_DB.batch(
      completePaidCaseStatements(env.BENCH_DB, {
        key: {
          engineIdentity: ENGINE,
          model: 'vendor/missing',
          variant: '',
          rep: 0,
          caseId: 'case-b',
        },
        generation: { runId, token: 'tok-1', generation: 7 },
        resultUsable: true,
        settlementId: 'late-grade',
      })
    );
    expect(caseRun('vendor/missing', 'case-b')).toMatchObject({
      status: 'failed',
      result_usable: 1,
    });
  });

  it('rechecks the lane shortfall in the write transaction when the owner pauses meanwhile', async () => {
    const cases = deciderCasesForRouter('efficient', ACTIVE_MEASUREMENT_REVISION);
    const caseIds = cases.map(benchCase => benchCase.id);
    const missingCase = caseIds[caseIds.length - 1] as string;
    const runId = insertRun({ purpose: 'user', models: ['vendor/paused'] });
    insertChunk(runId, 'vendor/paused', 0, caseIds, 'completed');
    for (const caseId of caseIds.slice(0, -1)) insertCaseResult(runId, 'vendor/paused', caseId);
    insertCaseRun({
      model: 'vendor/paused',
      caseId: missingCase,
      generation: 1,
      executorRunId: runId,
      executorToken: 'tok-paused',
    });
    // The owner pauses the slot after the settled snapshot and before the write batch, so
    // only an in-transaction shortfall recheck with cancelled slots can see it.
    env.BENCH_DB = hookBeforeBatchContaining(
      env.BENCH_DB,
      SETTLED_INCOMPLETE_LANE_FAILURE_SQL,
      () => {
        sqlite
          .prepare(
            `UPDATE benchmark_case_runs SET status = 'paused', updated_at = ?
            WHERE engine_identity = ? AND model = 'vendor/paused' AND case_id = ?`
          )
          .run(NOW, ENGINE, missingCase);
      }
    );

    await dispatchScheduler(env);

    expect(laneFailures(runId)).toEqual([]);
    expect(attempts(runId)).toEqual([]);
    expect(profile('vendor/paused')).toMatchObject({ status: 'pending', run_id: null });
    expect(runStatus(runId)).toBe('completed');
    expect(emitted('benchmark_settled_lane_missing_results')).toEqual([]);
  });

  it('leaves a run with an unrecorded failed chunk to recovery instead of synthesizing a death', async () => {
    const runId = insertRun({ models: ['vendor/recorded', 'vendor/recovering'] });
    insertChunk(runId, 'vendor/recorded', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/recorded', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/recorded', 'case-a');
    insertLaneFailure(runId, 'vendor/recorded', 0, 'ambiguous_execution');
    insertChunk(runId, 'vendor/recovering', 0, ['case-a'], 'failed');

    await finalizeRunIfComplete(env, runId, 'decider', await getRunState(env, runId));

    expect(laneFailures(runId)).toEqual([
      {
        model: 'vendor/recorded',
        variant: '',
        rep: 0,
        chunk: 0,
        shard: 0,
        failure_class: 'ambiguous_execution',
      },
    ]);
    expect(profile('vendor/recovering')).toMatchObject({ status: 'running', run_id: runId });
    expect(runStatus(runId)).toBe('running');
    expect(emitted('benchmark_settled_lane_missing_results')).toEqual([]);
  });

  it('plans the settled-lane insert on indexes only', () => {
    const detail = plan(SETTLED_INCOMPLETE_LANE_FAILURE_SQL);
    expect(detail).not.toMatch(/SCAN (scheduler_chunks|chunk)\b/);
    expect(detail).not.toMatch(/SCAN (run_lane_failures|failure)\b/);
    expect(detail).not.toMatch(/SCAN (case_results|lane_result)\b/);
    expect(detail).not.toMatch(/SCAN (benchmark_case_runs|case_run)\b/);
    expect(detail).toMatch(/SEARCH (?:benchmark_runs|scheduler_runs)/);
    // The shared predicate still probes lane deaths by full primary key.
    expect(detail).toMatch(
      /SEARCH failure USING (?:COVERING )?(?:PRIMARY KEY|INDEX sqlite_autoindex_run_lane_failures_1)/
    );
    expect(detail).toMatch(/SEARCH chunk USING/);
  });

  it('plans the unrecorded-death probe and all three close statements on indexes only', () => {
    const probe = plan(SCHEDULER_UNRECORDED_FAILED_CHUNK_FOR_RUN_SQL);
    expect(probe).not.toMatch(/SCAN (scheduler_chunks|failed_chunk)\b/);
    expect(probe).not.toMatch(/SCAN (run_lane_failures|failure)\b/);
    expect(probe).toMatch(/SEARCH failed_chunk USING/);

    for (const sql of [
      CLOSE_ORPHANED_SETTLED_CASE_RUN_SQL,
      CLOSE_ORPHANED_SETTLED_PAYERS_SQL,
      CLOSE_ORPHANED_SETTLED_REQUEST_CASES_SQL,
    ]) {
      const closeDetail = plan(sql);
      expect(closeDetail).not.toMatch(/SCAN (benchmark_case_runs|case_run)\b/);
      expect(closeDetail).not.toMatch(/SCAN (benchmark_case_payers|payer)\b/);
      expect(closeDetail).not.toMatch(/SCAN (paid_benchmark_request_cases|request_case)\b/);
      expect(closeDetail).not.toMatch(/SCAN (scheduler_chunks|chunk|failed_chunk)\b/);
      expect(closeDetail).not.toMatch(/SCAN (run_lane_failures|failure)\b/);
      expect(closeDetail).toMatch(/SEARCH case_run USING/);
    }
    expect(plan(CLOSE_ORPHANED_SETTLED_PAYERS_SQL)).toMatch(/SEARCH payer USING/);
    expect(plan(CLOSE_ORPHANED_SETTLED_REQUEST_CASES_SQL)).toMatch(
      /SEARCH request_case USING (?:COVERING )?INDEX IX_paid_benchmark_request_cases_case/
    );
  });
});
