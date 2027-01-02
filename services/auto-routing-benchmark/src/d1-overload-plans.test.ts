/**
 * Real SQLite regression suite for the D1-overload fixes.
 *
 * Every assertion runs the production statement against the same migrations the Worker
 * applies, and the query-plan assertions fail if a rewrite stops using the primary key or
 * the index it was introduced for. The plan checks are the load bound: a scan is the bug.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import type { HonoEnv } from './hono-env';
import {
  acceptPaidAttemptUsageStatements,
  advanceStagedSlotsStatement,
  closeTerminalIncompletePaidRequestStatements,
  completePaidBenchmarkRequestStatements,
  enqueuePaidCaseBatchStatements,
  failUnavailablePaidRequestStatements,
  failUnreconciledServingPairStatements,
  platformCoverageStatements,
  readActiveRequestLiveness,
  readActiveRequestLivenessBatch,
  readLiveRequestPairStatement,
  readPaidBenchmarkProgress,
  readPaidBenchmarkRequest,
  readReusedRequestPairStatement,
  type PaidBenchmarkRequestRow,
  type PaidCaseKey,
} from './paid-case-store';
import {
  LANE_CANCELLED_CASE_COUNTS_SQL,
  LIST_PENDING_OUTPUT_RECOVERIES_SQL,
  countCurrentProfilesByStatus,
  countRequeueableCurrentProfiles,
  exactPairKey,
  getClassifierWinner,
  getConfigRows,
  getRoutingCaseResultsForEntries,
  getLatestRoutingTable,
  getLatestRoutingTablePublication,
  getLatestSummariesByModel,
  laneCancelledCaseCounts,
  listPaidRequestedPairs,
  listLatestBenchmarkSummariesForRouters,
  listPendingCurrentProfiles,
  listRuns,
  markProfilesFailedForEntries,
  markProfilesFailedForRun,
  markProfilesReadyForEntries,
  markProfilesReadyForRun,
  quarantineProfileClaimsForRuns,
  releaseProfileClaims,
  releaseProfileClaimsForEntries,
  releaseUncommittedRunClaimsStatement,
  requeueRetryableCurrentProfiles,
  syncPlatformRegistryRows,
} from './db';
import {
  buildPendingUpsertValues,
  chargedEventInsertStatement,
  pendingRegisterUpsertStatement,
} from './profiles';
import { applyProbeActivations } from './probe-activation';
import { COPIED_VALID_CASE_SLOTS_SQL } from './profile-failure-history';
import { LIVE_BENCHMARK_CHUNK_STATUS_SQL } from './profile-entry-claims';
import { ACTIVE_MEASUREMENT_REVISION, deciderCasesForRouter } from './measurement-revision';
import { dispatchScheduler, paidRunIdForRequest } from './run';
import { LANE_MISSING_SCHEDULED_CASE_COUNTS_SQL, SCHEDULER_LIVE_SQL } from './scheduler';
import {
  finishPaidBenchmarkRequest,
  progressFor,
  reconcilePaidPayerReceipts,
  stagePaidBenchmarkRequest,
} from './paid-benchmark';
import { isD1OverloadError } from './error-log';
import { benchmarkErrorHandler } from './index';
import {
  listPaidBenchmarkAdminRequests,
  readPaidBenchmarkAdminProgress,
} from './paid-benchmark-admin';
import {
  readPairsPendingOutputs,
  readPairsStoredDraws,
  type PaidBenchmarkPlan,
} from './paid-benchmark-plan';
import { checkPaidCaseAdmission } from './cli-runner';

const AT = '2026-12-01T00:00:00.000Z';
const ENGINE = 'engine-test';

let sqlite: DatabaseSync;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  applyBenchmarkMigrations(sqlite);
});

afterEach(() => {
  sqlite.close();
});

/** The `EXPLAIN QUERY PLAN` details of one statement, newline-joined. */
function plan(sql: string): string {
  return (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map(row => row.detail)
    .join('\n');
}

const WORK_COUNT_PY = `import sqlite3, sys, json
connection = sqlite3.connect(sys.argv[1])
sql = sys.argv[2]
params = json.loads(sys.argv[3])
steps = [0]
def progress():
    steps[0] += 1
    return 0
connection.set_progress_handler(progress, 1)
connection.execute(sql, params).fetchall()
print(steps[0])
`;

function pythonWorkCount(filePath: string, sql: string, params: unknown[]): number {
  return Number(
    execFileSync('python3', ['-c', WORK_COUNT_PY, filePath, sql, JSON.stringify(params)], {
      encoding: 'utf8',
    }).trim()
  );
}

function recordingPlanD1(recorded: { sql: string; params: unknown[] }[]): D1Database {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
          return statement;
        },
        async all() {
          recorded.push({ sql, params });
          return { success: true, results: [], meta: { changes: 0, last_row_id: 0 } };
        },
        async first() {
          return null;
        },
        async raw() {
          return [];
        },
        async run() {
          return { success: true, results: [], meta: { changes: 0, last_row_id: 0 } };
        },
      };
      return statement as unknown as D1PreparedStatement;
    },
  } as unknown as D1Database;
}

/**
 * The five-column case-run key access. SQLite reports the composite primary key as
 * `PRIMARY KEY` on a WITHOUT ROWID table and as its autoindex on a rowid table; both
 * are one equality seek over the full key, which is the load bound this suite checks.
 */
function expectCaseRunKeySeek(detail: string, alias: string): void {
  expect(detail).toMatch(
    new RegExp(
      `SEARCH ${alias} USING (?:PRIMARY KEY|INDEX sqlite_autoindex_benchmark_case_runs_1) ` +
        '\\(engine_identity=\\? AND model=\\? AND variant=\\? AND rep=\\? AND case_id=\\?\\)'
    )
  );
}

/** A D1 binding that records every statement it is asked to prepare. */
function capturingD1(captured: string[]): D1Database {
  const base = sqliteD1(sqlite);
  const proxy = new Proxy(base, {
    get(target, property) {
      if (property === 'prepare')
        return (sql: string) => {
          captured.push(sql);
          return target.prepare(sql);
        };
      return Reflect.get(target, property);
    },
  });
  return proxy as D1Database;
}

function insertRun(
  id: string,
  options: {
    purpose?: 'platform' | 'user';
    kind?: 'decider' | 'classifier';
    status?: string;
    startedAt?: string;
    completedAt?: string | null;
    engineIdentity?: string;
    repetitions?: number;
  } = {}
): void {
  sqlite
    .prepare(
      `INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at, completed_at,
        min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
        measurement_revision, admission_marker
      ) VALUES (?, 'efficient', ?, ?, ?, ?, ?, 0.7, 3, 4, ?, ?, ?, ?)`
    )
    .run(
      id,
      options.kind ?? 'decider',
      options.purpose ?? 'user',
      options.status ?? 'running',
      options.startedAt ?? AT,
      options.completedAt ?? null,
      options.repetitions ?? 1,
      options.engineIdentity ?? ENGINE,
      ACTIVE_MEASUREMENT_REVISION,
      crypto.randomUUID()
    );
}

function insertChunk(
  id: string,
  input: { runId: string; model: string; caseIds: string; status?: string }
): void {
  sqlite
    .prepare(
      `INSERT INTO scheduler_chunks (
        id, run_id, model, variant, providers, rep, chunk, case_ids, status,
        token, slot, lease_until, available_at, attempts
      ) VALUES (?, ?, ?, '', '[]', 0, 0, ?, ?, NULL, NULL, 0, 0, 0)`
    )
    .run(id, input.runId, input.model, input.caseIds, input.status ?? 'completed');
}

function insertCaseRun(input: {
  engineIdentity?: string;
  model: string;
  rep?: number;
  caseId: string;
  status: string;
  resultUsable?: number;
  platformCovered?: number;
  executorRunId?: string | null;
  executorToken?: string | null;
}): void {
  sqlite
    .prepare(
      `INSERT INTO benchmark_case_runs (
        engine_identity, model, variant, rep, case_id, status, generation,
        executor_run_id, executor_token, platform_covered, result_usable,
        created_at, updated_at
      ) VALUES (?, ?, '', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.engineIdentity ?? ENGINE,
      input.model,
      input.rep ?? 0,
      input.caseId,
      input.status,
      input.executorRunId ?? null,
      input.executorToken ?? null,
      input.platformCovered ?? 0,
      input.resultUsable ?? 0,
      AT,
      AT
    );
}

function insertProfile(input: {
  model: string;
  variant?: string;
  status: string;
  runId?: string | null;
  platformRequested?: number;
}): void {
  sqlite
    .prepare(
      `INSERT INTO benchmark_profiles (
        model, router, variant, engine_identity, repetitions, status, run_id,
        requested_at, updated_at, completed_at, platform_requested
      ) VALUES (?, 'efficient', ?, ?, 1, ?, ?, ?, ?, NULL, ?)`
    )
    .run(
      input.model,
      input.variant ?? '',
      ENGINE,
      input.status,
      input.runId ?? null,
      AT,
      AT,
      input.platformRequested ?? 0
    );
}

function insertCaseResult(runId: string, model: string, caseId: string): void {
  sqlite
    .prepare(
      `INSERT INTO case_results (
        run_id, model, variant, case_id, route_key, score, latency_ms, cost_usd,
        error, rep, timed_out, exit_code, prompt_revision
      ) VALUES (?, ?, '', ?, 'debugging/bug_fixing', 1, 10, 0, NULL, 0, 0, 0, 2)`
    )
    .run(runId, model, caseId);
}

function bitset(bits: number, value: boolean): string {
  const bytes = new Uint8Array(Math.max(1, Math.ceil(bits / 8)));
  if (value) bytes.fill(0xff);
  return Buffer.from(bytes).toString('base64');
}

function insertRequest(
  id: string,
  options: { status: string; planCases: number; routerId?: string }
): void {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_requests (
        id, owner_type, owner_id, router, router_id, pool_version, engine_identity, status,
        quote_id, estimate_microdollars, maximum_microdollars, charged_microdollars,
        plan_cases, staged_cases, actor_user_id, context, created_at, updated_at, activated_at
      ) VALUES (?, 'user', 'user-1', 'efficient', ?, 'pool-v1', ?, ?, 'quote-1', 0, 0, 0,
        ?, ?, 'user-1', '{}', ?, ?, ?)`
    )
    .run(
      id,
      options.routerId ?? `router-${id}`,
      ENGINE,
      options.status,
      options.planCases,
      options.status === 'active' ? options.planCases : 0,
      AT,
      AT,
      options.status === 'active' ? AT : null
    );
}

