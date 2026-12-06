/**
 * Real SQLite regression suite for the D1-overload fixes.
 *
 * Every assertion runs the production statement against the same migrations the Worker
 * applies, and the query-plan assertions fail if a rewrite stops using the primary key or
 * the index it was introduced for. The plan checks are the load bound: a scan is the bug.
 */
import type { Context } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import type { HonoEnv } from './hono-env';
import {
  acceptPaidAttemptUsageStatements,
  closeTerminalIncompletePaidRequestStatements,
  enqueuePaidCaseBatchStatements,
  failUnreconciledServingPairStatements,
  platformCoverageStatements,
  readLiveRequestPairStatement,
  readPaidBenchmarkProgress,
  readReusedRequestPairStatement,
  type PaidBenchmarkRequestRow,
  type PaidCaseKey,
} from './paid-case-store';
import {
  LANE_CANCELLED_CASE_COUNTS_SQL,
  getConfigRows,
  laneCancelledCaseCounts,
  listRuns,
} from './db';
import { ACTIVE_MEASUREMENT_REVISION } from './measurement-revision';
import { dispatchScheduler } from './run';
import { reconcilePaidPayerReceipts, stagePaidBenchmarkRequest } from './paid-benchmark';
import { benchmarkErrorHandler, isD1OverloadError } from './index';
import type { PaidBenchmarkPlan } from './paid-benchmark-plan';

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
    status?: string;
    engineIdentity?: string;
    repetitions?: number;
  } = {}
): void {
  sqlite
    .prepare(
      `INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at,
        min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
        measurement_revision, admission_marker
      ) VALUES (?, 'efficient', 'decider', ?, ?, ?, 0.7, 3, 4, ?, ?, ?, ?)`
    )
    .run(
      id,
      options.purpose ?? 'user',
      options.status ?? 'running',
      AT,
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
        ?, 0, 'user-1', '{}', ?, ?, ?)`
    )
    .run(
      id,
      options.routerId ?? `router-${id}`,
      ENGINE,
      options.status,
      options.planCases,
      AT,
      AT,
      options.status === 'active' ? AT : null
    );
}

function insertRequestCase(
  requestId: string,
  input: { model: string; caseId: string; status: string; rep?: number }
): void {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_request_cases (
        request_id, engine_identity, model, variant, rep, case_id, status,
        generation, covered_by_kilo, charged_microdollars, reason, updated_at
      ) VALUES (?, ?, ?, '', ?, ?, ?, 1, 0, 0, NULL, ?)`
    )
    .run(requestId, ENGINE, input.model, input.rep ?? 0, input.caseId, input.status, AT);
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

    // Reused slots travel as one INSERT … SELECT; the recount runs once for the slice.
    expect(
      captured.filter(sql => sql.includes('INSERT INTO paid_benchmark_request_cases'))
    ).toHaveLength(2);
    expect(captured.filter(sql => sql.includes('WITH counts AS'))).toHaveLength(1);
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
    // One cancelled-slot accounting read per run (the healthy sibling and the isolated
    // bad one), and none of the retired per-model probes.
    expect(captured.filter(sql => sql.includes('json_each(chunk.case_ids)'))).toHaveLength(2);
    expect(captured.filter(sql => sql.includes('AND chunk.model = ?'))).toHaveLength(0);
  });
});

describe('D1 overload surfacing', () => {
  function fakeContext(path: string): Context<HonoEnv> {
    return {
      req: { path },
      json: (body: unknown, status: number, headers?: Record<string, string>) =>
        new Response(JSON.stringify(body), { status, headers }),
    } as unknown as Context<HonoEnv>;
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
      const response = await benchmarkErrorHandler(err, fakeContext('/admin/config'));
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
        const response = await benchmarkErrorHandler(err, fakeContext('/admin/config'));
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
      const response = await benchmarkErrorHandler(err, fakeContext('/admin/config'));
      expect(response.status).toBe(500);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"benchmark_d1_error"'));
    } finally {
      warn.mockRestore();
    }
  });
});
