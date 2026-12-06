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
import {
  CLAIM_DECIDER_GRADING_SQL,
  LIST_PENDING_OUTPUT_RECOVERIES_SQL,
  NEEDS_PENDING_OUTPUT_RECOVERY_SQL,
  claimDeciderGrading,
  listPendingOutputRecoveries,
} from './db';
import { ACTIVE_MEASUREMENT_REVISION, deciderCasesForRouter } from './measurement-revision';
import {
  CLOSE_DISCARDED_CASE_RUN_SQL,
  CLOSE_DISCARDED_PAYERS_SQL,
  CLOSE_DISCARDED_REQUEST_CASES_SQL,
  CLOSE_ORPHANED_SETTLED_CASE_RUN_SQL,
  CLOSE_ORPHANED_SETTLED_PAYERS_SQL,
  CLOSE_ORPHANED_SETTLED_REQUEST_CASES_SQL,
  COMPLETE_SETTLED_SCHEDULER_RUN_SQL,
  LIST_LIVE_PENDING_RECOVERY_FOR_RUN_SQL,
  LIST_ORPHANED_RUNNING_CASE_GENERATIONS_SQL,
  SETTLED_PENDING_RECOVERY_WINDOW_MS,
  settledMissingSettlementId,
} from './paid-case-store';
import type * as OpenRouterModule from './openrouter';
import { createSystemOneClient } from './openrouter';
import {
  acceptContainerCaseResult,
  computeEngineIdentity,
  dispatchScheduler,
  finalizeRunIfComplete,
  getRunState,
  RECOVERY_GRADING_RETRY_BACKOFF_MS,
  processJob,
} from './run';
import {
  LANE_MISSING_SCHEDULED_CASE_COUNTS_SQL,
  SCHEDULER_SETTLED_RUNS_SQL,
  SCHEDULER_UNRECORDED_FAILED_CHUNK_FOR_RUN_SQL,
  SETTLED_INCOMPLETE_LANE_FAILURE_SQL,
} from './scheduler';

vi.mock('./openrouter', async () => {
  const actual = await vi.importActual<typeof OpenRouterModule>('./openrouter');
  return { ...actual, createSystemOneClient: vi.fn() };
});

const ENGINE = computeEngineIdentity('decider', 'efficient');
const NOW = '2026-12-05T15:25:22.795Z';
const RUN_ID = 'frontier-decider-2026-12-05T15-25-22-795Z-55751fe3';
const MODELS = ['vendor/complete', 'vendor/missing', 'vendor/dead'];

let sqlite: DatabaseSync;
let env: Env;
let warnings: string[];
let sent: unknown[];

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  applyBenchmarkMigrations(sqlite);
  sqlite
    .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
    .run('2026-01-01T00:00:00.000Z');
  warnings = [];
  sent = [];
  vi.mocked(createSystemOneClient).mockResolvedValue({
    apiKey: 'test',
    attributionHeaders: {},
  });
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('finalization must not reach the network');
  });
  env = {
    BENCH_DB: sqliteD1(sqlite),
    BENCH_QUEUE: {
      async send(body: unknown) {
        sent.push(body);
      },
    },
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
  engineIdentity?: string;
}): string {
  const runId = options.runId ?? RUN_ID;
  const purpose = options.purpose ?? 'platform';
  const engineIdentity = options.engineIdentity ?? ENGINE;
  sqlite
    .prepare(
      `INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at, min_accuracy, switch_cost_factor,
        max_concurrency, repetitions, engine_identity, benchmark_user_id, benchmark_org_id,
        measurement_revision, admission_marker
      ) VALUES (?, 'efficient', 'decider', ?, 'running', ?, 0.7, 3, 4, 1, ?, 'bot', 'org', ?, ?)`
    )
    .run(runId, purpose, NOW, engineIdentity, ACTIVE_MEASUREMENT_REVISION, 'admitted:test');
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
        engineIdentity,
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
 * Wraps one query: the first `all()` runs `hook` after returning its rows, every prepare of
 * that exact text is counted, and so is the atomic snapshot batch (the batch that reads it
 * without the reconciliation insert). Later prepares return the unwrapped statement so the
 * batch keeps working.
 */
function hookAfterFirstCountedQuery(
  base: D1Database,
  sqlText: string,
  hook: () => void
): { db: D1Database; prepared: () => number; snapshotBatches: () => number } {
  let prepared = 0;
  let snapshotBatches = 0;
  let fired = false;
  const texts = new WeakMap<D1PreparedStatement, string>();
  const prepare = (sql: string) => {
    const statement = base.prepare(sql);
    texts.set(statement, sql);
    const bind = statement.bind.bind(statement);
    statement.bind = (...values: unknown[]) => {
      const bound = bind(...values);
      texts.set(bound, sql);
      if (sql !== sqlText) return bound;
      prepared += 1;
      if (fired) return bound;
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
    };
    return statement;
  };
  const batch = async (statements: D1PreparedStatement[]) => {
    const sqls = statements.map(statement => texts.get(statement));
    if (sqls.includes(sqlText) && !sqls.includes(SETTLED_INCOMPLETE_LANE_FAILURE_SQL)) {
      snapshotBatches += 1;
    }
    return base.batch(statements);
  };
  return {
    db: { ...base, prepare, batch } as D1Database,
    prepared: () => prepared,
    snapshotBatches: () => snapshotBatches,
  };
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
  engineIdentity?: string;
  /** Defaults to the real clock so the 6h recovery window treats the generation as live. */
  startedAtIso?: string;
  updatedAtIso?: string;
}): void {
  const nowIso = new Date().toISOString();
  const startedAt = input.startedAtIso ?? nowIso;
  const updatedAt = input.updatedAtIso ?? nowIso;
  sqlite
    .prepare(
      `INSERT INTO benchmark_case_runs (
        engine_identity, model, variant, rep, case_id, status, generation,
        executor_run_id, executor_token, platform_covered, result_usable, created_at,
        updated_at, started_at
      ) VALUES (?, ?, '', 0, ?, 'running', ?, ?, ?, 0, 0, ?, ?, ?)`
    )
    .run(
      input.engineIdentity ?? ENGINE,
      input.model,
      input.caseId,
      input.generation,
      input.executorRunId,
      input.executorToken,
      updatedAt,
      updatedAt,
      startedAt
    );
}

function caseRun(
  model: string,
  caseId: string,
  engineIdentity: string = ENGINE
): Record<string, unknown> | undefined {
  return sqlite
    .prepare(
      `SELECT status, generation, executor_run_id, executor_token, result_usable,
        settlement_id, failure_reason
      FROM benchmark_case_runs WHERE engine_identity = ? AND model = ? AND variant = ''
        AND rep = 0 AND case_id = ?`
    )
    .get(engineIdentity, model, caseId);
}