function insertRequestCase(
  requestId: string,
  input: { model: string; caseId: string; status: string; rep?: number; generation?: number }
): void {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_request_cases (
        request_id, engine_identity, model, variant, rep, case_id, status,
        generation, covered_by_kilo, charged_microdollars, reason, updated_at
      ) VALUES (?, ?, ?, '', ?, ?, ?, ?, 0, 0, NULL, ?)`
    )
    .run(
      requestId,
      ENGINE,
      input.model,
      input.rep ?? 0,
      input.caseId,
      input.status,
      input.generation ?? 1,
      AT
    );
}

function key(model: string, caseId: string): PaidCaseKey {
  return { engineIdentity: ENGINE, model, variant: '', rep: 0, caseId };
}

describe('lane cancelled accounting', () => {
  it('seeks all five case-run PK columns after the planned slots', async () => {
    insertRun('run-1', { status: 'running' });
    insertChunk('chunk-a', {
      runId: 'run-1',
      model: 'vendor/alpha',
      caseIds: JSON.stringify(['case-a', 'case-b']),
    });
    insertChunk('chunk-b', {
      runId: 'run-1',
      model: 'vendor/beta',
      caseIds: JSON.stringify(['case-a']),
    });
    insertCaseRun({ model: 'vendor/alpha', caseId: 'case-a', status: 'cancelled' });
    insertCaseRun({ model: 'vendor/alpha', caseId: 'case-b', status: 'paused' });
    insertCaseRun({ model: 'vendor/beta', caseId: 'case-a', status: 'cancelled' });

    const detail = plan(LANE_CANCELLED_CASE_COUNTS_SQL);
    expectCaseRunKeySeek(detail, 'case_run');
    expect(detail).not.toContain('SCAN case_run');
    // The planned slots drive the join: the case-run seek must come after them.
    expect(detail.indexOf('SCAN planned')).toBeGreaterThanOrEqual(0);
    expect(detail.indexOf('SCAN planned')).toBeLessThan(detail.indexOf('SEARCH case_run'));

    const counts = await laneCancelledCaseCounts(sqliteD1(sqlite), 'run-1');
    expect(counts.get(JSON.stringify(['vendor/alpha', '', 0]))).toBe(2);
    expect(counts.get(JSON.stringify(['vendor/beta', '', 0]))).toBe(1);
  });
});

describe('platform coverage latch', () => {
  it('latches every uncovered live slot of the pair once and then writes nothing', async () => {
    insertRun('run-1', { status: 'running' });
    insertCaseRun({ model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    insertCaseRun({ model: 'vendor/alpha', caseId: 'case-b', status: 'running' });
    insertProfile({ model: 'vendor/alpha', status: 'pending', platformRequested: 1 });
    const db = sqliteD1(sqlite);
    const membership = {
      router: 'efficient' as const,
      engineIdentity: ENGINE,
      model: 'vendor/alpha',
      variant: '',
      repetitions: 1,
    };

    const first = await db.batch(platformCoverageStatements(db, { membership }));
    expect(first[0]?.meta.changes).toBe(2);
    const second = await db.batch(platformCoverageStatements(db, { membership }));
    expect(second[0]?.meta.changes).toBe(0);

    insertCaseRun({ model: 'vendor/beta', caseId: 'case-b', status: 'queued' });
    const keyForm = platformCoverageStatements(db, { key: key('vendor/beta', 'case-b') });
    expect((await db.batch(keyForm))[0]?.meta.changes).toBe(1);
    expect(
      (await db.batch(platformCoverageStatements(db, { key: key('vendor/beta', 'case-b') })))[0]
        ?.meta.changes
    ).toBe(0);
  });

  it('uses the uncovered index and evaluates the membership probe once', () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    platformCoverageStatements(db, {
      membership: {
        router: 'efficient',
        engineIdentity: ENGINE,
        model: 'vendor/alpha',
        variant: '',
        repetitions: 1,
      },
    });
    const detail = plan(captured[0] as string);
    expect(detail).toContain('IX_benchmark_case_runs_uncovered');
    expect(detail).toContain('SCALAR SUBQUERY');
    expect(detail).not.toContain('CORRELATED SCALAR SUBQUERY');
  });

  it('keeps the key form a one-row primary-key seek', () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    platformCoverageStatements(db, { key: key('vendor/alpha', 'case-a') });
    expectCaseRunKeySeek(plan(captured[0] as string), 'benchmark_case_runs');
  });
});

describe('paid staging', () => {
  function twoPairPlan(): PaidBenchmarkPlan {
    const cases = ['case-a', 'case-b'];
    return {
      version: 1,
      router: 'efficient',
      engineIdentity: ENGINE,
      revision: ACTIVE_MEASUREMENT_REVISION,
      repetitions: 1,
      caseIds: cases,
      pairs: [
        {
          model: 'vendor/serving',
          variant: '',
          serving: true,
          missing: bitset(2, false),
          covered: bitset(2, false),
          cost: [0, 0],
        },
        {
          model: 'vendor/covered',
          variant: '',
          serving: false,
          missing: bitset(2, true),
          covered: bitset(2, true),
          cost: [1, 1],
        },
      ],
      counts: { reused: 0, covered: 2, shared: 0, exclusive: 2 },
      estimateMicrodollars: 2,
      maximumMicrodollars: 2,
      aliases: [],
      projectId: 'bench-pool-project',
    };
  }

  function wideSinglePairPlan(cases: number): PaidBenchmarkPlan {
    const caseIds = Array.from({ length: cases }, (_, index) => `case-${index}`);
    return {
      version: 1,
      router: 'efficient',
      engineIdentity: ENGINE,
      revision: ACTIVE_MEASUREMENT_REVISION,
      repetitions: 1,
      caseIds,
      pairs: [
        {
          model: 'vendor/serving',
          variant: '',
          serving: false,
          missing: bitset(cases, true),
          covered: bitset(cases, false),
          cost: Array.from({ length: cases }, () => 1),
        },
      ],
      counts: { reused: 0, covered: 0, shared: 0, exclusive: cases },
      estimateMicrodollars: cases,
      maximumMicrodollars: cases,
      aliases: [],
      projectId: 'bench-pool-project',
    };
  }

  it('advances one staging slice with primary-key seeks and no request-row scan', () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    advanceStagedSlotsStatement(db, {
      requestId: 'request-1',
      cases: [key('vendor/alpha', 'case-a')],
      start: 0,
      now: Date.parse(AT),
    });
    const detail = plan(captured[0] as string);
    expect(detail).toMatch(
      /SEARCH rc USING (?:PRIMARY KEY|(?:COVERING )?INDEX sqlite_autoindex_paid_benchmark_request_cases_1) \(request_id=\? AND engine_identity=\? AND model=\? AND variant=\? AND rep=\? AND case_id=\?\)/
    );
    expect(detail).not.toMatch(/^SCAN (?:rc|paid_benchmark_request_cases)\b/m);
  });

  it('caches per-pair evidence across slices of one staging pass', async () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    insertRequest('request-1', { status: 'preparing', planCases: 174 });
    const staged = await stagePaidBenchmarkRequest(
      { BENCH_DB: db } as unknown as Parameters<typeof stagePaidBenchmarkRequest>[0],
      { id: 'request-1', plan_cases: 174, staged_cases: 0 } as PaidBenchmarkRequestRow,
      wideSinglePairPlan(174),
      { budgetSlots: 174, now: Date.parse(AT) }
    );
    expect(staged).toEqual({ status: 'staged', staged: 174, total: 174, complete: true });
    expect(captured.filter(sql => sql.includes('case_results AS source'))).toHaveLength(1);
    expect(captured.filter(sql => sql.includes('pending_decider_outputs AS source'))).toHaveLength(
      1
    );
  });

  it('drops cached pair evidence when concurrent staging jumps the cursor', async () => {
    const captured: string[] = [];
    const base = sqliteD1(sqlite);
    let jumped = false;
    const db = new Proxy(base, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            captured.push(sql);
            return target.prepare(sql);
          };
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            if (!jumped) {
              jumped = true;
              sqlite
                .prepare(
                  "UPDATE paid_benchmark_requests SET staged_cases = 250 WHERE id = 'request-1'"
                )
                .run();
            }
            return target.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    insertRequest('request-1', { status: 'preparing', planCases: 300 });
    const staged = await stagePaidBenchmarkRequest(
      { BENCH_DB: db } as unknown as Parameters<typeof stagePaidBenchmarkRequest>[0],
      { id: 'request-1', plan_cases: 300, staged_cases: 0 } as PaidBenchmarkRequestRow,
      wideSinglePairPlan(300),
      { budgetSlots: 200, now: Date.parse(AT) }
    );
    expect(staged).toEqual({ status: 'staged', staged: 300, total: 300, complete: true });
    // The cursor jump invalidated the first window's cached draws, so a fresh read ran.
    expect(captured.filter(sql => sql.includes('case_results AS source'))).toHaveLength(2);
  });
  it('writes one reused batch and one recount per slice and returns the exact count', async () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    insertRequest('request-1', { status: 'preparing', planCases: 4 });
    insertProfile({ model: 'vendor/covered', status: 'pending', platformRequested: 1 });

    const staged = await stagePaidBenchmarkRequest(
      { BENCH_DB: db } as unknown as Parameters<typeof stagePaidBenchmarkRequest>[0],
      { id: 'request-1', plan_cases: 4 } as PaidBenchmarkRequestRow,
      twoPairPlan(),
      { budgetSlots: 100, now: Date.parse(AT) }
    );

    expect(staged).toEqual({ status: 'staged', staged: 4, total: 4, complete: true });
    const rows = sqlite
      .prepare(
        `SELECT model, status, covered_by_kilo FROM paid_benchmark_request_cases
        WHERE request_id = 'request-1' ORDER BY model, case_id`
      )
      .all() as { model: string; status: string; covered_by_kilo: number }[];
    expect(
      rows.filter(row => row.model === 'vendor/serving').every(row => row.status === 'reused')
    ).toBe(true);
    expect(
      rows
        .filter(row => row.model === 'vendor/covered')
        .every(row => row.status === 'queued' && row.covered_by_kilo === 1)
    ).toBe(true);

    const state = sqlite
      .prepare('SELECT staged_cases, last_staged_at FROM paid_benchmark_requests WHERE id = ?')
      .get('request-1') as { staged_cases: number; last_staged_at: string | null };
    expect(state.staged_cases).toBe(4);
    expect(state.last_staged_at).not.toBeNull();

    // Reused slots travel as one INSERT … SELECT; one bounded advance runs for the slice.
    expect(
      captured.filter(sql => sql.includes('INSERT INTO paid_benchmark_request_cases'))
    ).toHaveLength(2);
    expect(captured.filter(sql => sql.includes('WITH staged AS'))).toHaveLength(1);
    expect(captured.filter(sql => sql.includes('WITH counts AS'))).toHaveLength(0);
    expect(
      captured.filter(sql =>
        sql.includes('SELECT status, COUNT(*) AS count FROM paid_benchmark_request_cases')
      )
    ).toHaveLength(0);
  });
});

describe('paid case-run writes', () => {
  it('drives the reclaim UPDATE from the selected primary keys', () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    enqueuePaidCaseBatchStatements(db, {
      requestId: 'request-1',
      cases: [key('vendor/alpha', 'case-a')],
      reclaim: true,
    });
    const reclaim = captured.find(sql => sql.includes('UPDATE benchmark_case_runs'));
    expect(reclaim).toBeDefined();
    const detail = plan(reclaim as string);
    expectCaseRunKeySeek(detail, 'case_run');
    expect(detail).not.toContain('IX_benchmark_case_runs_status');
  });

  it('touches no case run while the terminal-incomplete guard defers', async () => {
    insertRun('run-1', { status: 'failed' });
    insertRun('executor-run', { status: 'running' });
    insertRequest('request-1', { status: 'active', planCases: 1 });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    insertCaseRun({
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'queued',
      executorRunId: 'executor-run',
      executorToken: 'token-1',
    });
    // A live profile under a running run still owns the pair, so the close must defer.
    insertProfile({ model: 'vendor/alpha', status: 'running', runId: 'executor-run' });
    const db = sqliteD1(sqlite);

    const deferred = await db.batch(
      closeTerminalIncompletePaidRequestStatements(db, {
        requestId: 'request-1',
        router: 'efficient',
        runId: 'run-1',
        currentEngineIdentity: ENGINE,
        reason: 'terminal',
        now: Date.parse(AT),
      })
    );
    // The guarded request update is the fourth statement (two display syncs and the
    // copied-result promotion precede it).
    expect(deferred[3]?.meta.changes).toBe(0);
    expect(
      sqlite.prepare("SELECT status FROM benchmark_case_runs WHERE case_id = 'case-a'").get()
    ).toEqual({ status: 'queued' });

    // With the live owner gone, the same batch closes the request and cancels the slot.
    sqlite
      .prepare("UPDATE benchmark_profiles SET status = 'pending' WHERE model = 'vendor/alpha'")
      .run();
    const closed = await db.batch(
      closeTerminalIncompletePaidRequestStatements(db, {
        requestId: 'request-1',
        router: 'efficient',
        runId: 'run-1',
        currentEngineIdentity: ENGINE,
        reason: 'terminal',
        now: Date.parse(AT),
      })
    );
    expect(closed[3]?.meta.changes).toBe(1);
    expect(
      sqlite
        .prepare("SELECT status, settlement_id FROM benchmark_case_runs WHERE case_id = 'case-a'")
        .get()
    ).toEqual({ status: 'cancelled', settlement_id: 'close:request-1' });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM paid_benchmark_cancellations').get()).toEqual({
      n: 1,
    });
  });
});

describe('new indexes serve their production queries', () => {
  it('keeps the canonical live-chunk status filter aligned across index DDL and scheduler SQL', () => {
    expect(LIVE_BENCHMARK_CHUNK_STATUS_SQL).toBe("IN ('queued', 'active')");
    for (const name of ['UQ_scheduler_chunks_live_slot', 'IX_scheduler_chunks_live_pair']) {
      const index = sqlite
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(name) as { sql: string } | undefined;
      expect(index?.sql).toContain(
        `WHERE "scheduler_chunks"."status" ${LIVE_BENCHMARK_CHUNK_STATUS_SQL}`
      );
    }
    expect(SCHEDULER_LIVE_SQL).toContain(`WHERE chunk.status ${LIVE_BENCHMARK_CHUNK_STATUS_SQL}`);
  });

  it('live-chunk guards use the live-pair partial index before and after ANALYZE', async () => {
    const index = sqlite
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'IX_scheduler_chunks_live_pair'"
      )
      .get() as { sql: string } | undefined;
    expect(index?.sql).toContain(
      'CREATE INDEX `IX_scheduler_chunks_live_pair` ON `scheduler_chunks` (`model`,`variant`,`run_id`,`status`)'
    );
    expect(index?.sql).toContain(`WHERE "scheduler_chunks"."status" IN ('queued', 'active')`);

    // Seed representative history so ANALYZE has statistics to plan with.
    for (let i = 0; i < 20; i++) {
      insertRun(`history-run-${i}`, { status: 'completed' });
      insertChunk(`history-chunk-${i}`, {
        runId: `history-run-${i}`,
        model: 'vendor/unrelated',
        caseIds: '[]',
        status: i % 2 === 0 ? 'completed' : 'failed',
      });
    }
    for (let i = 0; i < 4; i++) {
      insertRun(`live-run-${i}`, { status: 'running' });
      insertChunk(`live-chunk-${i}`, {
        runId: `live-run-${i}`,
        model: 'vendor/unrelated',
        caseIds: '[]',
        status: 'queued',
      });
    }
    sqlite
      .prepare(
        `INSERT INTO probe_activations (router, action, required_revision, model, variant,
          engine_identity, repetitions, requested_at)
         VALUES ('efficient', 'readmit', 0, 'vendor/alpha', '', ?, 1, ?)`
      )
      .run(ENGINE, AT);

    const current = { router: 'efficient' as const, engineIdentity: ENGINE, repetitions: 1 };
    const countCaptured: string[] = [];
    await countRequeueableCurrentProfiles(capturingD1(countCaptured), current, 'both');
    const requeueCaptured: string[] = [];
    await requeueRetryableCurrentProfiles(capturingD1(requeueCaptured), current, 'both');
    const activationCaptured: string[] = [];
    await applyProbeActivations(capturingD1(activationCaptured));
    const closeCaptured: string[] = [];
    closeTerminalIncompletePaidRequestStatements(capturingD1(closeCaptured), {
      requestId: 'request-1',
      router: 'efficient',
      runId: 'run-1',
      currentEngineIdentity: ENGINE,
      reason: 'terminal',
      now: Date.parse(AT),
    });

    const orm = drizzle({} as D1Database);
    const values = buildPendingUpsertValues({ model: 'vendor/alpha', variant: '' }, current, AT);
    const upsertSql = pendingRegisterUpsertStatement(orm, values).toSQL().sql;
    const chargedSql = chargedEventInsertStatement(orm, {
      owner_type: 'user',
      owner_id: 'owner-a',
      router: 'efficient',
      model: 'vendor/alpha',
      variant: '',
      engine_identity: ENGINE,
      repetitions: 1,
      admitted_at: AT,
    }).toSQL().sql;

    const noLiveStatements = [
      countCaptured.find(sql => sql.includes('live_chunk')),
      requeueCaptured.find(sql => sql.includes('live_chunk')),
      activationCaptured.find(
        sql => sql.toLowerCase().includes('update') && sql.includes('live_chunk')
      ),
      upsertSql,
      chargedSql,
    ];
    const closeSql = closeCaptured.find(sql => sql.includes('live_chunk'));
    for (const statement of [...noLiveStatements, closeSql]) {
      expect(statement).toBeDefined();
      expect(statement).toContain('scheduler_chunks AS live_chunk');
    }

    for (const analyzed of [false, true]) {
      if (analyzed) sqlite.exec('ANALYZE');
      for (const statement of noLiveStatements) {
        const detail = plan(statement as string);
        expect(detail).toContain(
          'SEARCH live_chunk USING COVERING INDEX IX_scheduler_chunks_live_pair ' +
            '(model=? AND variant=?)'
        );
        expect(detail).toContain(
          'SEARCH live_run USING INDEX sqlite_autoindex_benchmark_runs_1 (id=?)'
        );
        expect(detail).not.toMatch(/\bSCAN live_chunk\b/);
      }
      const closeDetail = plan(closeSql as string);
      expect(closeDetail).toContain(
        'SEARCH live_chunk USING COVERING INDEX IX_scheduler_chunks_live_pair ' +
          '(model=? AND variant=?)'
      );
      expect(closeDetail).toContain(
        'SEARCH chunk_run USING INDEX sqlite_autoindex_benchmark_runs_1 (id=?)'
      );
      expect(closeDetail).not.toMatch(/\bSCAN live_chunk\b/);
    }
  });
  it('routing table lookups seek the router/published_at index', async () => {
    const index = sqlite
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'IX_routing_tables_router_published_at'"
      )
      .get() as { sql: string } | undefined;
    expect(index?.sql).toContain(
      'CREATE INDEX `IX_routing_tables_router_published_at` ON `routing_tables` (`router`,`published_at`)'
    );

    const insert = sqlite.prepare(
      `INSERT INTO routing_tables (run_id, router, published_at, generated_at, min_accuracy,
        switch_cost_factor, source)
       VALUES (?, ?, ?, ?, 0.7, 3, 'benchmark')`
    );
    insert.run('efficient-old', 'efficient', '2026-11-01T00:00:00.000Z', AT);
    insert.run('efficient-new', 'efficient', '2026-12-01T00:00:00.000Z', AT);
    insert.run('frontier-newest', 'frontier', '2026-12-15T00:00:00.000Z', AT);

    const publicationCaptured: string[] = [];
    await expect(
      getLatestRoutingTablePublication(capturingD1(publicationCaptured), 'efficient')
    ).resolves.toEqual({ version: 'efficient-new', publishedAt: '2026-12-01T00:00:00.000Z' });
    const latestCaptured: string[] = [];
    await expect(
      getLatestRoutingTable(capturingD1(latestCaptured), 'efficient')
    ).resolves.toMatchObject({
      table: { version: 'efficient-new' },
      publishedAt: '2026-12-01T00:00:00.000Z',
      desiredPairs: null,
    });

    for (const sql of [publicationCaptured[0], latestCaptured[0]]) {
      expect(sql).toBeDefined();
      const detail = plan(sql as string);
      expect(detail).toContain(
        'SEARCH routing_tables USING INDEX IX_routing_tables_router_published_at (router=?)'
      );
      expect(detail).not.toMatch(/\bSCAN routing_tables\b/);
      expect(detail).not.toContain('TEMP B-TREE');
    }

    await expect(getLatestRoutingTablePublication(capturingD1([]), 'frontier')).resolves.toEqual({
      version: 'frontier-newest',
      publishedAt: '2026-12-15T00:00:00.000Z',
    });
    sqlite.prepare("DELETE FROM routing_tables WHERE router = 'frontier'").run();
    await expect(getLatestRoutingTablePublication(capturingD1([]), 'frontier')).resolves.toBeNull();
    await expect(getLatestRoutingTable(capturingD1([]), 'frontier')).resolves.toBeNull();
  });
  it('hot paid request reads stay on the primary key without touching receipts', async () => {
    const captured: string[] = [];
    await readPaidBenchmarkRequest(capturingD1(captured), 'request-1');
    expect(captured).toHaveLength(1);
    const detail = plan(captured[0] as string);
    expect(detail).toContain(
      'SEARCH paid_benchmark_requests USING INDEX ' +
        'sqlite_autoindex_paid_benchmark_requests_1 (id=?)'
    );
    expect(detail).not.toContain('paid_attempt_usage');
    expect(detail).not.toMatch(/\bSCAN paid_benchmark_requests\b/);
  });

  it('receipt acceptance uses the assignment index', () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    acceptPaidAttemptUsageStatements(db, {
      assignmentId: 'assignment-1',
      usageId: 'usage-1',
      microdollars: 1,
      expected: {
        owner: { ownerType: 'user', ownerId: 'user-1' },
        model: 'vendor/alpha',
        variant: '',
        caseId: 'case-a',
        generation: 1,
        projectId: 'project-1',
      },
    });
    expect(plan(captured[0] as string)).toContain('IX_paid_model_requests_assignment');
  });

  it('receipt acceptance writes only the canonical receipt and model-request transition', () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    acceptPaidAttemptUsageStatements(db, {
      assignmentId: 'assignment-1',
      usageId: 'usage-1',
      microdollars: 1,
      expected: {
        owner: { ownerType: 'user', ownerId: 'user-1' },
        model: 'vendor/alpha',
        variant: '',
        caseId: 'case-a',
        generation: 1,
        projectId: 'project-1',
      },
    });
    // No statement mirrors spend onto paid_benchmark_requests: receipts are canonical.
    expect(captured).toHaveLength(2);
    expect(captured.some(sql => sql.includes('UPDATE paid_benchmark_requests'))).toBe(false);
    const insert = plan(captured[0] as string);
    expect(insert).toContain(
      'SEARCH model USING INDEX IX_paid_model_requests_assignment (assignment_id=?)'
    );
    // Statement 1 transitions the model request by primary key.
    const applied = plan(captured[1] as string);
    expect(applied).toContain(
      'SEARCH paid_attempt_usage USING INDEX sqlite_autoindex_paid_attempt_usage_1 (usage_id=?)'
    );
    expect(applied).toContain('SEARCH paid_model_requests USING INDEX');
    expect(applied).not.toContain('IX_paid_attempt_usage_request');
    expect(applied).not.toContain('SCAN paid_attempt_usage');
  });

  it('request close drives case-run updates by primary key and seeks the settlement index', () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    completePaidBenchmarkRequestStatements(db, { requestId: 'request-1' });
    expect(captured).toHaveLength(6);
    const update = plan(captured[2] as string);
    expectCaseRunKeySeek(update, 'benchmark_case_runs');
    expect(update).not.toContain('IX_benchmark_case_runs_uncovered');
    expect(update).not.toContain('IX_benchmark_case_runs_status');
    const cancellation = plan(captured[3] as string);
    expect(cancellation).toContain(
      'SEARCH benchmark_case_runs USING INDEX IX_benchmark_case_runs_settlement (settlement_id=?)'
    );
  });

  it('guarded request failure seeks the settlement index for cancellation intents', () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    failUnavailablePaidRequestStatements(db, {
      requestId: 'request-1',
      runId: 'run-1',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      pairs: [{ model: 'vendor/alpha', variant: '' }],
      reason: 'unavailable',
    });
    expect(captured).toHaveLength(5);
    const cancellation = plan(captured[3] as string);
    expect(cancellation).toContain(
      'SEARCH run USING INDEX IX_benchmark_case_runs_settlement (settlement_id=?)'
    );
  });

  it('payer receipt reconciliation uses the admitted-owner index', async () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    await expect(
      reconcilePaidPayerReceipts(
        { BENCH_DB: db } as unknown as Parameters<typeof reconcilePaidPayerReceipts>[0],
        { ownerType: 'user', ownerId: 'user-1' }
      )
    ).resolves.toEqual({ recorded: 0, pending: 0, mismatched: 0 });
    expect(plan(captured[0] as string)).toContain('IX_paid_model_requests_admitted_owner');
  });

  it('progress pending count uses the admitted-pool index', async () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    insertRequest('request-1', { status: 'active', planCases: 0 });
    await readPaidBenchmarkProgress(db, { requestId: 'request-1' });
    const pending = captured.find(sql => sql.includes('owner_pending'));
    expect(pending).toBeDefined();
    expect(plan(pending as string)).toContain('IX_paid_model_requests_admitted_pool');
  });

  it('progress covered receipts gate on materialized request pairs by index', async () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    insertRequest('request-1', { status: 'active', planCases: 1 });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    await readPaidBenchmarkProgress(db, { requestId: 'request-1' });
    const covered = captured.find(sql => sql.includes('WITH RECURSIVE req_pairs'));
    expect(covered).toBeDefined();
    const detail = plan(covered as string);
    expect(detail).toContain('MATERIALIZE covered_pairs');
    expect(detail).toContain('IX_paid_benchmark_request_cases_pair');
    expect(detail).not.toMatch(/^SCAN (?:rc|live|paid_benchmark_request_cases)\b/m);
  });

  it('pair probes use the pair index and stay empty for an empty list', async () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    insertRequest('request-1', { status: 'active', planCases: 2 });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    const pairs = [
      { model: 'vendor/alpha', variant: '' },
      { model: 'vendor/alpha', variant: '' },
    ];
    const live = await readLiveRequestPairStatement(db, { requestId: 'request-1', pairs }).all<{
      model: string;
      variant: string;
    }>();
    expect(live.results).toEqual([{ model: 'vendor/alpha', variant: '' }]);
    expect(plan(captured[0] as string)).toContain('IX_paid_benchmark_request_cases_pair');

    const empty = await readReusedRequestPairStatement(db, {
      requestId: 'request-1',
      pairs: [],
    }).all();
    expect(empty.results).toEqual([]);

    const guardCaptured: string[] = [];
    const guardDb = capturingD1(guardCaptured);
    failUnreconciledServingPairStatements(guardDb, {
      requestId: 'request-1',
      pairs,
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
    });
    expect(plan(guardCaptured[0] as string)).toContain('IX_paid_benchmark_request_cases_pair');
  });

  it('the admin run list uses the router/started index', async () => {
    const captured: string[] = [];
    const db = capturingD1(captured);
    await listRuns(db, 20);
    const runList = captured.find(sql => /from\s+"?benchmark_runs"?/i.test(sql));
    expect(runList).toBeDefined();
    expect(plan(runList as string)).toContain('IX_benchmark_runs_router_started');
  });

  it('paid admission check seeks the running-only partial covering index', async () => {
    insertCaseRun({
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'running',
      executorRunId: 'run-1',
      executorToken: 'token-1',
    });
    const startedAt = '2026-12-01T00:00:00.000Z';
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET started_at = ?, generation = 4
         WHERE model = 'vendor/alpha' AND case_id = 'case-a'`
      )
      .run(startedAt);

    const captured: string[] = [];
    const db = capturingD1(captured);
    await expect(
      checkPaidCaseAdmission(db, {
        runId: 'run-1',
        model: 'vendor/alpha',
        variant: '',
        rep: 0,
        caseId: 'case-a',
        token: 'token-1',
        attemptStartedAt: Date.parse(startedAt),
        canonicalGeneration: 4,
        engineIdentity: ENGINE,
      })
    ).resolves.toEqual({ live: true, generation: 4 });

    const detail = plan(captured[0] as string);
    expect(detail).toContain('IX_benchmark_case_runs_executor_running');
    expect(detail).not.toMatch(/IX_benchmark_case_runs_executor(?!_running)/);
    expect(detail).toMatch(
      /SEARCH benchmark_case_runs USING (?:COVERING )?INDEX IX_benchmark_case_runs_executor_running/
    );
  });
});

describe('benchmark profile current-engine query plans', () => {
  const current = { router: 'efficient' as const, engineIdentity: ENGINE, repetitions: 1 };

  it('queue-drain pending listing seeks the current-status index without sorting', async () => {
    const captured: string[] = [];
    await listPendingCurrentProfiles(capturingD1(captured), current, 'user');
    const sql = captured.find(statement => /from\s+"benchmark_profiles"/i.test(statement));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toContain(
      'SEARCH benchmark_profiles USING INDEX IX_benchmark_profiles_current_status ' +
        '(router=? AND engine_identity=? AND repetitions=? AND status=?)'
    );
    expect(detail).not.toContain('TEMP B-TREE');
    expect(detail).not.toMatch(/\bSCAN benchmark_profiles\b/);
  });

  it('queue-drain pending listing keeps the index seek with a keyset cursor', async () => {
    const captured: string[] = [];
    await listPendingCurrentProfiles(capturingD1(captured), current, 'user', {
      limit: 100,
      after: {
        requested_at: '2026-01-01T00:00:00.000Z',
        model: 'vendor/model',
        variant: '',
      },
    });
    const sql = captured.find(statement => /from\s+"benchmark_profiles"/i.test(statement));
    expect(sql).toBeDefined();
    expect(sql).toMatch(/limit \?/i);
    const detail = plan(sql as string);
    expect(detail).toContain(
      'SEARCH benchmark_profiles USING INDEX IX_benchmark_profiles_current_status ' +
        '(router=? AND engine_identity=? AND repetitions=? AND status=?'
    );
    expect(detail).toContain('(requested_at,model,variant)>(?,?,?)');
    expect(detail).not.toContain('TEMP B-TREE');
    expect(detail).not.toMatch(/\bSCAN benchmark_profiles\b/);
  });

  it('status counts seek the current-status index and group without sorting', async () => {
    const captured: string[] = [];
    await countCurrentProfilesByStatus(capturingD1(captured), current, 'user', null);
    const sql = captured.find(statement => /from\s+"benchmark_profiles"/i.test(statement));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toContain(
      'SEARCH benchmark_profiles USING INDEX IX_benchmark_profiles_current_status ' +
        '(router=? AND engine_identity=? AND repetitions=?)'
    );
    expect(detail).not.toContain('TEMP B-TREE');
    expect(detail).not.toMatch(/\bSCAN benchmark_profiles\b/);
  });

  it('requeueable current-profile count seeks the current-status index', async () => {
    const captured: string[] = [];
    await countRequeueableCurrentProfiles(capturingD1(captured), current, 'both');
    const sql = captured.find(statement => /from\s+"benchmark_profiles"/i.test(statement));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toContain(
      'SEARCH benchmark_profiles USING INDEX IX_benchmark_profiles_current_status ' +
        '(router=? AND engine_identity=? AND repetitions=? AND status=?)'
    );
    expect(detail).not.toMatch(/\bSCAN benchmark_profiles\b/);
  });

  it('emits no write batch when the desired platform pairs match the flagged rows', async () => {
    const seedProfile = (model: string) =>
      sqlite
        .prepare(
          `INSERT INTO benchmark_profiles (
            router, model, variant, engine_identity, repetitions, status, run_id,
            requested_at, updated_at, completed_at, platform_requested
          ) VALUES ('efficient', ?, '', ?, 1, 'ready', 'run-ready', ?, ?, NULL, 1)`
        )
        .run(model, ENGINE, AT, AT);
    seedProfile('vendor/alpha');
    insertCaseRun({ model: 'vendor/beta', caseId: 'case-b', status: 'queued' });

    const captured: string[] = [];
    let batches = 0;
    const base = sqliteD1(sqlite);
    const db = new Proxy(base, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            captured.push(sql);
            return target.prepare(sql);
          };
        if (property === 'batch')
          return (statements: D1PreparedStatement[]) => {
            batches += 1;
            return target.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const current = { engineIdentity: ENGINE, repetitions: 1 };

    await syncPlatformRegistryRows(db, current, [{ model: 'vendor/alpha', variant: null }], AT);
    expect(batches).toBe(0);
    expect(captured.filter(sql => /^\s*(?:insert|update|delete)\b/i.test(sql))).toEqual([]);

    // Adding one pair claims only that pair and latches its live case run in the same batch.
    await syncPlatformRegistryRows(
      db,
      current,
      [
        { model: 'vendor/alpha', variant: null },
        { model: 'vendor/beta', variant: null },
      ],
      AT
    );
    expect(batches).toBe(1);
    // Only the newly added pair is claimed and latched; the already-flagged pair is untouched.
    expect(captured.filter(sql => /insert\s+into\s+"benchmark_profiles"/i.test(sql))).toHaveLength(
      1
    );
    expect(
      captured.filter(sql => /benchmark_case_runs\s+set\s+platform_covered/i.test(sql))
    ).toHaveLength(1);
    const addedRows = sqlite
      .prepare(
        "SELECT model, platform_requested FROM benchmark_profiles WHERE model = 'vendor/beta'"
      )
      .get();
    expect(addedRows).toEqual({ model: 'vendor/beta', platform_requested: 1 });
    const covered = sqlite
      .prepare(
        "SELECT platform_covered FROM benchmark_case_runs WHERE model = 'vendor/beta' AND case_id = 'case-b'"
      )
      .get();
    expect(covered).toEqual({ platform_covered: 1 });

    // Removing the pairs releases them without re-claiming a surviving pair.
    await syncPlatformRegistryRows(db, current, [], AT);
    expect(batches).toBe(2);
    expect(captured.filter(sql => /update\s+"benchmark_profiles"/i.test(sql)).length).toBe(2);
  });

  it('platform registry sync seeks the current-status index for flagged rows', async () => {
    const captured: string[] = [];
    await syncPlatformRegistryRows(capturingD1(captured), current, [], AT);
    const sql = captured.find(statement => /from\s+"benchmark_profiles"/i.test(statement));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toContain(
      'SEARCH benchmark_profiles USING INDEX IX_benchmark_profiles_current_status ' +
        '(router=? AND engine_identity=? AND repetitions=?)'
    );
    expect(detail).not.toMatch(/\bSCAN benchmark_profiles\b/);
  });
});

describe('config reads', () => {
  it('reads all three config tables in one D1 round trip', async () => {
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const result = await getConfigRows(db);
    expect(result).toEqual({ config: null, classifierModels: [], deciderModels: [] });
    expect(roundTrips).toBe(1);
  });
});

describe('dispatch isolation and completion accounting', () => {
  it('finalizes a settled user run with one cancelled-slot query and isolates a bad sibling', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-01-01T00:00:00.000Z')"
      )
      .run();
    // The healthy run: one cancelled slot and one measured slot, so the pair is released.
    insertRun('run-good', { purpose: 'user', status: 'running' });
    sqlite
      .prepare(
        "INSERT INTO run_models (run_id, model, variant, enqueued) VALUES ('run-good', 'vendor/alpha', '', 1)"
      )
      .run();
    sqlite.prepare("INSERT INTO scheduler_runs (run_id) VALUES ('run-good')").run();
    insertChunk('chunk-good', {
      runId: 'run-good',
      model: 'vendor/alpha',
      caseIds: JSON.stringify(['case-a', 'case-b']),
    });
    insertCaseRun({ model: 'vendor/alpha', caseId: 'case-a', status: 'cancelled' });
    insertCaseRun({ model: 'vendor/alpha', caseId: 'case-b', status: 'settled' });
    insertCaseResult('run-good', 'vendor/alpha', 'case-b');
    insertProfile({ model: 'vendor/alpha', status: 'running', runId: 'run-good' });
    // The bad run: a malformed chunk makes its accounting query throw.
    insertRun('run-bad', { purpose: 'user', status: 'running' });
    sqlite
      .prepare(
        "INSERT INTO run_models (run_id, model, variant, enqueued) VALUES ('run-bad', 'vendor/beta', '', 1)"
      )
      .run();
    sqlite.prepare("INSERT INTO scheduler_runs (run_id) VALUES ('run-bad')").run();
    insertChunk('chunk-bad', { runId: 'run-bad', model: 'vendor/beta', caseIds: 'not-json' });

    const captured: string[] = [];
    const db = capturingD1(captured);
    const env = {
      BENCH_DB: db,
      BENCH_QUEUE: { send: async () => {} },
      BENCHMARK_SCHEDULER_CONFIG: '{"slots":2}',
    } as unknown as Env;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchScheduler(env)).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }

    // The bad run failed its own finalization without blocking the healthy sibling.
    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'run-good'").get()).toEqual(
      { status: 'completed' }
    );
    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'run-bad'").get()).toEqual({
      status: 'running',
    });
    // The cancelled slot released the pair instead of ranking a gap.
    expect(
      sqlite
        .prepare("SELECT status, run_id FROM benchmark_profiles WHERE model = 'vendor/alpha'")
        .get()
    ).toEqual({ status: 'pending', run_id: null });
    // One batched accounting read per run (the healthy sibling and the isolated bad one),
    // carrying both the cancelled-slot and scheduled-slot shortfall queries, and none of
    // the retired per-model probes.
    expect(captured.filter(sql => sql === LANE_CANCELLED_CASE_COUNTS_SQL)).toHaveLength(2);
    expect(captured.filter(sql => sql === LANE_MISSING_SCHEDULED_CASE_COUNTS_SQL)).toHaveLength(2);
    expect(captured.filter(sql => sql.includes('AND chunk.model = ?'))).toHaveLength(0);
  });
});