function insertPayer(input: {
  model: string;
  caseId: string;
  generation: number;
  engineIdentity?: string;
}): void {
  sqlite
    .prepare(
      `INSERT INTO benchmark_case_payers (
        engine_identity, model, variant, rep, case_id, generation, owner_type, owner_id,
        request_id, status, reason, created_at, updated_at
      ) VALUES (?, ?, '', 0, ?, ?, 'user', 'user-1', 'request-1', 'eligible', NULL, ?, ?)`
    )
    .run(input.engineIdentity ?? ENGINE, input.model, input.caseId, input.generation, NOW, NOW);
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

function insertRequestCase(input: {
  model: string;
  caseId: string;
  generation: number;
  engineIdentity?: string;
}): void {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_request_cases (
        request_id, engine_identity, model, variant, rep, case_id, status, generation,
        covered_by_kilo, charged_microdollars, reason, updated_at
      ) VALUES ('request-1', ?, ?, '', 0, ?, 'queued', ?, 0, 0, NULL, ?)`
    )
    .run(input.engineIdentity ?? ENGINE, input.model, input.caseId, input.generation, NOW);
}

function insertModelRequest(input: {
  model: string;
  caseId: string;
  generation: number;
  engineIdentity?: string;
}): void {
  sqlite
    .prepare(
      `INSERT INTO paid_model_requests (
        id, engine_identity, model, variant, rep, case_id, generation, state,
        platform_covered, created_at, updated_at
      ) VALUES ('mr-1', ?, ?, '', 0, ?, ?, 'used', 0, ?, ?)`
    )
    .run(input.engineIdentity ?? ENGINE, input.model, input.caseId, input.generation, NOW, NOW);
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

function insertExecution(input: {
  runId: string;
  model: string;
  caseId: string;
  token: string;
}): void {
  sqlite
    .prepare(
      `INSERT INTO scheduler_executions (
        run_id, model, variant, rep, case_id, token, started_at, prompt_revision
      ) VALUES (?, ?, '', 0, ?, ?, 0, ?)`
    )
    .run(input.runId, input.model, input.caseId, input.token, ACTIVE_MEASUREMENT_REVISION);
}

function insertPendingOutput(input: {
  runId: string;
  model: string;
  caseId: string;
  payload: Record<string, unknown>;
  gradingToken?: string | null;
  gradingLeaseUntil?: number;
}): void {
  sqlite
    .prepare(
      `INSERT INTO pending_decider_outputs (
        run_id, model, variant, case_id, rep, payload, prompt_revision,
        grading_token, grading_lease_until
      ) VALUES (?, ?, '', ?, 0, ?, ?, ?, ?)`
    )
    .run(
      input.runId,
      input.model,
      input.caseId,
      JSON.stringify(input.payload),
      ACTIVE_MEASUREMENT_REVISION,
      input.gradingToken ?? null,
      input.gradingLeaseUntil ?? 0
    );
}

function gradeablePendingPayload(text: string): Record<string, unknown> {
  return {
    result: {
      text,
      exitCode: 0,
      latencyMs: 1,
      costUsd: 0,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      eventCount: 0,
      lastEventTypes: [],
      timedOut: false,
      stderrTail: '',
    },
    retried: false,
  };
}

function pendingRows(runId: string): unknown[] {
  return sqlite
    .prepare(
      `SELECT model, case_id FROM pending_decider_outputs WHERE run_id = ? ORDER BY model, case_id`
    )
    .all(runId);
}

function caseResult(
  runId: string,
  model: string,
  caseId: string
): Record<string, unknown> | undefined {
  return sqlite
    .prepare(
      `SELECT score, error, timed_out, exit_code FROM case_results
      WHERE run_id = ? AND model = ? AND variant = '' AND rep = 0 AND case_id = ?`
    )
    .get(runId, model, caseId);
}

/** A real catalog case whose answer grading needs no judge and no tool evidence. */
function exactBenchCase(): { id: string; check: { kind: 'exact'; value: string } } {
  const found = deciderCasesForRouter('efficient', ACTIVE_MEASUREMENT_REVISION).find(candidate => {
    if ('probe' in candidate || candidate.check.kind !== 'exact') return false;
    return candidate.requiredToolCalls === undefined && candidate.id !== 'supp-agent-term-pwd-base';
  });
  if (!found || found.check.kind !== 'exact') throw new Error('need an exact case');
  return { id: found.id, check: found.check };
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
    // The plain accounting pass sees one missing scheduled slot; the late result lands right
    // after that read and before the snapshot batch, exactly like a concurrent completion.
    const hooked = hookAfterFirstCountedQuery(
      env.BENCH_DB,
      LANE_MISSING_SCHEDULED_CASE_COUNTS_SQL,
      () => {
        insertCaseResult(runId, 'vendor/racing', 'case-b');
      }
    );
    env.BENCH_DB = hooked.db;

    await dispatchScheduler(env);

    // The load read one missing slot, then the atomic snapshot batch (no reconciliation
    // insert) re-read it and saw zero: the snapshot really ran after the late result instead
    // of trusting the stale accounting.
    expect(hooked.snapshotBatches()).toBe(1);
    expect(hooked.prepared()).toBeGreaterThanOrEqual(2);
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

  it('closes this run’s orphaned paid generation and grades its late output through recovery', async () => {
    const caseIds = deciderCasesForRouter('efficient', ACTIVE_MEASUREMENT_REVISION).map(
      benchCase => benchCase.id
    );
    const benchCase = exactBenchCase();
    const runId = insertRun({ models: ['vendor/late'] });
    insertChunk(runId, 'vendor/late', 0, caseIds, 'completed');
    for (const caseId of caseIds) {
      if (caseId !== benchCase.id) insertCaseResult(runId, 'vendor/late', caseId);
    }
    insertCaseRun({
      model: 'vendor/late',
      caseId: benchCase.id,
      generation: 7,
      executorRunId: runId,
      executorToken: 'tok-1',
    });
    insertCaseRun({
      model: 'vendor/other',
      caseId: 'case-z',
      generation: 1,
      executorRunId: 'other-run',
      executorToken: 'tok-other',
    });
    insertExecution({ runId, model: 'vendor/late', caseId: benchCase.id, token: 'tok-1' });
    insertPayer({ model: 'vendor/late', caseId: benchCase.id, generation: 7 });
    insertRequest();
    insertRequestCase({ model: 'vendor/late', caseId: benchCase.id, generation: 7 });
    insertModelRequest({ model: 'vendor/late', caseId: benchCase.id, generation: 7 });
    insertAttemptUsage({ model: 'vendor/late', caseId: benchCase.id, generation: 7 });
    const before = billingRows();

    await dispatchScheduler(env);

    expect(caseRun('vendor/late', benchCase.id)).toMatchObject({
      status: 'failed',
      generation: 7,
      executor_run_id: runId,
      executor_token: 'tok-1',
      result_usable: 0,
      settlement_id: settledMissingSettlementId(runId),
      failure_reason: 'Settled benchmark run ended without a graded case result.',
    });
    // Another run's claim on a different case is untouched.
    expect(caseRun('vendor/other', 'case-z')).toMatchObject({
      status: 'running',
      executor_run_id: 'other-run',
    });
    expect(
      sqlite.prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/late'`).get()
    ).toEqual({ status: 'closed' });
    expect(
      sqlite
        .prepare(
          `SELECT status, reason FROM paid_benchmark_request_cases WHERE model = 'vendor/late'`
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

    // The real container callback stores durable output and queues the recovery job.
    const accepted = await acceptContainerCaseResult(env, {
      execution: {
        runId,
        model: 'vendor/late',
        variant: '',
        rep: 0,
        caseId: benchCase.id,
        token: 'tok-1',
      },
      outcome: {
        kind: 'completed',
        response: {
          exitCode: 0,
          durationMs: 5,
          stdoutLines: [
            JSON.stringify({
              type: 'text',
              part: { text: benchCase.check.value, time: { end: 1 } },
            }),
          ],
          stderrTail: '',
        },
      },
    });
    expect(accepted).toBe(true);
    expect(pendingRows(runId)).toEqual([{ model: 'vendor/late', case_id: benchCase.id }]);

    await processJob(env, {
      runId,
      kind: 'decider',
      model: 'vendor/late',
      rep: 0,
      caseIds: [benchCase.id],
      recoverOutput: true,
    });

    // The recovery job graded the late output into the closed generation.
    expect(caseResult(runId, 'vendor/late', benchCase.id)).toMatchObject({
      score: 1,
      error: null,
      timed_out: 0,
      exit_code: 0,
    });
    expect(pendingRows(runId)).toEqual([]);
    expect(caseRun('vendor/late', benchCase.id)).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
      executor_run_id: runId,
      executor_token: 'tok-1',
      generation: 7,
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

  it('keeps the run open until recovery grades its pending generation', async () => {
    const benchCase = exactBenchCase();
    const runId = insertRun({ models: ['vendor/recoverable'] });
    insertChunk(runId, 'vendor/recoverable', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/recoverable', 1, [benchCase.id], 'completed');
    insertCaseResult(runId, 'vendor/recoverable', 'case-a');
    insertCaseRun({
      model: 'vendor/recoverable',
      caseId: benchCase.id,
      generation: 2,
      executorRunId: runId,
      executorToken: 'tok-pending',
    });
    insertPendingOutput({
      runId,
      model: 'vendor/recoverable',
      caseId: benchCase.id,
      payload: {
        result: {
          text: benchCase.check.value,
          exitCode: 0,
          latencyMs: 1,
          costUsd: 0,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          eventCount: 0,
          lastEventTypes: [],
          timedOut: false,
          stderrTail: '',
        },
        retried: false,
      },
    });
    insertPayer({ model: 'vendor/recoverable', caseId: benchCase.id, generation: 2 });
    insertRequest();
    insertRequestCase({ model: 'vendor/recoverable', caseId: benchCase.id, generation: 2 });

    await dispatchScheduler(env);

    // Recovery owns this generation, so the run must stay open for it.
    expect(caseRun('vendor/recoverable', benchCase.id)).toMatchObject({
      status: 'running',
      executor_run_id: runId,
      result_usable: 0,
    });
    expect(
      sqlite
        .prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/recoverable'`)
        .get()
    ).toEqual({ status: 'eligible' });
    expect(
      sqlite
        .prepare(
          `SELECT status FROM paid_benchmark_request_cases WHERE model = 'vendor/recoverable'`
        )
        .get()
    ).toEqual({ status: 'queued' });
    expect(emitted('benchmark_settled_orphaned_case_runs_closed')).toEqual([]);
    expect(runStatus(runId)).toBe('running');
    // The deferral writes nothing: no synthetic lane death, no profile settlement.
    expect(laneFailures(runId)).toEqual([]);
    expect(profile('vendor/recoverable')).toMatchObject({ status: 'running', run_id: runId });
    expect(attempts(runId)).toEqual([]);
    expect(emitted('benchmark_settled_run_awaiting_pending_recovery')).toEqual([
      {
        event: 'benchmark_settled_run_awaiting_pending_recovery',
        runId,
        purpose: 'platform',
        slots: 1,
      },
    ]);
    // Finalization never fans out an unbounded recovery send: the bounded, lease-aware
    // sweep owns dispatch, and it may pick the slot only while no grader holds a lease.
    expect(sent.filter(msg => (msg as { recoverOutput?: boolean }).recoverOutput === true)).toEqual(
      []
    );
    expect(await listPendingOutputRecoveries(env.BENCH_DB, 'efficient', ENGINE, 10)).toContainEqual(
      {
        run_id: runId,
        model: 'vendor/recoverable',
        variant: '',
        rep: 0,
        case_id: benchCase.id,
      }
    );
    sqlite
      .prepare(
        `UPDATE pending_decider_outputs
        SET grading_token = 'active-lease', grading_lease_until = ? WHERE run_id = ?`
      )
      .run(Date.now() + 60_000, runId);
    expect(await listPendingOutputRecoveries(env.BENCH_DB, 'efficient', ENGINE, 10)).toEqual([]);
    sqlite
      .prepare(
        `UPDATE pending_decider_outputs
        SET grading_token = NULL, grading_lease_until = 0 WHERE run_id = ?`
      )
      .run(runId);

    await processJob(env, {
      runId,
      kind: 'decider',
      model: 'vendor/recoverable',
      rep: 0,
      caseIds: [benchCase.id],
      recoverOutput: true,
    });

    // Recovery graded the durable output into the generation.
    expect(caseRun('vendor/recoverable', benchCase.id)).toMatchObject({
      status: 'settled',
      result_usable: 1,
    });
    expect(pendingRows(runId)).toEqual([]);

    // The next settled-run pass has no open generation left and completes the run with a
    // real measurement: the profile becomes ready and its attempt counts as progress.
    await dispatchScheduler(env);
    expect(profile('vendor/recoverable')).toMatchObject({ status: 'ready', run_id: runId });
    expect(attempts(runId)).toEqual([{ model: 'vendor/recoverable', outcome: 'progress' }]);
    expect(laneFailures(runId)).toEqual([]);
    expect(runStatus(runId)).toBe('completed');
  });

  it('never records a lane death when a callback lands between the snapshot and the write', async () => {
    const benchCase = exactBenchCase();
    const runId = insertRun({ models: ['vendor/late-callback'] });
    insertChunk(runId, 'vendor/late-callback', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/late-callback', 1, [benchCase.id], 'completed');
    insertCaseResult(runId, 'vendor/late-callback', 'case-a');
    insertCaseRun({
      model: 'vendor/late-callback',
      caseId: benchCase.id,
      generation: 1,
      executorRunId: runId,
      executorToken: 'tok-late',
    });
    insertPayer({ model: 'vendor/late-callback', caseId: benchCase.id, generation: 1 });
    insertRequest();
    insertRequestCase({ model: 'vendor/late-callback', caseId: benchCase.id, generation: 1 });
    // The container's durable write lands after the initial reads and before the
    // synthetic-insert transaction commits.
    env = {
      ...env,
      BENCH_DB: hookBeforeBatchContaining(env.BENCH_DB, SETTLED_INCOMPLETE_LANE_FAILURE_SQL, () => {
        insertPendingOutput({
          runId,
          model: 'vendor/late-callback',
          caseId: benchCase.id,
          payload: gradeablePendingPayload(benchCase.check.value),
        });
      }),
    };

    await dispatchScheduler(env);

    // The insert refused the lane, and the transaction's own read saw the live output.
    expect(laneFailures(runId)).toEqual([]);
    expect(profile('vendor/late-callback')).toMatchObject({ status: 'running', run_id: runId });
    expect(attempts(runId)).toEqual([]);
    expect(runStatus(runId)).toBe('running');

    // Recovery grades the durable output, and the next pass readies the profile.
    await processJob(env, {
      runId,
      kind: 'decider',
      model: 'vendor/late-callback',
      rep: 0,
      caseIds: [benchCase.id],
      recoverOutput: true,
    });
    await dispatchScheduler(env);
    expect(profile('vendor/late-callback')).toMatchObject({ status: 'ready', run_id: runId });
    expect(attempts(runId)).toEqual([{ model: 'vendor/late-callback', outcome: 'progress' }]);
    expect(laneFailures(runId)).toEqual([]);
    expect(runStatus(runId)).toBe('completed');
  });

  it('keeps an expired generation open while its grading lease is live', async () => {
    const benchCase = exactBenchCase();
    const runId = insertRun({ models: ['vendor/leased'] });
    insertChunk(runId, 'vendor/leased', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/leased', 1, [benchCase.id], 'completed');
    insertCaseResult(runId, 'vendor/leased', 'case-a');
    const expiredIso = new Date(
      Date.now() - SETTLED_PENDING_RECOVERY_WINDOW_MS - 60_000
    ).toISOString();
    insertCaseRun({
      model: 'vendor/leased',
      caseId: benchCase.id,
      generation: 2,
      executorRunId: runId,
      executorToken: 'tok-leased',
      startedAtIso: expiredIso,
      updatedAtIso: expiredIso,
    });
    insertPendingOutput({
      runId,
      model: 'vendor/leased',
      caseId: benchCase.id,
      payload: gradeablePendingPayload(benchCase.check.value),
      gradingToken: 'active-grader',
      gradingLeaseUntil: Date.now() + 60_000,
    });
    insertPayer({ model: 'vendor/leased', caseId: benchCase.id, generation: 2 });
    insertRequest();
    insertRequestCase({ model: 'vendor/leased', caseId: benchCase.id, generation: 2 });

    await dispatchScheduler(env);

    // A grader is actively working this slot: never close the generation under its lease.
    expect(caseRun('vendor/leased', benchCase.id)).toMatchObject({
      status: 'running',
      executor_token: 'tok-leased',
      result_usable: 0,
    });
    expect(
      sqlite.prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/leased'`).get()
    ).toEqual({ status: 'eligible' });
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE model = 'vendor/leased'`)
        .get()
    ).toEqual({ status: 'queued' });
    expect(laneFailures(runId)).toEqual([]);
    expect(runStatus(runId)).toBe('running');
  });

  it('refuses a fresh lease and recovery past the window, then closes and completes', async () => {
    const benchCase = exactBenchCase();
    const runId = insertRun({ models: ['vendor/expired-lease'] });
    insertChunk(runId, 'vendor/expired-lease', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/expired-lease', 1, [benchCase.id], 'completed');
    insertCaseResult(runId, 'vendor/expired-lease', 'case-a');
    const expiredIso = new Date(
      Date.now() - SETTLED_PENDING_RECOVERY_WINDOW_MS - 60_000
    ).toISOString();
    insertCaseRun({
      model: 'vendor/expired-lease',
      caseId: benchCase.id,
      generation: 2,
      executorRunId: runId,
      executorToken: 'tok-expired-lease',
      startedAtIso: expiredIso,
      updatedAtIso: expiredIso,
    });
    insertPendingOutput({
      runId,
      model: 'vendor/expired-lease',
      caseId: benchCase.id,
      payload: gradeablePendingPayload(benchCase.check.value),
    });
    insertPayer({ model: 'vendor/expired-lease', caseId: benchCase.id, generation: 2 });
    insertRequest();
    insertRequestCase({ model: 'vendor/expired-lease', caseId: benchCase.id, generation: 2 });

    const key = {
      run_id: runId,
      model: 'vendor/expired-lease',
      variant: '',
      case_id: benchCase.id,
      rep: 0,
    };
    expect(await claimDeciderGrading(env.BENCH_DB, key, 'new-token', Date.now())).toBe(false);
    expect(await listPendingOutputRecoveries(env.BENCH_DB, 'efficient', ENGINE, 10)).toEqual([]);

    await dispatchScheduler(env);

    expect(caseRun('vendor/expired-lease', benchCase.id)).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
    });
    expect(
      sqlite
        .prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/expired-lease'`)
        .get()
    ).toEqual({ status: 'closed' });
    expect(
      sqlite
        .prepare(
          `SELECT status FROM paid_benchmark_request_cases WHERE model = 'vendor/expired-lease'`
        )
        .get()
    ).toEqual({ status: 'failed' });
    expect(runStatus(runId)).toBe('completed');
  });

  it('closes a retired-engine generation whose pending output recovery would skip', async () => {
    const retiredEngine = 'retired-engine-v1';
    const runId = insertRun({ models: ['vendor/retired'], engineIdentity: retiredEngine });
    insertChunk(runId, 'vendor/retired', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/retired', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/retired', 'case-a');
    insertCaseRun({
      model: 'vendor/retired',
      caseId: 'case-b',
      generation: 2,
      executorRunId: runId,
      executorToken: 'tok-retired',
      engineIdentity: retiredEngine,
    });
    // Looks recoverable, but recovery only reads the current engine's pending outputs.
    insertPendingOutput({
      runId,
      model: 'vendor/retired',
      caseId: 'case-b',
      payload: {
        result: {
          text: '',
          exitCode: 0,
          durationMs: 1,
          costUsd: 0,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          eventCount: 0,
          lastEventTypes: [],
          timedOut: false,
          stderrTail: '',
        },
        retried: false,
      },
    });
    insertPayer({
      model: 'vendor/retired',
      caseId: 'case-b',
      generation: 2,
      engineIdentity: retiredEngine,
    });
    insertRequest();
    insertRequestCase({
      model: 'vendor/retired',
      caseId: 'case-b',
      generation: 2,
      engineIdentity: retiredEngine,
    });

    await dispatchScheduler(env);

    // The retired engine's pending output can never be graded, so the generation closes
    // instead of stranding a `running` case run across the engine rollover.
    expect(caseRun('vendor/retired', 'case-b', retiredEngine)).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
      executor_run_id: runId,
      executor_token: 'tok-retired',
      generation: 2,
      result_usable: 0,
    });
    expect(
      sqlite
        .prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/retired'`)
        .get()
    ).toEqual({ status: 'closed' });
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE model = 'vendor/retired'`)
        .get()
    ).toEqual({ status: 'failed' });
    expect(runStatus(runId)).toBe('completed');
  });

  it('keeps the run open across an engine rollover until the retired generation closes', async () => {
    const benchCase = exactBenchCase();
    const retiredEngine = 'retired-engine-v1';
    const runId = insertRun({ models: ['vendor/rolled'] });
    insertChunk(runId, 'vendor/rolled', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/rolled', 1, [benchCase.id], 'completed');
    insertCaseResult(runId, 'vendor/rolled', 'case-a');
    insertCaseRun({
      model: 'vendor/rolled',
      caseId: benchCase.id,
      generation: 3,
      executorRunId: runId,
      executorToken: 'tok-rolled',
    });
    insertPendingOutput({
      runId,
      model: 'vendor/rolled',
      caseId: benchCase.id,
      payload: {
        result: {
          text: benchCase.check.value,
          exitCode: 0,
          latencyMs: 1,
          costUsd: 0,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          eventCount: 0,
          lastEventTypes: [],
          timedOut: false,
          stderrTail: '',
        },
        retried: false,
      },
    });
    insertPayer({ model: 'vendor/rolled', caseId: benchCase.id, generation: 3 });
    insertRequest();
    insertRequestCase({ model: 'vendor/rolled', caseId: benchCase.id, generation: 3 });

    await dispatchScheduler(env);

    // Engine A: recovery still owns the generation, so the run stays open for it.
    expect(caseRun('vendor/rolled', benchCase.id)).toMatchObject({ status: 'running' });
    expect(runStatus(runId)).toBe('running');

    // Engine B deploys before recovery runs: every persisted identity is now retired.
    sqlite
      .prepare('UPDATE benchmark_runs SET engine_identity = ? WHERE id = ?')
      .run(retiredEngine, runId);
    sqlite
      .prepare('UPDATE benchmark_case_runs SET engine_identity = ? WHERE model = ?')
      .run(retiredEngine, 'vendor/rolled');
    sqlite
      .prepare('UPDATE benchmark_case_payers SET engine_identity = ? WHERE model = ?')
      .run(retiredEngine, 'vendor/rolled');
    sqlite
      .prepare('UPDATE paid_benchmark_request_cases SET engine_identity = ? WHERE model = ?')
      .run(retiredEngine, 'vendor/rolled');

    await dispatchScheduler(env);

    // The sweep still sees the running run and closes the generation recovery would skip.
    expect(caseRun('vendor/rolled', benchCase.id, retiredEngine)).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
      executor_run_id: runId,
      executor_token: 'tok-rolled',
      generation: 3,
    });
    expect(
      sqlite.prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/rolled'`).get()
    ).toEqual({ status: 'closed' });
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE model = 'vendor/rolled'`)
        .get()
    ).toEqual({ status: 'failed' });
    expect(runStatus(runId)).toBe('completed');
  });

  it('closes an expired pending generation when repeated grading fails', async () => {
    const benchCase = exactBenchCase();
    const runId = insertRun({ models: ['vendor/expired'] });
    insertChunk(runId, 'vendor/expired', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/expired', 1, [benchCase.id], 'completed');
    insertCaseResult(runId, 'vendor/expired', 'case-a');
    const expiredIso = new Date(
      Date.now() - SETTLED_PENDING_RECOVERY_WINDOW_MS - 60_000
    ).toISOString();
    insertCaseRun({
      model: 'vendor/expired',
      caseId: benchCase.id,
      generation: 2,
      executorRunId: runId,
      executorToken: 'tok-expired',
      startedAtIso: expiredIso,
      updatedAtIso: expiredIso,
    });
    insertPendingOutput({
      runId,
      model: 'vendor/expired',
      caseId: benchCase.id,
      payload: {
        result: {
          text: benchCase.check.value,
          exitCode: 0,
          latencyMs: 1,
          costUsd: 0,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          eventCount: 0,
          lastEventTypes: [],
          timedOut: false,
          stderrTail: '',
        },
        retried: false,
      },
    });
    insertPayer({ model: 'vendor/expired', caseId: benchCase.id, generation: 2 });
    insertRequest();
    insertRequestCase({ model: 'vendor/expired', caseId: benchCase.id, generation: 2 });
    insertModelRequest({ model: 'vendor/expired', caseId: benchCase.id, generation: 2 });
    insertAttemptUsage({ model: 'vendor/expired', caseId: benchCase.id, generation: 2 });
    const before = billingRows();

    await dispatchScheduler(env);

    // Past the recovery window the generation is orphaned: it closes, its links fail, the
    // run completes and the admission slot is freed, while billing receipts stay untouched.
    expect(caseRun('vendor/expired', benchCase.id)).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
      executor_run_id: runId,
      executor_token: 'tok-expired',
      generation: 2,
      result_usable: 0,
    });
    expect(
      sqlite
        .prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/expired'`)
        .get()
    ).toEqual({ status: 'closed' });
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE model = 'vendor/expired'`)
        .get()
    ).toEqual({ status: 'failed' });
    expect(billingRows()).toEqual(before);
    expect(runStatus(runId)).toBe('completed');
  });

  it('closes a pending generation recovery can never grade', async () => {
    const runId = insertRun({ models: ['vendor/unrecoverable'] });
    insertChunk(runId, 'vendor/unrecoverable', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/unrecoverable', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/unrecoverable', 'case-a');
    insertCaseRun({
      model: 'vendor/unrecoverable',
      caseId: 'case-b',
      generation: 2,
      executorRunId: runId,
      executorToken: 'tok-dead-pending',
    });
    insertPendingOutput({
      runId,
      model: 'vendor/unrecoverable',
      caseId: 'case-b',
      payload: {
        result: {
          text: '',
          exitCode: 0,
          durationMs: 1,
          costUsd: 0,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          eventCount: 0,
          lastEventTypes: [],
          timedOut: false,
          unavailableModelId: 'vendor/unrecoverable',
          stderrTail: '',
        },
        retried: false,
      },
    });
    insertPayer({ model: 'vendor/unrecoverable', caseId: 'case-b', generation: 2 });
    insertRequest();
    insertRequestCase({ model: 'vendor/unrecoverable', caseId: 'case-b', generation: 2 });

    await dispatchScheduler(env);

    // A result naming an exact unavailable model is never gradeable, so it must not strand
    // the case: the close still terminalizes it.
    expect(caseRun('vendor/unrecoverable', 'case-b')).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
      result_usable: 0,
    });
    expect(
      sqlite
        .prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/unrecoverable'`)
        .get()
    ).toEqual({ status: 'closed' });
    expect(
      sqlite
        .prepare(
          `SELECT status FROM paid_benchmark_request_cases WHERE model = 'vendor/unrecoverable'`
        )
        .get()
    ).toEqual({ status: 'failed' });
    expect(emitted('benchmark_settled_orphaned_case_runs_closed')).toEqual([
      { event: 'benchmark_settled_orphaned_case_runs_closed', runId, closed: 1 },
    ]);
    expect(runStatus(runId)).toBe('completed');
  });

  it('defers completion while an unrecoverable orphan generation is still open', async () => {
    const runId = insertRun({ models: ['vendor/missing', 'vendor/dead'] });
    insertChunk(runId, 'vendor/missing', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/missing', 1, ['case-b'], 'completed');
    insertCaseResult(runId, 'vendor/missing', 'case-a');
    insertLaneFailure(runId, 'vendor/dead', 0, 'ambiguous_execution');
    insertChunk(runId, 'vendor/dead', 0, ['case-a'], 'failed');
    insertChunk(runId, 'vendor/dead', 1, ['case-b'], 'queued');
    insertCaseRun({
      model: 'vendor/missing',
      caseId: 'case-b',
      generation: 3,
      executorRunId: runId,
      executorToken: 'tok-race',
    });
    // The dead lane's sibling chunk becomes live after the settled snapshot but before the
    // close batch, exactly like a `startChunk` racing into the finalization window.
    env.BENCH_DB = hookBeforeBatchContaining(
      env.BENCH_DB,
      CLOSE_ORPHANED_SETTLED_CASE_RUN_SQL,
      () => {
        sqlite
          .prepare(
            `UPDATE scheduler_chunks SET status = 'active', slot = NULL, token = NULL,
              lease_until = ?
            WHERE run_id = ? AND model = 'vendor/dead' AND chunk = 1`
          )
          .run(Date.now() + 3_600_000, runId);
      }
    );

    await dispatchScheduler(env);

    // The close wrote nothing and the run must not complete over the open generation.
    expect(runStatus(runId)).toBe('running');
    expect(caseRun('vendor/missing', 'case-b')).toMatchObject({ status: 'running' });
    expect(emitted('benchmark_settled_orphaned_case_runs_closed')).toEqual([]);
    expect(emitted('benchmark_settled_run_completion_deferred')).toEqual([
      { event: 'benchmark_settled_run_completion_deferred', runId, purpose: 'platform' },
    ]);

    // Recovery settles the racing sibling, then the next pass closes and completes.
    sqlite
      .prepare(
        `UPDATE scheduler_chunks SET status = 'failed', lease_until = 0
        WHERE run_id = ? AND model = 'vendor/dead' AND chunk = 1`
      )
      .run(runId);

    await dispatchScheduler(env);

    expect(runStatus(runId)).toBe('completed');
    expect(caseRun('vendor/missing', 'case-b')).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
      executor_run_id: runId,
      executor_token: 'tok-race',
      generation: 3,
    });
    expect(emitted('benchmark_settled_orphaned_case_runs_closed')).toEqual([
      { event: 'benchmark_settled_orphaned_case_runs_closed', runId, closed: 1 },
    ]);
    expect(profile('vendor/missing')).toMatchObject({
      status: 'failed',
      failure_class: 'ambiguous_execution',
    });
    expect(profile('vendor/dead')).toMatchObject({
      status: 'failed',
      failure_class: 'ambiguous_execution',
    });
    expect(attempts(runId)).toEqual([
      { model: 'vendor/dead', outcome: 'failed' },
      { model: 'vendor/missing', outcome: 'progress' },
    ]);
  });

  it('closes the owned generation when recovery discards its only output', async () => {
    const benchCase = exactBenchCase();
    const runId = insertRun({ models: ['vendor/throttle'] });
    insertChunk(runId, 'vendor/throttle', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/throttle', 1, [benchCase.id], 'completed');
    insertCaseResult(runId, 'vendor/throttle', 'case-a');
    insertCaseRun({
      model: 'vendor/throttle',
      caseId: benchCase.id,
      generation: 4,
      executorRunId: runId,
      executorToken: 'tok-throttle',
    });
    // An unbilled provider throttle: recovery can never grade it.
    insertPendingOutput({
      runId,
      model: 'vendor/throttle',
      caseId: benchCase.id,
      payload: {
        result: {
          text: '',
          costUsd: 0,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          latencyMs: 1,
          exitCode: 0,
          stderrTail: 'HTTP 429 rate limit exceeded',
          eventCount: 0,
          lastEventTypes: [],
          tools: null,
          timedOut: false,
        },
        retried: false,
      },
    });
    insertPayer({ model: 'vendor/throttle', caseId: benchCase.id, generation: 4 });
    insertRequest();
    insertRequestCase({ model: 'vendor/throttle', caseId: benchCase.id, generation: 4 });
    insertModelRequest({ model: 'vendor/throttle', caseId: benchCase.id, generation: 4 });
    const before = billingRows();

    await dispatchScheduler(env);

    // The durable output keeps the generation open, so the run stays open too.
    expect(runStatus(runId)).toBe('running');
    expect(caseRun('vendor/throttle', benchCase.id)).toMatchObject({ status: 'running' });

    await processJob(env, {
      runId,
      kind: 'decider',
      model: 'vendor/throttle',
      rep: 0,
      caseIds: [benchCase.id],
      recoverOutput: true,
    });

    // The discarded output closes the generation it could never grade.
    expect(pendingRows(runId)).toEqual([]);
    expect(caseRun('vendor/throttle', benchCase.id)).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
      executor_run_id: runId,
      executor_token: 'tok-throttle',
      generation: 4,
      result_usable: 0,
    });
    expect(
      sqlite
        .prepare(`SELECT status FROM benchmark_case_payers WHERE model = 'vendor/throttle'`)
        .get()
    ).toEqual({ status: 'closed' });
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE model = 'vendor/throttle'`)
        .get()
    ).toEqual({ status: 'failed' });
    expect(billingRows()).toEqual(before);

    // With no open generation left, the next settled-run pass completes the run.
    await dispatchScheduler(env);
    expect(runStatus(runId)).toBe('completed');
  });

  it('recognizes a scheduled slot without a result when another case has a copied result', async () => {
    const runId = insertRun({ purpose: 'user', models: ['vendor/reused'] });
    // A historical result for case A lives under this run; the only scheduled slot is case
    // B, which produced nothing. Counting rows would call the lane complete at 1 == 1.
    insertCaseResult(runId, 'vendor/reused', 'case-a');
    insertChunk(runId, 'vendor/reused', 0, ['case-b'], 'completed');
    insertCaseRun({
      model: 'vendor/reused',
      caseId: 'case-b',
      generation: 1,
      executorRunId: runId,
      executorToken: 'tok-reused',
    });

    await dispatchScheduler(env);

    expect(laneFailures(runId)).toEqual([
      {
        model: 'vendor/reused',
        variant: '',
        rep: 0,
        chunk: 0,
        shard: 0,
        failure_class: 'ambiguous_execution',
      },
    ]);
    expect(caseRun('vendor/reused', 'case-b')).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
    });
    expect(profile('vendor/reused')).toMatchObject({
      status: 'failed',
      failure_class: 'ambiguous_execution',
    });
    expect(runStatus(runId)).toBe('completed');
  });

  it('prioritizes live and healthy pending recovery over old failing rows', async () => {
    // Ten historical runs whose ids all sort before the live run, each with an eligible
    // pending output. Naive run-id ordering would spend every sweep slot on them.
    for (let index = 0; index < 10; index += 1) {
      const closedRunId = `closed-run-${String(index).padStart(2, '0')}`;
      const closedModel = `vendor/closed-${index}`;
      insertRun({ runId: closedRunId, models: [closedModel] });
      sqlite
        .prepare("UPDATE benchmark_runs SET status = 'completed' WHERE id = ?")
        .run(closedRunId);
      insertPendingOutput({
        runId: closedRunId,
        model: closedModel,
        caseId: `case-${index}`,
        payload: gradeablePendingPayload('closed output'),
      });
    }
    const liveRunId = 'zz-live-run';
    insertRun({ runId: liveRunId, models: ['vendor/live'] });
    insertPendingOutput({
      runId: liveRunId,
      model: 'vendor/live',
      caseId: 'case-live',
      payload: gradeablePendingPayload('live output'),
    });

    const liveFirst = await listPendingOutputRecoveries(env.BENCH_DB, 'efficient', ENGINE, 10);
    expect(liveFirst).toHaveLength(10);
    expect(liveFirst[0]).toEqual({
      run_id: liveRunId,
      model: 'vendor/live',
      variant: '',
      rep: 0,
      case_id: 'case-live',
    });

    // A single live run with eleven outputs: ten fail grading, the eleventh stays healthy.
    // The other live run's slot is graded here so only this run's rows compete for the sweep.
    sqlite.prepare('DELETE FROM pending_decider_outputs WHERE run_id = ?').run(liveRunId);
    const judged = deciderCasesForRouter('efficient', ACTIVE_MEASUREMENT_REVISION)
      .filter(benchCase => benchCase.check.kind === 'judged')
      .slice(0, 11);
    expect(judged).toHaveLength(11);
    const failingRunId = 'zz-recovery-run';
    insertRun({ runId: failingRunId, models: ['vendor/judge'] });
    for (const benchCase of judged) {
      insertPendingOutput({
        runId: failingRunId,
        model: 'vendor/judge',
        caseId: benchCase.id,
        payload: gradeablePendingPayload('judged output'),
      });
    }
    const now = Date.now();
    for (const benchCase of judged.slice(0, 10)) {
      await expect(
        processJob(env, {
          runId: failingRunId,
          kind: 'decider',
          model: 'vendor/judge',
          rep: 0,
          caseIds: [benchCase.id],
          recoverOutput: true,
        })
      ).rejects.toThrow();
      const row = sqlite
        .prepare(
          `SELECT grading_token, grading_lease_until FROM pending_decider_outputs
          WHERE run_id = ? AND case_id = ?`
        )
        .get(failingRunId, benchCase.id) as {
        grading_token: string | null;
        grading_lease_until: number;
      };
      // Failed recovery backs off without holding a grading token: the row is not an
      // active grader, and the backoff never extends the recovery deadline.
      expect(row.grading_token).toBeNull();
      expect(Number(row.grading_lease_until)).toBeGreaterThan(now);
      expect(Number(row.grading_lease_until)).toBeLessThanOrEqual(
        Date.now() + RECOVERY_GRADING_RETRY_BACKOFF_MS
      );
    }

    const healthy = await listPendingOutputRecoveries(env.BENCH_DB, 'efficient', ENGINE, 10);
    expect(healthy[0]).toMatchObject({
      run_id: failingRunId,
      model: 'vendor/judge',
      case_id: judged[10].id,
    });
    // The cooled rows are inside their backoff and yield their sweep slots meanwhile.
    expect(healthy.some(key => key.case_id === judged[0].id)).toBe(false);

    // Once the backoff cools, the untouched row (lease 0) still sorts ahead of all ten.
    sqlite
      .prepare(
        `UPDATE pending_decider_outputs SET grading_lease_until = ?
        WHERE run_id = ? AND case_id IN (SELECT value FROM json_each(?))`
      )
      .run(
        Date.now() - 1000,
        failingRunId,
        JSON.stringify(judged.slice(0, 10).map(benchCase => benchCase.id))
      );
    const cooled = await listPendingOutputRecoveries(env.BENCH_DB, 'efficient', ENGINE, 10);
    expect(cooled).toHaveLength(10);
    expect(cooled[0]).toMatchObject({ case_id: judged[10].id });
  });

  it('closes an expired generation whose pending output is only backing off', async () => {
    const benchCase = exactBenchCase();
    const runId = insertRun({ runId: 'zz-backoff-expired', models: ['vendor/backoff'] });
    insertChunk(runId, 'vendor/backoff', 0, ['case-a'], 'completed');
    insertChunk(runId, 'vendor/backoff', 1, [benchCase.id], 'completed');
    insertCaseResult(runId, 'vendor/backoff', 'case-a');
    const expiredIso = new Date(
      Date.now() - SETTLED_PENDING_RECOVERY_WINDOW_MS - 60_000
    ).toISOString();
    insertCaseRun({
      model: 'vendor/backoff',
      caseId: benchCase.id,
      generation: 2,
      executorRunId: runId,
      executorToken: 'tok-backoff',
      startedAtIso: expiredIso,
      updatedAtIso: expiredIso,
    });
    insertPendingOutput({
      runId,
      model: 'vendor/backoff',
      caseId: benchCase.id,
      payload: gradeablePendingPayload(benchCase.check.value),
      gradingToken: null,
      gradingLeaseUntil: Date.now() + RECOVERY_GRADING_RETRY_BACKOFF_MS,
    });
    insertPayer({ model: 'vendor/backoff', caseId: benchCase.id, generation: 2 });
    insertRequest();
    insertRequestCase({ model: 'vendor/backoff', caseId: benchCase.id, generation: 2 });

    await dispatchScheduler(env);

    // Backoff is not an active lease: past the window the generation closes and the run
    // completes instead of waiting forever on an ungradeable old output.
    expect(caseRun('vendor/backoff', benchCase.id)).toMatchObject({
      status: 'failed',
      settlement_id: settledMissingSettlementId(runId),
    });
    expect(runStatus(runId)).toBe('completed');
  });

  it('backs off judged recovery whose judge setup fails and still grades the exact output', async () => {
    vi.mocked(createSystemOneClient).mockRejectedValue(new Error('Missing judge credentials'));
    const judged = deciderCasesForRouter('efficient', ACTIVE_MEASUREMENT_REVISION)
      .filter(benchCase => benchCase.check.kind === 'judged')
      .slice(0, 10);
    expect(judged).toHaveLength(10);
    const exact = exactBenchCase();
    const runId = insertRun({ runId: 'zz-judge-setup', models: ['vendor/setup'] });
    for (const benchCase of judged) {
      insertPendingOutput({
        runId,
        model: 'vendor/setup',
        caseId: benchCase.id,
        payload: gradeablePendingPayload('judged output'),
      });
    }
    insertPendingOutput({
      runId,
      model: 'vendor/setup',
      caseId: exact.id,
      payload: gradeablePendingPayload(exact.check.value),
    });

    const now = Date.now();
    for (const benchCase of judged) {
      await expect(
        processJob(env, {
          runId,
          kind: 'decider',
          model: 'vendor/setup',
          rep: 0,
          caseIds: [benchCase.id],
          recoverOutput: true,
        })
      ).rejects.toThrow();
      const row = sqlite
        .prepare(
          `SELECT grading_token, grading_lease_until FROM pending_decider_outputs
          WHERE run_id = ? AND case_id = ?`
        )
        .get(runId, benchCase.id) as {
        grading_token: string | null;
        grading_lease_until: number;
      };
      // The lease was held before the judge lookup ran, so its failure backs the row off
      // instead of leaving it at the head of every sweep.
      expect(row.grading_token).toBeNull();
      expect(Number(row.grading_lease_until)).toBeGreaterThan(now);
    }

    const next = await listPendingOutputRecoveries(env.BENCH_DB, 'efficient', ENGINE, 10);
    expect(next[0]).toMatchObject({ run_id: runId, case_id: exact.id });

    await processJob(env, {
      runId,
      kind: 'decider',
      model: 'vendor/setup',
      rep: 0,
      caseIds: [exact.id],
      recoverOutput: true,
    });
    expect(caseResult(runId, 'vendor/setup', exact.id)).toMatchObject({
      score: 1,
      exit_code: 0,
    });
    expect(
      sqlite
        .prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs WHERE run_id = ?')
        .get(runId)
    ).toEqual({ n: 10 });
  });

  it('plans the settled-lane insert on indexes only', () => {
    const detail = plan(SETTLED_INCOMPLETE_LANE_FAILURE_SQL);
    expect(detail).not.toMatch(/SCAN (scheduler_chunks|chunk|c)\b/);
    expect(detail).not.toMatch(/SCAN (run_lane_failures|failure)\b/);
    expect(detail).not.toMatch(/SCAN (case_results|cr)\b/);
    expect(detail).not.toMatch(/SCAN (benchmark_case_runs|case_run|live_case)\b/);
    expect(detail).not.toMatch(/SCAN (pending_decider_outputs|pending)\b/);
    expect(detail).not.toMatch(/SCAN (benchmark_runs|r)\b/);
    expect(detail).toMatch(/SEARCH (?:benchmark_runs|scheduler_runs)/);
    expect(detail).toMatch(/SEARCH live_case USING/);
    expect(detail).toMatch(/SEARCH pending USING/);
    // The shared predicate still probes lane deaths by full primary key.
    expect(detail).toMatch(
      /SEARCH failure USING (?:COVERING )?(?:PRIMARY KEY|INDEX sqlite_autoindex_run_lane_failures_1)/
    );
    expect(detail).toMatch(/SEARCH chunk USING/);
    expect(detail).toMatch(/SEARCH c USING/);
    expect(detail).toMatch(/SEARCH cr USING/);
    expect(detail).toMatch(/SEARCH case_run USING/);
  });

  it('plans the grading claim with the expired-generation guard on indexes only', () => {
    const claim = plan(CLAIM_DECIDER_GRADING_SQL);
    expect(claim).not.toMatch(/SCAN (benchmark_case_runs|case_run)\b/);
    expect(claim).not.toMatch(/SCAN (benchmark_runs|run)\b/);
    expect(claim).not.toMatch(/SCAN (case_results)\b/);
    expect(claim).not.toMatch(/SCAN (pending_decider_outputs)\b/);
    expect(claim).toMatch(/SEARCH case_run USING/);
    expect(claim).toMatch(/SEARCH run USING/);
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
      expect(closeDetail).not.toMatch(/SCAN (pending_decider_outputs|pending)\b/);
      expect(closeDetail).toMatch(/SEARCH case_run USING/);
    }
    expect(plan(CLOSE_ORPHANED_SETTLED_PAYERS_SQL)).toMatch(/SEARCH payer USING/);
    expect(plan(CLOSE_ORPHANED_SETTLED_REQUEST_CASES_SQL)).toMatch(
      /SEARCH request_case USING (?:COVERING )?INDEX IX_paid_benchmark_request_cases_case/
    );
  });

  it('plans the orphan read and the guarded completion on indexes only', () => {
    const orphanRead = plan(LIST_ORPHANED_RUNNING_CASE_GENERATIONS_SQL);
    expect(orphanRead).not.toMatch(/SCAN (benchmark_case_runs|case_run)\b/);
    expect(orphanRead).not.toMatch(/SCAN (case_results|result)\b/);
    expect(orphanRead).not.toMatch(/SCAN (pending_decider_outputs|pending)\b/);
    expect(orphanRead).toMatch(
      /SEARCH case_run USING (?:COVERING )?INDEX IX_benchmark_case_runs_executor/
    );

    const completion = plan(COMPLETE_SETTLED_SCHEDULER_RUN_SQL);
    expect(completion).not.toMatch(/SCAN (scheduler_chunks|chunk|failed_chunk)\b/);
    expect(completion).not.toMatch(/SCAN (run_lane_failures|failure)\b/);
    expect(completion).not.toMatch(/SCAN (benchmark_case_runs|orphan)\b/);
    expect(completion).not.toMatch(/SCAN (case_results|result)\b/);
    expect(completion).not.toMatch(/SCAN (pending_decider_outputs|pending)\b/);
    expect(completion).toMatch(/SEARCH benchmark_runs USING/);
  });

  it('plans the scheduled-slot shortfall and the discarded-output close on indexes only', () => {
    const missing = plan(LANE_MISSING_SCHEDULED_CASE_COUNTS_SQL);
    expect(missing).not.toMatch(/SCAN (benchmark_runs|run)\b/);
    expect(missing).not.toMatch(/SCAN (scheduler_chunks|chunk)\b/);
    expect(missing).not.toMatch(/SCAN (case_results|cr)\b/);
    expect(missing).not.toMatch(/SCAN (benchmark_case_runs|case_run)\b/);
    expect(missing).toMatch(/SEARCH run USING/);
    expect(missing).toMatch(/SEARCH chunk USING/);
    expect(missing).toMatch(/SEARCH cr USING/);
    expect(missing).toMatch(/SEARCH case_run USING/);

    for (const sql of [
      CLOSE_DISCARDED_CASE_RUN_SQL,
      CLOSE_DISCARDED_PAYERS_SQL,
      CLOSE_DISCARDED_REQUEST_CASES_SQL,
    ]) {
      const closeDetail = plan(sql);
      expect(closeDetail).not.toMatch(/SCAN (benchmark_case_runs|case_run)\b/);
      expect(closeDetail).not.toMatch(/SCAN (benchmark_case_payers|payer)\b/);
      expect(closeDetail).not.toMatch(/SCAN (paid_benchmark_request_cases|request_case)\b/);
      expect(closeDetail).not.toMatch(/SCAN (case_results|result)\b/);
      expect(closeDetail).not.toMatch(/SCAN (scheduler_chunks|chunk)\b/);
      expect(closeDetail).not.toMatch(/SCAN (run_lane_failures|failure)\b/);
      expect(closeDetail).not.toMatch(/SCAN (benchmark_runs|run)\b/);
    }
    expect(plan(CLOSE_DISCARDED_CASE_RUN_SQL)).toMatch(/SEARCH benchmark_case_runs USING/);
    expect(plan(CLOSE_DISCARDED_PAYERS_SQL)).toMatch(/SEARCH benchmark_case_payers USING/);
    expect(plan(CLOSE_DISCARDED_REQUEST_CASES_SQL)).toMatch(
      /SEARCH paid_benchmark_request_cases USING/
    );
  });

  it('plans the live pending recovery reads on indexes only', () => {
    const live = plan(LIST_LIVE_PENDING_RECOVERY_FOR_RUN_SQL);
    expect(live).not.toMatch(/SCAN (benchmark_case_runs|case_run)\b/);
    expect(live).not.toMatch(/SCAN (case_results|result)\b/);
    expect(live).not.toMatch(/SCAN (pending_decider_outputs|pending)\b/);
    expect(live).toMatch(
      /SEARCH case_run USING (?:COVERING )?INDEX IX_benchmark_case_runs_executor/
    );
    expect(live).toMatch(/SEARCH result USING/);
    expect(live).toMatch(/SEARCH pending(?: EXISTS)? USING/);

    const needed = plan(NEEDS_PENDING_OUTPUT_RECOVERY_SQL);
    expect(needed).not.toMatch(/SCAN (benchmark_runs|run)\b/);
    expect(needed).not.toMatch(/SCAN (scheduler_chunks|chunk|failed_chunk)\b/);
    expect(needed).not.toMatch(/SCAN (run_lane_failures|failure)\b/);
    expect(needed).not.toMatch(/SCAN (pending_decider_outputs|pending)\b/);
    expect(needed).not.toMatch(/SCAN (case_results)\b/);
    expect(needed).toMatch(/SEARCH run USING/);

    const list = plan(LIST_PENDING_OUTPUT_RECOVERIES_SQL);
    expect(list).not.toMatch(/SCAN (benchmark_runs|run)\b/);
    expect(list).not.toMatch(/SCAN (pending_decider_outputs|p)\b/);
    expect(list).not.toMatch(/SCAN (scheduler_chunks|chunk|failed_chunk)\b/);
    expect(list).not.toMatch(/SCAN (run_lane_failures|f)\b/);
    expect(list).not.toMatch(/SCAN (case_results|r)\b/);
    expect(list).not.toMatch(/SCAN (benchmark_case_runs|case_run)\b/);
    expect(list).toMatch(/SEARCH run USING/);
    expect(list).toMatch(/SEARCH case_run USING/);
  });
});