describe('D1 overload surfacing', () => {
  function errorApp(path: string, error: Error) {
    const app = new Hono<HonoEnv>();
    app.onError(benchmarkErrorHandler);
    app.all(path, () => {
      throw error;
    });
    return app;
  }

  it('maps an overload hidden in the cause to a retryable 503', async () => {
    const err = new Error('Failed query: select "router" from "config_decider_models"', {
      cause: new Error(
        'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'
      ),
    });
    expect(isD1OverloadError(err)).toBe(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await errorApp('/admin/config', err).request('/admin/config');
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('5');
      expect(await response.json()).toEqual({
        error: 'Service temporarily overloaded',
        message: 'Benchmark database is temporarily overloaded; retry shortly.',
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('"event":"benchmark_d1_overloaded"')
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('recognises a queue-timeout or bare 7429 message as an overload', async () => {
    const variants = [
      'D1_ERROR: D1 DB is overloaded. Requests queued for too long. [code: 7429]',
      'D1_ERROR: [code: 7429]',
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const message of variants) {
        const err = new Error('Failed query: select * from "benchmark_case_runs"', {
          cause: new Error(message),
        });
        expect(isD1OverloadError(err)).toBe(true);
        const response = await errorApp('/admin/config', err).request('/admin/config');
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('5');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves a non-overload D1 fault as the generic 500', async () => {
    const err = new Error('Failed query: select * from "paid_benchmark_requests"', {
      cause: new Error('D1_ERROR: UNIQUE constraint failed: paid_benchmark_requests.id'),
    });
    expect(isD1OverloadError(err)).toBe(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await errorApp('/admin/config', err).request('/admin/config');
      expect(response.status).toBe(500);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"benchmark_d1_error"'));
    } finally {
      warn.mockRestore();
    }
  });

  it('does not read an overload out of a query wrapper or a bound parameter', async () => {
    // The wrapper repeats the SQL and its bound values; both fragments look like the driver's
    // overload signals, but only the driver error in `cause` can prove an overload.
    const err = new Error(
      'Failed query: select * from benchmark_runs where id = ?\nparams: [code: 7429] D1 DB is overloaded',
      { cause: new Error('D1_ERROR: UNIQUE constraint failed: benchmark_runs.id') }
    );
    expect(isD1OverloadError(err)).toBe(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await errorApp('/admin/runs/:runId/cancel', err).request(
        '/admin/runs/org_sensitive_owner_98765/cancel'
      );
      expect(response.status).toBe(500);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs only the registered route and the driver code, never a path or bound value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const overload = new Error(
        'Failed query: select * from benchmark_runs where owner_id = ?\nparams: org_sensitive_owner_98765 [code: 7429] D1 DB is overloaded',
        { cause: new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.') }
      );
      const overloadResponse = await errorApp('/admin/runs/:runId/cancel', overload).request(
        '/admin/runs/org_sensitive_owner_98765/cancel'
      );
      expect(overloadResponse.status).toBe(503);
      const driverFault = new Error(
        'Failed query: update paid_benchmark_requests set status = ?\nparams: org_sensitive_owner_98765',
        { cause: new Error('D1_ERROR: UNIQUE constraint failed: paid_benchmark_requests.id') }
      );
      const faultResponse = await errorApp('/admin/runs/:runId/cancel', driverFault).request(
        '/admin/runs/org_sensitive_owner_98765/cancel'
      );
      expect(faultResponse.status).toBe(500);

      const logs = warn.mock.calls.map(([line]) => String(line)).join('\n');
      expect(logs).not.toContain('org_sensitive_owner_98765');
      expect(logs).not.toContain('Failed query');
      expect(logs).toContain('"event":"benchmark_d1_overloaded"');
      expect(logs).toContain('"event":"benchmark_d1_error"');
      expect(logs).toContain('"route":"/admin/runs/:runId/cancel"');
      expect(logs).toContain('"cause":"d1_overloaded"');
      expect(logs).toContain('"code":"D1_ERROR"');
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the SQL and bound values out of the 500 body and the error log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fault = new Error(
        'Failed query: select * from benchmark_runs where owner_id = ?\nparams: org_sensitive_owner_98765',
        { cause: new Error('D1_ERROR: no such column: owner_id') }
      );
      const response = await errorApp('/admin/config', fault).request('/admin/config');
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(JSON.parse(body)).toEqual({ error: 'Internal server error' });

      expect(error).toHaveBeenCalledOnce();
      const output = JSON.stringify([error.mock.calls, warn.mock.calls]);
      expect(output).toContain('Database query failed (D1_ERROR)');
      expect(output).not.toContain('org_sensitive_owner_98765');
      expect(output).not.toContain('benchmark_runs');
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('emits one structured event for a generic 500 with the registered route', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await errorApp('/admin/runs/:runId/cancel', new TypeError('boom')).request(
        '/admin/runs/org_sensitive_owner_98765/cancel'
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });

      expect(error).toHaveBeenCalledOnce();
      const event = JSON.parse(String(error.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(event).toMatchObject({
        event: 'benchmark_unhandled_error',
        route: '/admin/runs/:runId/cancel',
        status_code: 500,
        error_class: 'TypeError',
        error_code: null,
        error: 'boom',
      });
      expect(JSON.stringify(event)).not.toContain('org_sensitive_owner_98765');
    } finally {
      error.mockRestore();
    }
  });

  it('classifies a D1 driver fault and keeps the query and bound values redacted', async () => {
    class DrizzleQueryError extends Error {}
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fault = new DrizzleQueryError(
        'Failed query: select * from benchmark_runs where owner_id = ?\nparams: org_sensitive_owner_98765',
        { cause: new Error('D1_ERROR: no such column: owner_id') }
      );
      const response = await errorApp('/admin/config', fault).request('/admin/config');
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"benchmark_d1_error"'));
      expect(error).toHaveBeenCalledOnce();
      const event = JSON.parse(String(error.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(event).toMatchObject({
        event: 'benchmark_unhandled_error',
        route: '/admin/config',
        status_code: 500,
        error_class: 'DrizzleQueryError',
        error_code: 'D1_ERROR',
        error: 'Database query failed (D1_ERROR)',
      });
      expect(event.stack).toBeUndefined();
      const output = JSON.stringify(event);
      expect(output).not.toContain('org_sensitive_owner_98765');
      expect(output).not.toContain('benchmark_runs');
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('bounds custom error classes and ignores custom error codes', async () => {
    class UpstreamProviderError extends Error {
      code = 'CUSTOM_SQLITE_CODE';
    }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await errorApp(
        '/admin/config',
        new UpstreamProviderError('provider rejected request')
      ).request('/admin/config');
      expect(response.status).toBe(500);

      expect(error).toHaveBeenCalledOnce();
      const event = JSON.parse(String(error.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(event).toMatchObject({
        event: 'benchmark_unhandled_error',
        route: '/admin/config',
        status_code: 500,
        error_class: 'UnknownError',
        error_code: null,
        error: 'provider rejected request',
      });
      const output = JSON.stringify(event);
      expect(output).not.toContain('UpstreamProviderError');
      expect(output).not.toContain('CUSTOM_SQLITE_CODE');
    } finally {
      error.mockRestore();
    }
  });
});

function dispatchEnv(db: D1Database): Env {
  return {
    BENCH_DB: db,
    BENCH_QUEUE: { send: async () => {} },
    BENCHMARK_SCHEDULER_CONFIG: '{"slots":2}',
  } as unknown as Env;
}

/**
 * A binding whose only failing batch is the copied-slot statement, so the plain case
 * results read still succeeds and the finalization must fall back to it.
 */
function copyHistoryFailingD1(): { db: D1Database; failures: () => number } {
  const base = sqliteD1(sqlite);
  // Only this statement's bound form is refused, so every other batch keeps working.
  const slotStatements = new WeakSet<D1PreparedStatement>();
  let failures = 0;
  const proxy = new Proxy(base, {
    get(target, property) {
      if (property === 'prepare')
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes('benchmark_runs AS prev_run')) return statement;
          return new Proxy(statement, {
            get(inner, innerProperty) {
              if (innerProperty === 'bind')
                return (...values: unknown[]) => {
                  const bound = (inner.bind as (...args: unknown[]) => D1PreparedStatement)(
                    ...values
                  );
                  slotStatements.add(bound);
                  return bound;
                };
              const value = Reflect.get(inner, innerProperty);
              return typeof value === 'function' ? value.bind(inner) : value;
            },
          });
        };
      if (property === 'batch')
        return async (batch: D1PreparedStatement[]) => {
          if (batch.some(statement => slotStatements.has(statement))) {
            failures += 1;
            throw new Error('D1_ERROR: copy history unavailable');
          }
          return target.batch(batch);
        };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as D1Database;
  return { db: proxy, failures: () => failures };
}

describe('paid settlement races', () => {
  const CASES = deciderCasesForRouter('efficient', ACTIVE_MEASUREMENT_REVISION).map(
    benchCase => benchCase.id
  );

  function seedPaidRun(models: string[]) {
    insertRun('run-paid', { purpose: 'user', status: 'running', repetitions: 1 });
    sqlite.prepare("INSERT INTO scheduler_runs (run_id) VALUES ('run-paid')").run();
    for (const model of models) {
      sqlite
        .prepare(
          "INSERT INTO run_models (run_id, model, variant, enqueued) VALUES ('run-paid', ?, '', 1)"
        )
        .run(model);
      insertProfile({ model, status: 'running', runId: 'run-paid' });
      insertChunk(`chunk-${model}`, {
        runId: 'run-paid',
        model,
        caseIds: JSON.stringify(CASES),
      });
    }
  }

  function insertResults(model: string, caseIds: readonly string[]) {
    for (const caseId of caseIds) insertCaseResult('run-paid', model, caseId);
  }

  function profileRow(model: string): { status: string; run_id: string | null } {
    return sqlite
      .prepare('SELECT status, run_id FROM benchmark_profiles WHERE model = ?')
      .get(model) as { status: string; run_id: string | null };
  }

  /**
   * A D1 binding that runs `lateGrade` after the first cancelled-slot read, then answers the
   * second read from the updated rows: exactly the window between lane accounting and the
   * result read of one finalization.
   */
  function lateGradingD1(lateGrade: () => void, cancelledReads: string[]): D1Database {
    const base = sqliteD1(sqlite);
    let fired = false;
    const sqlByStatement = new WeakMap<D1PreparedStatement, string>();
    const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const fire = () => {
      if (fired) return;
      fired = true;
      lateGrade();
    };
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
      const wrapped = new Proxy(statement, {
        get(target, property) {
          if (property === 'bind')
            return (...values: unknown[]) => {
              const bound = (target.bind as (...args: unknown[]) => D1PreparedStatement)(...values);
              sqlByStatement.set(bound, sqlByStatement.get(statement) ?? '');
              return wrap(bound);
            };
          if (property === 'all')
            return async () => {
              cancelledReads.push('lane-cancelled');
              const result = await target.all();
              fire();
              return result;
            };
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      originals.set(wrapped, statement);
      return wrapped;
    };
    return new Proxy(base, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            const statement = target.prepare(sql);
            sqlByStatement.set(statement, sql);
            return sql === LANE_CANCELLED_CASE_COUNTS_SQL ? wrap(statement) : statement;
          };
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            const unwrapped = statements.map(statement => originals.get(statement) ?? statement);
            const hasCancelledRead = unwrapped.some(
              statement => sqlByStatement.get(statement) === LANE_CANCELLED_CASE_COUNTS_SQL
            );
            const results = await target.batch(unwrapped);
            if (hasCancelledRead) {
              cancelledReads.push('lane-cancelled');
              fire();
            }
            return results;
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
  }

  it('publishes a pair a late grader completed after the accounting read', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-01-01T00:00:00.000Z')"
      )
      .run();
    const [cancelledCase, lateCase] = [CASES[0] as string, CASES[CASES.length - 1] as string];
    seedPaidRun(['vendor/a', 'vendor/b', 'vendor/c']);
    // A: every slot measured, but one canonical slot is still cancelled and unusable.
    insertResults('vendor/a', CASES);
    insertCaseRun({ model: 'vendor/a', caseId: cancelledCase, status: 'cancelled' });
    // B: the positive control — every slot measured and usable.
    insertResults('vendor/b', CASES);
    // C: the race — accounting sees one cancelled slot and the last result missing; the
    // grader writes that result and makes it usable before the finalize reads results.
    insertResults('vendor/c', CASES.slice(0, -1));
    insertCaseRun({ model: 'vendor/c', caseId: lateCase, status: 'cancelled' });

    const cancelledReads: string[] = [];
    const db = lateGradingD1(() => {
      insertCaseResult('run-paid', 'vendor/c', lateCase);
      sqlite
        .prepare(
          "UPDATE benchmark_case_runs SET result_usable = 1 WHERE model = 'vendor/c' AND case_id = ?"
        )
        .run(lateCase);
    }, cancelledReads);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchScheduler(dispatchEnv(db))).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }

    // A is released: publishing it would serve a ranking with a hole.
    expect(profileRow('vendor/a')).toEqual({ status: 'pending', run_id: null });
    // B is published from the one accounting read.
    expect(profileRow('vendor/b')).toEqual({ status: 'ready', run_id: 'run-paid' });
    // C is published from the fresh post-results read, never released on the stale set.
    expect(profileRow('vendor/c')).toEqual({ status: 'ready', run_id: 'run-paid' });
    // Two cancelled-slot reads: the accounting one and the recheck the race triggered.
    expect(cancelledReads).toHaveLength(2);
    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'run-paid'").get()).toEqual(
      { status: 'completed' }
    );
  });

  it('releases a pair whose slot is cancelled after the accounting read', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-01-01T00:00:00.000Z')"
      )
      .run();
    seedPaidRun(['vendor/d']);
    insertResults('vendor/d', CASES);

    const cancelledReads: string[] = [];
    const db = lateGradingD1(() => {
      insertCaseRun({ model: 'vendor/d', caseId: CASES[0] as string, status: 'cancelled' });
    }, cancelledReads);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await dispatchScheduler(dispatchEnv(db));
    } finally {
      warn.mockRestore();
    }

    // The pair was clean at accounting time and a pause cancelled a canonical slot before the
    // result read: the fresh cancellation set must release it instead of publishing a gap.
    expect(profileRow('vendor/d')).toEqual({ status: 'pending', run_id: null });
    expect(cancelledReads).toHaveLength(2);
  });

  it('publishes, releases and completes when the copy-history read fails', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-01-01T00:00:00.000Z')"
      )
      .run();
    seedPaidRun(['vendor/complete', 'vendor/partial']);
    // One fully measured pair and one that lost a canonical slot.
    insertResults('vendor/complete', CASES);
    insertResults('vendor/partial', CASES.slice(0, -1));
    insertCaseRun({
      model: 'vendor/partial',
      caseId: CASES[CASES.length - 1] as string,
      status: 'cancelled',
    });

    const probe = copyHistoryFailingD1();
    const logs: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      logs.push(String(args[0]));
    });
    try {
      await expect(dispatchScheduler(dispatchEnv(probe.db))).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }

    // Only the copy-history batch failed, it failed exactly once, and the finalization
    // recorded the fallback instead of aborting.
    expect(probe.failures()).toBe(1);
    expect(logs.join('\n')).toContain('"event":"benchmark_paid_profile_attempt_error"');
    // The complete pair still publishes and the incomplete pair still returns to the queue.
    expect(profileRow('vendor/complete')).toEqual({ status: 'ready', run_id: 'run-paid' });
    expect(profileRow('vendor/partial')).toEqual({ status: 'pending', run_id: null });
    // Attempt recording is skipped, not fed an empty copy history: a copy must never be
    // recorded as fresh progress, and settling would have written one row here.
    expect(
      Number(sqlite.prepare('SELECT COUNT(*) AS n FROM profile_attempt_history').get()?.n)
    ).toBe(0);
    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'run-paid'").get()).toEqual(
      { status: 'completed' }
    );
  });

  it('keeps one cancelled-slot read when no pair can be made complete by results', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-01-01T00:00:00.000Z')"
      )
      .run();
    seedPaidRun(['vendor/a']);
    insertResults('vendor/a', CASES.slice(0, -1));
    insertCaseRun({
      model: 'vendor/a',
      caseId: CASES[CASES.length - 1] as string,
      status: 'cancelled',
    });

    const captured: string[] = [];
    const db = capturingD1(captured);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await dispatchScheduler(dispatchEnv(db));
    } finally {
      warn.mockRestore();
    }

    expect(profileRow('vendor/a')).toEqual({ status: 'pending', run_id: null });
    expect(captured.filter(sql => sql === LANE_CANCELLED_CASE_COUNTS_SQL)).toHaveLength(1);
    expect(captured.filter(sql => sql === LANE_MISSING_SCHEDULED_CASE_COUNTS_SQL)).toHaveLength(1);
  });
});

describe('copy-history failure fault injection', () => {
  it('still records a dead platform lane and its failure streak', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-01-01T00:00:00.000Z')"
      )
      .run();
    insertRun('run-lane', { purpose: 'platform', status: 'running' });
    sqlite
      .prepare(
        "INSERT INTO run_models (run_id, model, variant, enqueued) VALUES ('run-lane', 'vendor/dead', '', 1)"
      )
      .run();
    sqlite.prepare("INSERT INTO scheduler_runs (run_id) VALUES ('run-lane')").run();
    insertChunk('chunk-lane', {
      runId: 'run-lane',
      model: 'vendor/dead',
      caseIds: JSON.stringify(['case-a', 'case-b']),
    });
    // The lane died before writing any result, so the run has zero valid rows.
    sqlite
      .prepare(
        `INSERT INTO run_lane_failures (
          run_id, model, variant, rep, chunk, shard, failed_at, failure_class
        ) VALUES ('run-lane', 'vendor/dead', '', 0, 0, 0, ?, 'provider_unavailable')`
      )
      .run(AT);
    insertProfile({
      model: 'vendor/dead',
      status: 'running',
      runId: 'run-lane',
      platformRequested: 1,
    });

    const probe = copyHistoryFailingD1();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchScheduler(dispatchEnv(probe.db))).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }

    expect(probe.failures()).toBe(1);
    // An empty result set cannot hide a copy, so the dead lane still records its failure:
    // the profile leaves `running` for the orphan sweep and its streak advances.
    expect(
      sqlite
        .prepare(
          `SELECT status, failure_class, failure_attempts FROM benchmark_profiles
           WHERE model = 'vendor/dead'`
        )
        .get()
    ).toEqual({ status: 'failed', failure_class: 'provider_unavailable', failure_attempts: 1 });
    expect(
      sqlite
        .prepare(
          `SELECT outcome, failure_class FROM profile_attempt_history
           WHERE run_id = 'run-lane'`
        )
        .all()
    ).toEqual([{ outcome: 'failed', failure_class: 'provider_unavailable' }]);
    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'run-lane'").get()).toEqual(
      { status: 'completed' }
    );
  });
});

describe('copy-history failure with a mixed paid run', () => {
  it('releases a cancelled pair and still fails a dead pair', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-01-01T00:00:00.000Z')"
      )
      .run();
    insertRun('run-mixed', { purpose: 'user', status: 'running', repetitions: 1 });
    sqlite.prepare("INSERT INTO scheduler_runs (run_id) VALUES ('run-mixed')").run();
    for (const model of ['vendor/cancelled', 'vendor/dead']) {
      sqlite
        .prepare(
          "INSERT INTO run_models (run_id, model, variant, enqueued) VALUES ('run-mixed', ?, '', 1)"
        )
        .run(model);
      insertChunk(`chunk-${model}`, {
        runId: 'run-mixed',
        model,
        caseIds: JSON.stringify(['case-a', 'case-b']),
      });
      insertProfile({ model, status: 'running', runId: 'run-mixed' });
    }
    // The cancelled pair holds one valid row (a copy candidate) and lost a canonical slot.
    insertCaseResult('run-mixed', 'vendor/cancelled', 'case-a');
    insertCaseRun({ model: 'vendor/cancelled', caseId: 'case-b', status: 'cancelled' });
    // The dead pair's lane failed before writing any result, so it owns no copy candidate.
    sqlite
      .prepare(
        `INSERT INTO run_lane_failures (
          run_id, model, variant, rep, chunk, shard, failed_at, failure_class
        ) VALUES ('run-mixed', 'vendor/dead', '', 0, 0, 0, ?, 'provider_unavailable')`
      )
      .run(AT);

    const probe = copyHistoryFailingD1();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchScheduler(dispatchEnv(probe.db))).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }

    expect(probe.failures()).toBe(1);
    // No valid row can be a copy, so the dead pair still records its failure and backoff
    // instead of returning to the queue with its streak untouched.
    expect(
      sqlite
        .prepare(
          `SELECT status, failure_class, failure_attempts FROM benchmark_profiles
           WHERE model = 'vendor/dead'`
        )
        .get()
    ).toEqual({ status: 'failed', failure_class: 'provider_unavailable', failure_attempts: 1 });
    // The cancelled pair's valid row could be a copy, so it is never settled without history:
    // it is released exactly as before.
    expect(
      sqlite
        .prepare("SELECT status, run_id FROM benchmark_profiles WHERE model = 'vendor/cancelled'")
        .get()
    ).toEqual({ status: 'pending', run_id: null });
    expect(
      sqlite
        .prepare(`SELECT model, outcome FROM profile_attempt_history WHERE run_id = 'run-mixed'`)
        .all()
    ).toEqual([{ model: 'vendor/dead', outcome: 'failed' }]);
    expect(
      sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'run-mixed'").get()
    ).toEqual({ status: 'completed' });
  });
});

describe('terminal-incomplete paid close', () => {
  function terminalPlan(): PaidBenchmarkPlan {
    return {
      version: 1,
      router: 'efficient',
      engineIdentity: ENGINE,
      revision: ACTIVE_MEASUREMENT_REVISION,
      repetitions: 1,
      caseIds: ['case-a', 'case-b'],
      pairs: [
        {
          model: 'vendor/alpha',
          variant: '',
          serving: true,
          missing: bitset(2, false),
          covered: bitset(2, false),
          cost: [0, 0],
        },
      ],
      counts: { reused: 0, covered: 0, shared: 0, exclusive: 2 },
      estimateMicrodollars: 2,
      maximumMicrodollars: 2,
      aliases: [],
      projectId: 'bench-pool-project',
    };
  }

  it('leaves an active request with no planned slots untouched when settling', async () => {
    insertRequest('request-1', { status: 'active', planCases: 0 });
    const db = sqliteD1(sqlite);
    const request = sqlite
      .prepare("SELECT * FROM paid_benchmark_requests WHERE id = 'request-1'")
      .get() as unknown as PaidBenchmarkRequestRow;

    const settled = await finishPaidBenchmarkRequest(
      { BENCH_DB: db } as unknown as Parameters<typeof finishPaidBenchmarkRequest>[0],
      request,
      null
    );

    expect(settled?.status).toBe('active');
  });

  it('keeps an active request with no planned slots active when polling progress', async () => {
    insertRequest('request-1', { status: 'active', planCases: 0 });
    const db = sqliteD1(sqlite);
    const request = sqlite
      .prepare("SELECT * FROM paid_benchmark_requests WHERE id = 'request-1'")
      .get() as unknown as PaidBenchmarkRequestRow;

    const progress = await progressFor(
      { BENCH_DB: db } as unknown as Parameters<typeof progressFor>[0],
      request,
      null,
      {}
    );

    expect(progress).toMatchObject({ status: 'active' });
    expect(
      sqlite.prepare("SELECT status FROM paid_benchmark_requests WHERE id = 'request-1'").get()
    ).toEqual({ status: 'active' });
  });

  it('hands progress the committed counts after a terminal-incomplete close', async () => {
    const runId = paidRunIdForRequest('efficient', 'request-1');
    insertRun(runId, { status: 'failed' });
    insertRequest('request-1', { status: 'active', planCases: 2 });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-b', status: 'queued' });
    const db = sqliteD1(sqlite);
    const request = sqlite
      .prepare("SELECT * FROM paid_benchmark_requests WHERE id = 'request-1'")
      .get() as unknown as PaidBenchmarkRequestRow;

    const closed = await finishPaidBenchmarkRequest(
      { BENCH_DB: db } as unknown as Parameters<typeof finishPaidBenchmarkRequest>[0],
      request,
      terminalPlan()
    );

    expect(closed?.status).toBe('failed');
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-1' });
    expect(progress).toMatchObject({
      status: 'failed',
      counts: expect.objectContaining({ queued: 0, running: 0, failed: 2 }),
    });
    const rows = sqlite
      .prepare(
        'SELECT status, COUNT(*) AS n FROM paid_benchmark_request_cases GROUP BY status ORDER BY status'
      )
      .all() as { status: string; n: number }[];
    expect(rows).toEqual([{ status: 'failed', n: 2 }]);
  });

  it('syncs derived terminal display rows before completing or failing from derived liveness', async () => {
    insertRequest('request-1', { status: 'active', planCases: 1 });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    insertCaseRun({
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'settled',
      resultUsable: 1,
    });
    const db = sqliteD1(sqlite);
    const request = sqlite
      .prepare("SELECT * FROM paid_benchmark_requests WHERE id = 'request-1'")
      .get() as unknown as PaidBenchmarkRequestRow;

    const completed = await progressFor(
      { BENCH_DB: db } as unknown as Parameters<typeof progressFor>[0],
      request,
      null,
      {}
    );
    expect(completed).toMatchObject({
      status: 'completed',
      counts: { queued: 0, running: 0, reused: 0, done: 1, failed: 0, paused: 0 },
    });
    expect(
      sqlite
        .prepare(
          `SELECT status, reason FROM paid_benchmark_request_cases
          WHERE request_id = 'request-1' AND case_id = 'case-a'`
        )
        .get()
    ).toEqual({ status: 'done', reason: null });

    sqlite.prepare('DELETE FROM paid_benchmark_request_cases').run();
    sqlite.prepare('DELETE FROM benchmark_case_runs').run();
    sqlite.prepare('DELETE FROM paid_benchmark_requests').run();
    insertRequest('request-2', { status: 'active', planCases: 1 });
    insertRequestCase('request-2', { model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    insertCaseRun({
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'failed',
      resultUsable: 0,
    });
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET failure_reason = 'provider down'
        WHERE model = 'vendor/alpha' AND case_id = 'case-a'`
      )
      .run();
    const failedRequest = sqlite
      .prepare("SELECT * FROM paid_benchmark_requests WHERE id = 'request-2'")
      .get() as unknown as PaidBenchmarkRequestRow;
    const failed = await progressFor(
      { BENCH_DB: db } as unknown as Parameters<typeof progressFor>[0],
      failedRequest,
      null,
      {}
    );
    expect(failed).toMatchObject({
      status: 'failed',
      counts: { queued: 0, running: 0, reused: 0, done: 0, failed: 1, paused: 0 },
    });
    if (failed.status === 'empty') throw new Error('expected progress');
    expect(failed.cases[0]).toMatchObject({ status: 'failed', reason: 'provider down' });
  });

  it('keeps closed-request counts on the covering status index and joins runs only for live rows', async () => {
    insertRequest('request-closed', { status: 'completed', planCases: 1 });
    insertRequestCase('request-closed', {
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'queued',
    });
    insertRequest('request-live', { status: 'active', planCases: 1 });
    insertRequestCase('request-live', {
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'queued',
    });
    const captured: string[] = [];
    const db = capturingD1(captured);
    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    expect(listed.requests).toHaveLength(2);

    const closedSql = captured.find(
      sql =>
        sql.includes('FROM paid_benchmark_request_cases AS rc') &&
        !sql.includes('UNION ALL') &&
        sql.includes('COUNT(*) AS count')
    );
    const liveSql = captured.find(
      sql =>
        sql.includes('FROM paid_benchmark_request_cases AS rc') &&
        sql.includes('UNION ALL') &&
        sql.includes('COUNT(*) AS count')
    );
    expect(closedSql).toBeDefined();
    expect(liveSql).toBeDefined();
    const closedDetail = plan(closedSql as string);
    expect(closedDetail).toContain(
      'SEARCH rc USING COVERING INDEX IX_paid_benchmark_request_cases_status (request_id=?)'
    );
    expect(closedDetail).not.toContain('benchmark_case_runs');
    expect(closedDetail).not.toContain('TEMP B-TREE');
    const liveDetail = plan(liveSql as string);
    expect(liveDetail).toContain(
      'SEARCH rc USING COVERING INDEX IX_paid_benchmark_request_cases_status'
    );
    expect(liveDetail).toContain('SEARCH run USING INDEX sqlite_autoindex_benchmark_case_runs_1');
    expect(liveDetail).not.toMatch(/\bSCAN paid_benchmark_request_cases\b/);
    const [recordedBranch, derivedBranch] = (liveSql as string).split('UNION ALL');
    expect(recordedBranch).not.toContain('benchmark_case_runs');
    expect(derivedBranch).toContain('benchmark_case_runs');

    const progressCaptured: string[] = [];
    await readPaidBenchmarkProgress(capturingD1(progressCaptured), {
      requestId: 'request-live',
    });
    const progressCountsSql = progressCaptured.find(
      sql => sql.includes('COUNT(*) AS count') && sql.includes('UNION ALL')
    );
    expect(progressCountsSql).toBeDefined();
    const progressDetail = plan(progressCountsSql as string);
    expect(progressDetail).toContain(
      'SEARCH rc USING COVERING INDEX IX_paid_benchmark_request_cases_status'
    );
    const [progressRecorded, progressDerived] = (progressCountsSql as string).split('UNION ALL');
    expect(progressRecorded).not.toContain('benchmark_case_runs');
    expect(progressDerived).toContain('benchmark_case_runs');

    const adminCaptured: string[] = [];
    await readPaidBenchmarkAdminProgress(capturingD1(adminCaptured), {
      requestId: 'request-live',
    });
    const adminCountsSql = adminCaptured.find(
      sql => sql.includes('COUNT(*) AS count') && sql.includes('UNION ALL')
    );
    expect(adminCountsSql).toBeDefined();
    expect(plan(adminCountsSql as string)).toContain(
      'SEARCH rc USING COVERING INDEX IX_paid_benchmark_request_cases_status'
    );
  });

  it('reads one atomic snapshot through a single D1 batch', async () => {
    insertRequest('request-1', { status: 'active', planCases: 2 });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-a', status: 'done' });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-b', status: 'queued' });

    const batchSizes: number[] = [];
    const base = sqliteD1(sqlite);
    const db = new Proxy(base, {
      get(target, property) {
        if (property === 'batch')
          return (statements: D1PreparedStatement[]) => {
            batchSizes.push(statements.length);
            return target.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-1' });

    expect(progress).toMatchObject({ status: 'active', counts: { queued: 1, done: 1 } });
    expect(progress.status === 'empty' ? [] : progress.cases.map(row => row.status)).toEqual([
      'done',
      'queued',
    ]);
    // Request, counts, case page, usage, pending and paused models are one transaction: a
    // single six-statement batch, never a request read outside it.
    expect(batchSizes).toEqual([6]);
  });

  it('reports one atomic snapshot when another invocation paused the request', async () => {
    insertRequest('request-1', { status: 'active', planCases: 2 });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-b', status: 'queued' });

    let paused = false;
    const base = sqliteD1(sqlite);
    const db = new Proxy(base, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            // Another invocation commits a pause after this read's counts statement is
            // prepared but before the batch runs: the snapshot must show one consistent state.
            if (!paused && sql.includes('GROUP BY 1')) {
              paused = true;
              sqlite
                .prepare(
                  "UPDATE paid_benchmark_requests SET status = 'paused' WHERE id = 'request-1'"
                )
                .run();
              sqlite
                .prepare(
                  "UPDATE paid_benchmark_request_cases SET status = 'paused' WHERE request_id = 'request-1'"
                )
                .run();
            }
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-1' });

    // Status and counts are one snapshot: the request is paused in both, never active with
    // paused rows (or the reverse).
    expect(progress).toMatchObject({ status: 'paused', counts: { queued: 0, paused: 2 } });
  });

  it('answers empty for a missing request even with a malformed cursor', async () => {
    const db = sqliteD1(sqlite);

    await expect(
      readPaidBenchmarkProgress(db, { requestId: 'missing-id', cursor: 'not-a-valid-cursor' })
    ).resolves.toEqual({ status: 'empty' });

    // An existing request still reports its cursor error: the empty answer is only for a
    // request that does not exist.
    insertRequest('request-1', { status: 'active', planCases: 0 });
    await expect(
      readPaidBenchmarkProgress(db, { requestId: 'request-1', cursor: 'not-a-valid-cursor' })
    ).rejects.toThrow();
  });

  it('groups the counts once per active poll even with a live run', async () => {
    const runId = paidRunIdForRequest('efficient', 'request-1');
    insertRun(runId, { status: 'running' });
    insertRequest('request-1', { status: 'active', planCases: 2 });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-a', status: 'queued' });
    insertRequestCase('request-1', { model: 'vendor/alpha', caseId: 'case-b', status: 'queued' });
    const request = sqlite
      .prepare("SELECT * FROM paid_benchmark_requests WHERE id = 'request-1'")
      .get() as unknown as PaidBenchmarkRequestRow;

    let countGroups = 0;
    const base = sqliteD1(sqlite);
    const db = new Proxy(base, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            if (sql.includes('GROUP BY 1')) countGroups += 1;
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    const progress = await progressFor(
      { BENCH_DB: db } as unknown as Env,
      request,
      terminalPlan(),
      {}
    );

    expect(progress).toMatchObject({ status: 'active', counts: { queued: 2 } });
    // The sync batch does not count; the single atomic snapshot groups once, and the live run
    // reuses it instead of scanning the same rows again.
    expect(countGroups).toBe(1);
  });
});

describe('profile settlement query plans', () => {
  it('checks every copied slot of a run with one self-join over both case_results keys', () => {
    const detail = plan(COPIED_VALID_CASE_SLOTS_SQL);
    // The run's own pairs come from its rows by primary-key prefix; no virtual table is
    // scanned anywhere, so the statement can share a single-snapshot D1 batch.
    expect(detail).toContain(
      'SEARCH case_results USING INDEX sqlite_autoindex_case_results_1 (run_id=?)'
    );
    expect(detail).toContain(
      'SEARCH prev_run USING COVERING INDEX IX_benchmark_runs_decider_settled_engine_started ' +
        '(router=? AND engine_identity=? AND started_at<?)'
    );
    expect(detail).toContain(
      'SEARCH prev USING INDEX sqlite_autoindex_case_results_1 (run_id=? AND model=? AND variant=?)'
    );
    expect(detail).toContain(
      'SEARCH curr USING INDEX sqlite_autoindex_case_results_1 ' +
        '(run_id=? AND model=? AND variant=? AND case_id=? AND rep=?)'
    );
    // A scan of either side is the overload this statement replaced.
    expect(detail).not.toMatch(/\bSCAN (?:prev|curr)\b/);
    expect(detail).not.toMatch(/VIRTUAL TABLE/);
  });
});

describe('paid benchmark admin query plans', () => {
  function seedPaidRequests(): void {
    for (const [id, routerId, at] of [
      ['req-admin-1', 'router-admin-1', '2026-12-01T00:00:00.000Z'],
      ['req-admin-2', 'router-admin-2', '2026-12-01T01:00:00.000Z'],
    ] as const) {
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_requests (
            id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
            charged_microdollars, pause_reason, actor_user_id, context, created_at, updated_at
          ) VALUES (?, 'user', 'u1', NULL, 'efficient', ?, 'pool-1', ?, 'paused', ?,
            1000, 2000, 0, 'owner', 'actor-1', '{}', ?, ?)`
        )
        .run(id, routerId, ENGINE, `quote-${id}`, at, at);
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_request_cases (
            request_id, engine_identity, model, variant, rep, case_id, status, generation,
            covered_by_kilo, charged_microdollars, reason, updated_at
          ) VALUES (?, ?, 'vendor/alpha', '', 0, 'case-1', 'paused', 1, 0, 0, NULL, ?)`
        )
        .run(id, ENGINE, at);
    }
  }

  it('drives list payer splits from IX_paid_model_requests_pool_payer without touching request cases', async () => {
    seedPaidRequests();

    const listCaptured: string[] = [];
    await listPaidBenchmarkAdminRequests(capturingD1(listCaptured), { router: 'efficient' });
    const listPayerSql = listCaptured.find(sql => sql.includes('FROM paid_model_requests m'));
    expect(listPayerSql).toBeDefined();

    const listDetail = plan(listPayerSql as string);
    expect(listDetail).toContain(
      'SEARCH m USING COVERING INDEX IX_paid_model_requests_pool_payer (pool_request_id=?)'
    );
    expect(listDetail).toContain(
      'SEARCH r USING INDEX UQ_paid_attempt_usage_model_request (model_request_id=?) LEFT-JOIN'
    );
    expect(listDetail).not.toContain('paid_benchmark_request_cases');
    expect(listDetail).not.toMatch(/\bSCAN m\b/);
    expect(listDetail).not.toContain('TEMP B-TREE');
  });

  it('gates platform coverage by materialized non-reused covered pairs and seeks receipts by exact five-column case key', async () => {
    seedPaidRequests();

    // Seed a reused-only request plus 200 unrelated covered receipts for the same pair to
    // verify the query bounds receipt probes to eligible staged cases (5-column key seek)
    // and never scans unrelated historical receipts for sparse or reused-only requests.
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests (
          id, owner_type, owner_id, organization_id, router, router_id, pool_version,
          engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
          charged_microdollars, pause_reason, actor_user_id, context, created_at, updated_at
        ) VALUES ('req-reused-only', 'user', 'u1', NULL, 'efficient', 'router-reused', 'pool-1',
          ?, 'completed', 'quote-reused', 0, 0, 0, NULL, 'actor-1', '{}', ?, ?)`
      )
      .run(ENGINE, '2026-12-01T02:00:00.000Z', '2026-12-01T02:00:00.000Z');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases (
          request_id, engine_identity, model, variant, rep, case_id, status, generation,
          covered_by_kilo, charged_microdollars, reason, updated_at
        ) VALUES ('req-reused-only', ?, 'vendor/alpha', '', 0, 'case-1', 'reused', NULL, 0, 0, NULL, ?)`
      )
      .run(ENGINE, AT);
    const insertReceipt = sqlite.prepare(
      `INSERT INTO paid_attempt_usage (
        usage_id, model_request_id, request_id, engine_identity, model, variant, rep,
        case_id, generation, owner_type, owner_id, microdollars, platform_covered, created_at
      ) VALUES (?, ?, '', ?, 'vendor/alpha', '', 0, ?, 1, 'organization', 'platform-org', 50, 1, ?)`
    );
    insertReceipt.run('usage-match', 'mr-match', ENGINE, 'case-1', AT);
    for (let i = 0; i < 200; i++) {
      insertReceipt.run(`usage-other-${i}`, `mr-other-${i}`, ENGINE, `unrelated-case-${i}`, AT);
    }

    const captured: string[] = [];
    const listed = await listPaidBenchmarkAdminRequests(capturingD1(captured), {
      router: 'efficient',
    });
    const reusedOnly = listed.requests.find(entry => entry.id === 'req-reused-only');
    const sparse = listed.requests.find(entry => entry.id === 'req-admin-1');
    expect(reusedOnly?.kiloCoveredModelRequests).toBe(0);
    expect(reusedOnly?.kiloCoveredMicrodollars).toBe(0);
    expect(sparse?.kiloCoveredModelRequests).toBe(1);
    expect(sparse?.kiloCoveredMicrodollars).toBe(50);

    const coverSql = captured.find(sql => sql.includes('kilo_covered_requests'));
    expect(coverSql).toBeDefined();

    const detail = plan(coverSql as string);
    expect(detail).toContain('MATERIALIZE covered_pairs');
    expect(detail).toContain('CO-ROUTINE req_pairs');
    expect(detail).toContain(
      'SEARCH live EXISTS USING COVERING INDEX IX_paid_benchmark_request_cases_pair ' +
        '(request_id=? AND model=? AND variant=? AND status=?)'
    );
    expect(detail).toContain(
      'SEARCH u0 EXISTS USING COVERING INDEX IX_paid_attempt_usage_covered_case ' +
        '(engine_identity=? AND model=? AND variant=?)'
    );
    expect(detail).toContain(
      'SEARCH rc USING INDEX sqlite_autoindex_paid_benchmark_request_cases_1 ' +
        '(request_id=? AND engine_identity=? AND model=? AND variant=?)'
    );
    expect(detail).toContain(
      'SEARCH u USING INDEX IX_paid_attempt_usage_covered_case ' +
        '(engine_identity=? AND model=? AND variant=? AND rep=? AND case_id=?)'
    );
    expect(detail).not.toContain('IX_paid_benchmark_request_cases_status');
    expect(detail).not.toContain('TEMP B-TREE FOR count(DISTINCT)');
  });
});

describe('D1 query-path indexes and pushed-down latest summaries', () => {
  function insertSummary(input: {
    runId: string;
    model: string;
    variant?: string;
    routeKey: string;
    accuracy?: number;
    carried?: number;
  }): void {
    sqlite
      .prepare(
        `INSERT INTO model_summaries (
          run_id, model, variant, route_key, accuracy, avg_latency_ms, cases, errors, carried
        ) VALUES (?, ?, ?, ?, ?, 100, 2, 0, ?)`
      )
      .run(
        input.runId,
        input.model,
        input.variant ?? '',
        input.routeKey,
        input.accuracy ?? 0.5,
        input.carried ?? 0
      );
  }

  function capturingRowCounts(observed: { rows: number }): D1Database {
    const base = sqliteD1(sqlite);
    const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, property) {
          if (property === 'bind')
            return (...values: unknown[]) =>
              wrap(sql, target.bind(...values) as D1PreparedStatement);
          if (property === 'all')
            return async () => {
              const result = await target.all();
              if (sql.includes('ROW_NUMBER()')) observed.rows += result.results.length;
              return result;
            };
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    return new Proxy(base, {
      get(target, property) {
        if (property === 'prepare') return (sql: string) => wrap(sql, target.prepare(sql));
        return Reflect.get(target, property);
      },
    }) as D1Database;
  }

  it('creates the four additive indexes without removing existing ones', () => {
    const names = (
      sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as {
        name: string;
      }[]
    ).map(row => row.name);
    for (const name of [
      'IX_benchmark_profiles_running_run',
      'IX_benchmark_runs_router_kind_status_started',
      'IX_benchmark_runs_kind_status_engine_completed',
      'IX_benchmark_runs_decider_settled_engine_started',
      'IX_paid_benchmark_requests_owner_router_engine_status',
      'IX_paid_benchmark_requests_owner',
      'IX_paid_benchmark_requests_status',
      'UQ_paid_benchmark_requests_live_router',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('uses the running partial index for every profile transition and release', async () => {
    const statements: Array<{ label: string; capture: () => Promise<string> | string }> = [
      {
        label: 'markProfilesReadyForRun',
        capture: async () => {
          const captured: string[] = [];
          await markProfilesReadyForRun(capturingD1(captured), 'run-1');
          return captured.find(sql => /update\s+"?benchmark_profiles"?/i.test(sql)) ?? '';
        },
      },
      {
        label: 'markProfilesReadyForEntries',
        capture: async () => {
          const captured: string[] = [];
          await markProfilesReadyForEntries(capturingD1(captured), 'run-1', [
            { model: 'vendor/alpha', variant: null },
          ]);
          return captured.find(sql => /update\s+"?benchmark_profiles"?/i.test(sql)) ?? '';
        },
      },
      {
        label: 'releaseProfileClaimsForEntries',
        capture: async () => {
          const captured: string[] = [];
          await releaseProfileClaimsForEntries(capturingD1(captured), 'run-1', [
            { model: 'vendor/alpha', variant: null },
          ]);
          return captured.find(sql => /update\s+"?benchmark_profiles"?/i.test(sql)) ?? '';
        },
      },
      {
        label: 'markProfilesFailedForRun',
        capture: async () => {
          const captured: string[] = [];
          await markProfilesFailedForRun(capturingD1(captured), 'run-1', {
            failureClass: 'unknown',
            reason: 'boom',
          });
          return captured.find(sql => /update\s+"?benchmark_profiles"?/i.test(sql)) ?? '';
        },
      },
      {
        label: 'markProfilesFailedForEntries',
        capture: async () => {
          const captured: string[] = [];
          await markProfilesFailedForEntries(
            capturingD1(captured),
            'run-1',
            [{ model: 'vendor/alpha', variant: '' }],
            { failureClass: 'unknown', reason: 'boom' }
          );
          return captured.find(sql => /update\s+"?benchmark_profiles"?/i.test(sql)) ?? '';
        },
      },
      {
        label: 'releaseProfileClaims',
        capture: async () => {
          const captured: string[] = [];
          await releaseProfileClaims(capturingD1(captured), 'run-1');
          return captured.find(sql => /update\s+"?benchmark_profiles"?/i.test(sql)) ?? '';
        },
      },
      {
        label: 'releaseUncommittedRunClaimsStatement',
        capture: () => {
          const captured: string[] = [];
          releaseUncommittedRunClaimsStatement(capturingD1(captured), 'run-1');
          return captured[0] ?? '';
        },
      },
      {
        label: 'quarantineProfileClaimsForRuns',
        capture: async () => {
          const captured: string[] = [];
          await quarantineProfileClaimsForRuns(capturingD1(captured), ['run-1'], AT);
          return captured.find(sql => /update\s+"?benchmark_profiles"?/i.test(sql)) ?? '';
        },
      },
    ];

    for (const entry of statements) {
      const sql = await entry.capture();
      expect(sql, entry.label).not.toBe('');
      const detail = plan(sql);
      expect(detail, entry.label).toMatch(
        /SEARCH benchmark_profiles USING (?:COVERING )?INDEX IX_benchmark_profiles_running_run \(run_id=\?\)/
      );
      expect(detail, entry.label).not.toMatch(/\bSCAN benchmark_profiles\b/);
    }
  });

  it('pushes latest per-pair selection into SQL and transfers only winning rows', async () => {
    insertRun('run-old', {
      status: 'completed',
      startedAt: '2026-12-01T00:00:00.000Z',
      completedAt: '2026-12-01T01:00:00.000Z',
      engineIdentity: 'engine-old',
      repetitions: 1,
    });
    insertRun('run-new', {
      status: 'completed',
      startedAt: '2026-12-02T00:00:00.000Z',
      completedAt: '2026-12-02T01:00:00.000Z',
      engineIdentity: 'engine-new',
      repetitions: 2,
    });
    insertRun('run-live', {
      status: 'running',
      startedAt: '2026-12-03T00:00:00.000Z',
    });
    sqlite
      .prepare(
        `INSERT INTO run_models (run_id, model, variant, enqueued, reasoning_effort)
         VALUES ('run-new', 'vendor/alpha', 'high', 1, 'xhigh')`
      )
      .run();
    insertSummary({ runId: 'run-old', model: 'vendor/alpha', variant: 'high', routeKey: 'r-old' });
    insertSummary({ runId: 'run-new', model: 'vendor/alpha', variant: 'high', routeKey: 'r-one' });
    insertSummary({
      runId: 'run-new',
      model: 'vendor/alpha',
      variant: 'high',
      routeKey: 'r-two',
      accuracy: 0.9,
      carried: 1,
    });
    insertSummary({ runId: 'run-old', model: 'vendor/beta', routeKey: 'r-beta' });
    insertSummary({ runId: 'run-live', model: 'vendor/beta', routeKey: 'r-live' });

    const observed = { rows: 0 };
    const captured: string[] = [];
    const base = capturingRowCounts(observed);
    const db = new Proxy(base, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            captured.push(sql);
            return target.prepare(sql);
          };
        return Reflect.get(target, property);
      },
    }) as D1Database;

    const latest = await getLatestSummariesByModel(db, 'decider', 'efficient');
    const sql = captured.find(statement => statement.includes('ROW_NUMBER()'));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toContain(
      'SEARCH r USING INDEX IX_benchmark_runs_router_kind_status_started ' +
        '(router=? AND kind=? AND status=?)'
    );
    expect(detail).not.toMatch(/\bSCAN benchmark_runs\b/);
    // Only the winning run's rows (two routes for alpha + one for beta) reach the Worker.
    expect(observed.rows).toBe(3);

    const alpha = latest.get(exactPairKey('vendor/alpha', 'high'));
    expect(alpha).toMatchObject({
      engineIdentity: 'engine-new',
      repetitions: 2,
      variant: 'high',
    });
    expect(alpha).not.toHaveProperty('reasoningEffort');
    expect(alpha?.summaries.map(summary => summary.routeKey).sort()).toEqual(['r-one', 'r-two']);
    const beta = latest.get(exactPairKey('vendor/beta', null));
    expect(beta?.summaries.map(summary => summary.routeKey)).toEqual(['r-beta']);
    expect(beta).not.toHaveProperty('reasoningEffort');
  });

  it('uses the completed-classifier index for an ordered winner seek', async () => {
    insertRun('classifier-1', {
      kind: 'classifier',
      purpose: 'platform',
      status: 'completed',
      startedAt: AT,
      completedAt: '2026-12-01T02:00:00.000Z',
    });
    insertSummary({ runId: 'classifier-1', model: 'vendor/classifier', routeKey: '*' });

    const captured: string[] = [];
    await getClassifierWinner(capturingD1(captured), ENGINE);
    const sql = captured.find(statement => /from\s+"?benchmark_runs"?/i.test(statement));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toContain(
      'SEARCH benchmark_runs USING INDEX IX_benchmark_runs_kind_status_engine_completed ' +
        '(kind=? AND status=? AND engine_identity=?)'
    );
    expect(detail).not.toMatch(/\bSCAN benchmark_runs\b/);
    expect(detail).not.toContain('TEMP B-TREE');
  });

  it('seeks live paid requests by the owner/router/engine/status index', async () => {
    insertRequest('request-live', { status: 'active', planCases: 2 });
    insertRequestCase('request-live', {
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'queued',
    });
    insertRequestCase('request-live', {
      model: 'vendor/alpha',
      caseId: 'case-b',
      status: 'done',
    });

    const captured: string[] = [];
    const pairs = await listPaidRequestedPairs(capturingD1(captured), {
      ownerType: 'user',
      ownerId: 'user-1',
      router: 'efficient',
      engineIdentity: ENGINE,
      models: ['vendor/alpha'],
    });
    expect([...pairs]).toEqual([exactPairKey('vendor/alpha', '')]);
    const sql = captured.find(statement => statement.includes('SELECT DISTINCT rq.model'));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toMatch(
      /SEARCH req USING (?:COVERING )?INDEX IX_paid_benchmark_requests_owner_router_engine_status \(owner_type=\? AND owner_id=\? AND router=\? AND engine_identity=\? AND status=\?\)/
    );
    expect(detail).not.toMatch(/\bSCAN (?:req|paid_benchmark_requests)\b/);
    expectCaseRunKeySeek(detail, 'case_run');
  });

  it('bounds in-flight active liveness to covering seeks without a usable fallback scan', async () => {
    insertRequest('request-live', { status: 'active', planCases: 6 });
    for (let index = 0; index < 6; index += 1) {
      insertRequestCase('request-live', {
        model: 'vendor/alpha',
        caseId: `case-${index}`,
        status: 'queued',
      });
      insertCaseRun({ model: 'vendor/alpha', caseId: `case-${index}`, status: 'running' });
    }

    const captured: string[] = [];
    expect(await readActiveRequestLiveness(capturingD1(captured), 'request-live')).toEqual({
      live: true,
      usable: false,
      backfillQueued: false,
    });
    // The normal in-flight path answers from covering status seeks and one canonical live
    // row; the canonical-usable fallback must not be prepared while a live row remains.
    expect(captured).toHaveLength(1);
    const sql = captured[0] as string;
    expect(sql).not.toContain('result_usable');
    const detail = plan(sql);
    expect(detail).toMatch(
      /SEARCH rc USING COVERING INDEX IX_paid_benchmark_request_cases_status \(request_id=\? AND status=\?\)/
    );
    expect(detail).not.toMatch(
      /\bSCAN (?:rc|paid_benchmark_request_cases|run|benchmark_case_runs)\b/
    );
    expectCaseRunKeySeek(detail, 'run');

    const batchCaptured: string[] = [];
    const batch = await readActiveRequestLivenessBatch(capturingD1(batchCaptured), [
      'request-live',
      'request-missing',
    ]);
    expect(batch.get('request-live')).toEqual({
      live: true,
      usable: false,
      backfillQueued: false,
    });
    expect(batch.get('request-missing')).toEqual({
      live: false,
      usable: false,
      backfillQueued: false,
    });
    expect(batchCaptured).toHaveLength(1);
    expect(batchCaptured[0]).not.toContain('result_usable');
  });

  it('runs the canonical usable fallback only once no canonical live row remains', async () => {
    insertRequest('request-finishing', { status: 'active', planCases: 1 });
    insertRequestCase('request-finishing', {
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'queued',
    });
    insertCaseRun({
      model: 'vendor/alpha',
      caseId: 'case-a',
      status: 'settled',
      resultUsable: 1,
    });

    const captured: string[] = [];
    expect(await readActiveRequestLiveness(capturingD1(captured), 'request-finishing')).toEqual({
      live: false,
      usable: true,
      backfillQueued: false,
    });
    expect(captured).toHaveLength(2);
    const fallbackSql = captured[1] as string;
    expect(fallbackSql).toContain('result_usable = 1');
    const detail = plan(fallbackSql);
    expect(detail).toMatch(
      /SEARCH rc USING INDEX IX_paid_benchmark_request_cases_status \(request_id=\? AND status=\?\)/
    );
    expect(detail).not.toMatch(
      /\bSCAN (?:rc|paid_benchmark_request_cases|run|benchmark_case_runs)\b/
    );
    expectCaseRunKeySeek(detail, 'run');
  });

  it('derives owed paid pairs from canonical runs despite stale mirrored rows', async () => {
    insertRequest('request-live', { status: 'active', planCases: 6 });
    // Stale queued mirrors whose canonical runs already settled or failed are not owed.
    insertRequestCase('request-live', {
      model: 'vendor/settled',
      caseId: 'case-a',
      status: 'queued',
    });
    insertCaseRun({
      model: 'vendor/settled',
      caseId: 'case-a',
      status: 'settled',
      resultUsable: 1,
    });
    insertRequestCase('request-live', {
      model: 'vendor/failed',
      caseId: 'case-a',
      status: 'queued',
    });
    insertCaseRun({ model: 'vendor/failed', caseId: 'case-a', status: 'failed' });
    // A queued mirror backed by a running or missing canonical run is still owed.
    insertRequestCase('request-live', {
      model: 'vendor/running',
      caseId: 'case-a',
      status: 'queued',
    });
    insertCaseRun({ model: 'vendor/running', caseId: 'case-a', status: 'running' });
    insertRequestCase('request-live', {
      model: 'vendor/missing',
      caseId: 'case-a',
      status: 'running',
    });
    // A newer-generation mirror row never adopts an older run's settled status.
    insertRequestCase('request-live', {
      model: 'vendor/newer',
      caseId: 'case-a',
      status: 'queued',
      generation: 2,
    });
    insertCaseRun({
      model: 'vendor/newer',
      caseId: 'case-a',
      status: 'settled',
      resultUsable: 1,
    });
    // A recorded done row is never owed regardless of its canonical run.
    insertRequestCase('request-live', {
      model: 'vendor/done',
      caseId: 'case-a',
      status: 'done',
    });
    insertCaseRun({ model: 'vendor/done', caseId: 'case-a', status: 'queued' });

    const captured: string[] = [];
    const pairs = await listPaidRequestedPairs(capturingD1(captured), {
      ownerType: 'user',
      ownerId: 'user-1',
      router: 'efficient',
      engineIdentity: ENGINE,
      models: [
        'vendor/settled',
        'vendor/failed',
        'vendor/running',
        'vendor/missing',
        'vendor/newer',
        'vendor/done',
      ],
    });
    expect([...pairs].sort()).toEqual(
      [
        exactPairKey('vendor/running', ''),
        exactPairKey('vendor/missing', ''),
        exactPairKey('vendor/newer', ''),
      ].sort()
    );
    const sql = captured.find(statement => statement.includes('SELECT DISTINCT rq.model'));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toMatch(
      /SEARCH req USING (?:COVERING )?INDEX IX_paid_benchmark_requests_owner_router_engine_status \(owner_type=\? AND owner_id=\? AND router=\? AND engine_identity=\? AND status=\?\)/
    );
    expect(detail).not.toMatch(/\bSCAN (?:req|paid_benchmark_requests)\b/);
    expectCaseRunKeySeek(detail, 'case_run');
  });

  it('seeks latest paid requests on the owner index and paused cases on the status index', async () => {
    insertRequest('old-pause', { status: 'paused', planCases: 1, routerId: 'router-a' });
    sqlite
      .prepare(
        "UPDATE paid_benchmark_requests SET created_at = ?, pause_reason = 'no_funds' WHERE id = 'old-pause'"
      )
      .run('2026-12-01T00:00:00.000Z');
    insertRequestCase('old-pause', { model: 'vendor/alpha', caseId: 'case-a', status: 'paused' });
    insertRequest('new-done', { status: 'completed', planCases: 1, routerId: 'router-a' });
    sqlite
      .prepare("UPDATE paid_benchmark_requests SET created_at = ? WHERE id = 'new-done'")
      .run('2026-12-02T00:00:00.000Z');
    insertRequest('paused-b', { status: 'paused', planCases: 1, routerId: 'router-b' });
    insertRequestCase('paused-b', { model: 'vendor/beta', caseId: 'case-b', status: 'paused' });

    const captured: string[] = [];
    const summaries = await listLatestBenchmarkSummariesForRouters(capturingD1(captured), {
      ownerType: 'user',
      ownerId: 'user-1',
      routerIds: ['router-a', 'router-b'],
    });
    expect(summaries.paused.get('router-a')).toBeUndefined();
    expect(summaries.paused.get('router-b')).toEqual({
      reason: null,
      pausedModels: ['vendor/beta'],
    });
    expect(summaries.active.size).toBe(0);

    const latestSql = captured.find(statement =>
      statement.includes('FROM json_each(?) AS requested')
    );
    expect(latestSql).toBeDefined();
    const latestDetail = plan(latestSql as string);
    expect(latestDetail).toContain('IX_paid_benchmark_requests_owner');
    expect(latestDetail).not.toMatch(/\bSCAN (?:req|latest|paid_benchmark_requests)\b/);
    expect(latestDetail).not.toContain('TEMP B-TREE');

    const casesSql = captured.find(statement =>
      statement.includes('SELECT DISTINCT request_id, model')
    );
    expect(casesSql).toBeDefined();
    const casesDetail = plan(casesSql as string);
    expect(casesDetail).toContain('IX_paid_benchmark_request_cases_status');
    expect(casesDetail).not.toMatch(/\bSCAN (?:rc|paid_benchmark_request_cases)\b/);
  });
});

describe('D1 overload pending and evidence query plans', () => {
  it('sweeps pending recovery through the decider router/engine index and pending primary key', () => {
    const detail = plan(LIST_PENDING_OUTPUT_RECOVERIES_SQL);
    expect(detail).toMatch(
      /SEARCH run USING COVERING INDEX IX_benchmark_runs_decider_router_engine \(router=\? AND engine_identity=\?\)/
    );
    expect(detail).toMatch(
      /SEARCH p USING (?:COVERING )?INDEX sqlite_autoindex_pending_decider_outputs_1 \(run_id=\?\)/
    );
    expect(detail).not.toMatch(/\bSCAN (?:benchmark_runs|run|pending_decider_outputs|p)\b/);
  });

  it('seeks batched stored draws and pending outputs by run then slot primary key', async () => {
    const input = {
      router: 'efficient' as const,
      engineIdentity: ENGINE,
      repetitions: 1,
      pairs: [{ model: 'vendor/alpha', variant: null }],
      minimumRevisions: {},
    };

    const drawCaptured: string[] = [];
    await readPairsStoredDraws(capturingD1(drawCaptured), input);
    const drawSql = drawCaptured.find(statement => statement.includes('case_results AS source'));
    expect(drawSql).toBeDefined();
    const drawDetail = plan(drawSql as string);
    expect(drawDetail).toMatch(
      /SEARCH run USING (?:COVERING )?INDEX IX_benchmark_runs_decider_settled_engine_started \(router=\? AND engine_identity=\?\)/
    );
    expect(drawDetail).toMatch(
      /SEARCH source USING (?:COVERING )?INDEX sqlite_autoindex_case_results_1 \(run_id=\? AND model=\? AND variant=\?\)/
    );
    expect(drawDetail).not.toMatch(/\bSCAN (?:benchmark_runs|run|case_results|source)\b/);
    expect(drawDetail).not.toContain('IX_case_results_slot');

    const pendingCaptured: string[] = [];
    await readPairsPendingOutputs(capturingD1(pendingCaptured), input);
    const pendingSql = pendingCaptured.find(statement =>
      statement.includes('pending_decider_outputs AS source')
    );
    expect(pendingSql).toBeDefined();
    const pendingDetail = plan(pendingSql as string);
    expect(pendingDetail).toMatch(
      /SEARCH run USING (?:COVERING )?INDEX IX_benchmark_runs_decider_settled_engine_started \(router=\? AND engine_identity=\?\)/
    );
    expect(pendingDetail).toMatch(
      /SEARCH source USING (?:COVERING )?INDEX sqlite_autoindex_pending_decider_outputs_1 \(run_id=\? AND model=\? AND variant=\?\)/
    );
    expect(pendingDetail).not.toMatch(
      /\bSCAN (?:benchmark_runs|run|pending_decider_outputs|source)\b/
    );
    expect(pendingDetail).not.toContain('IX_pending_decider_outputs_slot');

    for (const detail of [drawDetail, pendingDetail]) {
      expect(detail).toContain('MATERIALIZE compatible_runs');
      expect(detail).toContain('MATERIALIZE minimum_revisions');
      expect(detail).toContain(
        'SEARCH minimum USING AUTOMATIC COVERING INDEX (case_id=?) LEFT-JOIN'
      );
      expect(detail).not.toContain('SCAN minimum VIRTUAL TABLE');
      const profileAt = detail.indexOf('SEARCH profile USING');
      const sourceAt = detail.indexOf('SEARCH source USING');
      expect(profileAt).toBeGreaterThanOrEqual(0);
      expect(sourceAt).toBeGreaterThan(profileAt);
    }
  });

  it('bounds batched stored-draw work per slot as evidence grows', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'auto-routing-work-'));
    const file = join(directory, 'evidence.sqlite');
    try {
      const fileDb = new DatabaseSync(file);
      applyBenchmarkMigrations(fileDb);
      const caseCount = 120;
      const repetitions = 3;
      const minimumRevisions: Record<string, number> = {};
      fileDb
        .prepare(
          `INSERT INTO benchmark_runs
            (id, router, kind, status, started_at, engine_identity, repetitions,
              measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
            VALUES ('work-run', 'efficient', 'decider', 'completed',
              '2026-01-01T00:00:00.000Z', ?, ?, 3, 0.7, 1, 80)`
        )
        .run(ENGINE, repetitions);
      const insertDraw = fileDb.prepare(
        `INSERT OR REPLACE INTO case_results
          (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
            exit_code, prompt_revision, error)
          VALUES ('work-run', 'vendor/a', '', ?, 1, 10, 0.01, ?, 0, 0, ?, NULL)`
      );
      for (let index = 0; index < caseCount; index += 1) {
        const caseId = `work-case-${index}`;
        minimumRevisions[caseId] = 3;
        for (let rep = 0; rep < repetitions; rep += 1) insertDraw.run(caseId, rep, 3);
      }
      for (let index = 0; index < 150; index += 1) minimumRevisions[`work-extra-${index}`] = 3;
      const insertProfile = fileDb.prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, invalidated_at,
            requested_at, updated_at)
          VALUES ('efficient', ?, ?, ?, ?, 'running', ?, '2026-01-01T00:00:00.000Z',
            '2026-01-01T00:00:00.000Z')`
      );
      insertProfile.run('vendor/a', '', ENGINE, repetitions, '2026-01-01T00:00:00.000Z');
      for (let index = 0; index < 500; index += 1)
        insertProfile.run(
          `vendor/other-${index}`,
          '',
          ENGINE,
          repetitions,
          '2026-01-01T00:00:00.000Z'
        );
      fileDb.close();

      const recorded: { sql: string; params: unknown[] }[] = [];
      await readPairsStoredDraws(recordingPlanD1(recorded), {
        router: 'efficient',
        engineIdentity: ENGINE,
        repetitions,
        pairs: [{ model: 'vendor/a', variant: null }],
        minimumRevisions,
      });
      expect(recorded).toHaveLength(1);
      const { sql, params } = recorded[0]!;
      const work = pythonWorkCount(file, sql, params);
      const referenceWork = pythonWorkCount(
        file,
        `WITH ranked AS (
          SELECT source.model, source.variant, source.case_id, source.rep, source.cost_usd,
            ROW_NUMBER() OVER (
              PARTITION BY source.model, source.variant, source.case_id, source.rep
              ORDER BY run.started_at DESC, run.id DESC
            ) AS reuse_rank
          FROM json_each(?) AS wanted
          CROSS JOIN benchmark_runs AS run INDEXED BY IX_benchmark_runs_decider_settled_engine_started
          CROSS JOIN case_results AS source INDEXED BY sqlite_autoindex_case_results_1
            ON source.run_id = run.id
            AND source.model = wanted.value ->> 0
            AND source.variant = wanted.value ->> 1
          WHERE 1
            AND run.kind = 'decider' AND run.status IN ('completed', 'failed')
            AND run.router = ? AND run.engine_identity = ?
            AND source.rep < ?
            AND source.error IS NULL AND source.timed_out = 0 AND source.exit_code = 0
        )
        SELECT model, variant, case_id, rep, cost_usd FROM ranked WHERE reuse_rank = 1`,
        [params[1], params[2], params[3], params[4]]
      );
      expect(work).toBeLessThan(referenceWork + 40 * caseCount * repetitions + 6_000);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('seeks offline routing case results by the five-column primary-key prefix', async () => {
    const captured: string[] = [];
    await getRoutingCaseResultsForEntries(capturingD1(captured), [
      { entry: { model: 'vendor/alpha', variant: null }, runId: 'run-a' },
    ]);
    const sql = captured.find(statement => statement.includes('FROM json_each(?) AS requested'));
    expect(sql).toBeDefined();
    const detail = plan(sql as string);
    expect(detail).toMatch(
      /SEARCH cr USING INDEX sqlite_autoindex_case_results_1 \(run_id=\? AND model=\? AND variant=\?\)/
    );
    expect(detail).not.toMatch(/\bSCAN (?:case_results|cr)\b/);
  });
});
