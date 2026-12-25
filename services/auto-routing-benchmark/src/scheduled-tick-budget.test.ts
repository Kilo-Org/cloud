import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DEFAULT_BENCHMARK_USER_ID } from '@kilocode/auto-routing-contracts';
import { mintingStsBinding, utsBotTokenAnswer } from './test-support/uts-bot-token';
import type { PaidBenchmarkPlan } from './paid-benchmark-plan';
import { computeEngineIdentity } from './run';
import worker from './index';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { seedBenchmarkConfig } from '../test/paid-benchmark-d1';

/**
 * The one-minute tick's D1 budget.
 *
 * D1 allows 1,000 queries per Worker invocation, and a `db.batch()` counts as one of them
 * (its statements are not counted individually; the "Batch limits" section of
 * https://developers.cloudflare.com/d1/platform/limits is explicit that the per-query limits
 * apply to each statement inside a batch, while the queries-per-invocation limit counts the
 * batch once). This suite drives the real `scheduled()` handler over the production migrations
 * with a counting binding, at the realistic worst case for every part of the tick, and reports
 * the per-component split so the paid-staging budget is sized against a measured total.
 */

const NOW = Date.parse('2026-11-23T07:00:00.000Z');
const ENGINE = computeEngineIdentity('decider', 'efficient');
const CASE_COUNT = 597;
const REPETITIONS = 3;
const AT = new Date(NOW).toISOString();

type QueryCounts = {
  /** What D1 counts against the 1,000-per-invocation limit: one per call, batch included. */
  queries: number;
  /** The stricter reading: a batch's statements counted one by one, for reference. */
  statements: number;
};

/**
 * A D1 binding that counts what the platform charges against the 1,000-queries-per-invocation
 * limit.
 *
 * `sqliteD1`'s round-trip hook fires exactly once per `run`/`all`/`first`/`raw`/`batch` call,
 * which is D1's own rule — a `batch()` is one query however many statements it carries — so
 * the hook supplies `queries`. The `batch` wrapper adds the statements a batch carries to
 * `statements`, the stricter reading, without touching `prepare` (whose statements must stay
 * attachable to this binding's batches).
 */
function countingDb(sqlite: DatabaseSync, counts: QueryCounts): D1Database {
  const db = sqliteD1(sqlite, () => {
    counts.queries += 1;
    counts.statements += 1;
  });
  return {
    prepare: db.prepare,
    exec: db.exec,
    async batch(statements: D1PreparedStatement[]) {
      counts.statements += Math.max(0, statements.length - 1);
      return db.batch(statements);
    },
  } as D1Database;
}

const CATALOG = { data: [{ id: 'vendor/one', pricing: { prompt: 1e-6, completion: 2e-6 } }] };

/**
 * The widest observed real pool (68 concrete pairs), every slot unmeasured. `platformCovered`
 * marks every slot as Kilo-paid instead, which is the fixture that exercises the covered
 * branch's platform-membership revalidation.
 */
function widestPlan(
  router: 'efficient' | 'frontier' = 'efficient',
  repetitions = REPETITIONS,
  caseCount = CASE_COUNT,
  platformCovered = false
): PaidBenchmarkPlan {
  const caseIds = Array.from({ length: caseCount }, (_, index) => `case-${index}`);
  const perPair = caseIds.length * repetitions;
  const bytes = Math.ceil(perPair / 8);
  const filled = btoa(String.fromCharCode(...new Uint8Array(bytes).fill(0xff)));
  const empty = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const slots = perPair * 68;
  return {
    version: 1,
    router,
    engineIdentity: computeEngineIdentity('decider', router),
    revision: 3,
    repetitions,
    caseIds,
    pairs: Array.from({ length: 68 }, (_, index) => ({
      model: `vendor/pair-${index}`,
      variant: '',
      serving: false,
      missing: filled,
      covered: platformCovered ? filled : empty,
      cost: caseIds.map(() => 1),
    })),
    counts: platformCovered
      ? { reused: 0, covered: slots, shared: 0, exclusive: 0 }
      : { reused: 0, covered: 0, shared: 0, exclusive: slots },
    estimateMicrodollars: slots,
    maximumMicrodollars: slots,
    aliases: [],
    projectId: 'bench-pool-project',
  };
}

/** Insert one paid-benchmark quote and its linked request, returning the request id. */
function insertPaidRequest(
  sqlite: DatabaseSync,
  options: {
    plan: PaidBenchmarkPlan;
    status: 'preparing' | 'active';
    ownerId: string;
  }
): string {
  const { plan, status, ownerId } = options;
  const requestId = crypto.randomUUID();
  const quoteId = crypto.randomUUID();
  const engine = plan.engineIdentity;
  const planCases = plan.pairs.length * plan.caseIds.length * plan.repetitions;
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_quotes
        (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
          engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
          plan_cases, expires_at, started_request_id, created_at, updated_at)
      VALUES (?, 'user', ?, NULL, ?, ?, 'pool-v1', ?, '{}', ?, 0, 0, ?, ?, ?, ?, ?)`
    )
    .run(
      quoteId,
      ownerId,
      plan.router,
      crypto.randomUUID(),
      engine,
      JSON.stringify(plan),
      planCases,
      new Date(NOW + 30 * 60_000).toISOString(),
      requestId,
      AT,
      AT
    );
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_requests
        (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
          engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
          charged_microdollars, plan_cases, staged_cases, pause_reason, actor_user_id,
          context, created_at, updated_at)
      VALUES (?, 'user', ?, NULL, ?, ?, 'pool-v1', ?, ?, ?, 0, 0, 0, ?, 0, NULL,
        ?, '{}', ?, ?)`
    )
    .run(
      requestId,
      ownerId,
      plan.router,
      crypto.randomUUID(),
      engine,
      status,
      quoteId,
      planCases,
      ownerId,
      AT,
      AT
    );
  return requestId;
}

/**
 * One `preparing` request per router shape, plus an `active` one to reconcile. `platformCovered`
 * makes every slot Kilo-paid AND gives every pair a live platform registry row, so the covered
 * branch stages a whole slice instead of aborting on its first slot.
 */
function seedPaidRequests(sqlite: DatabaseSync, platformCovered = false): void {
  const insert = (status: 'preparing' | 'active', plan: PaidBenchmarkPlan) => {
    const requestId = insertPaidRequest(sqlite, { plan, status, ownerId: 'user-1' });
    if (platformCovered)
      // `readPlatformRequestedPairs` reads exactly this column: without it the covered branch
      // aborts on its first slot and the fixture measures nothing.
      for (const pair of plan.pairs)
        sqlite
          .prepare(
            `INSERT OR IGNORE INTO benchmark_profiles
              (router, model, variant, engine_identity, repetitions, status, requested_at,
                updated_at, platform_requested, user_requested)
            VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, 1, 0)`
          )
          .run(
            plan.router,
            pair.model,
            pair.variant,
            plan.engineIdentity,
            plan.repetitions,
            AT,
            AT
          );
    return requestId;
  };
  // Both router shapes: an 88-slot efficient slice names about 30 distinct cases over 3
  // repetitions, and an 88-slot frontier slice names 88 cases over 1. Both must stay inside
  // D1's 100-bound-parameter limit, which the harness now enforces.
  insert('preparing', widestPlan('efficient', REPETITIONS, CASE_COUNT, platformCovered));
  insert('preparing', widestPlan('frontier', 1, 294, platformCovered));
  insert('active', widestPlan('efficient'));
}

/** A full claim pass: three running decider runs per router, so the drain may still start one. */
function seedRunningRuns(sqlite: DatabaseSync): void {
  for (const router of ['efficient', 'frontier'] as const) {
    for (let index = 0; index < 3; index += 1) {
      const runId = `${router}-run-${index}`;
      sqlite
        .prepare(
          `INSERT INTO benchmark_runs
            (id, router, kind, purpose, status, started_at, min_accuracy, switch_cost_factor,
              max_concurrency, repetitions, engine_identity, benchmark_user_id,
              benchmark_org_id, admission_marker)
          VALUES (?, ?, 'decider', 'platform', 'running', ?, 0.7, 1, 0, 3, ?, 'bench-user',
            'bench-org', ?)`
        )
        .run(runId, router, AT, ENGINE, crypto.randomUUID());
      sqlite.prepare('INSERT INTO scheduler_runs (run_id) VALUES (?)').run(runId);
      sqlite
        .prepare('INSERT INTO run_models (run_id, model, variant, enqueued) VALUES (?, ?, 1, 1)')
        .run(runId, `vendor/${router}-${index}`);
      sqlite
        .prepare(
          `INSERT INTO scheduler_chunks
            (id, run_id, model, variant, providers, rep, chunk, case_ids, status)
          VALUES (?, ?, ?, '', '[]', 0, 0, ?, 'pending')`
        )
        .run(
          `${runId}-chunk`,
          runId,
          `vendor/${router}-${index}`,
          JSON.stringify([`case-${index}`])
        );
    }
  }
}

/** Ten pending outputs per router, the most one tick re-queues for recovery. */
function seedPendingOutputs(sqlite: DatabaseSync): void {
  for (const router of ['efficient', 'frontier'] as const)
    for (let index = 0; index < 10; index += 1)
      sqlite
        .prepare(
          `INSERT INTO pending_decider_outputs
            (run_id, model, variant, case_id, rep, payload, grading_lease_until)
          VALUES (?, ?, '', ?, 0, '{}', 0)`
        )
        .run(`${router}-run-0`, `vendor/${router}-0`, `case-${index}`);
}

/** Today's alias sync mid-run: both routers owe two full owner pages per tick. */
function seedAliasSync(sqlite: DatabaseSync): void {
  for (const router of ['efficient', 'frontier'] as const) {
    for (let index = 0; index < 100; index += 1)
      sqlite
        .prepare(
          `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot,
            updated_at)
          VALUES (?, 'user', ?, ?, ?, ?)`
        )
        .run(
          router,
          `${router}-owner-${index.toString().padStart(3, '0')}`,
          crypto.randomUUID(),
          JSON.stringify({ entries: [{ model: 'vendor/one', pairs: [] }], previousEntries: [] }),
          AT
        );
    sqlite
      .prepare(
        `INSERT INTO benchmark_daily_alias_sync
          (router, day, attempts, platform_status, owner_pages, owner_done, updated_at)
        VALUES (?, '2026-11-23', 0, 'pending', 0, 0, ?)`
      )
      .run(router, AT);
  }
}

/**
 * `count` preparing requests whose stored plans are the widest shape (~250 KB of JSON each), so
 * the byte-bounded plan read is exercised at its real size.
 */
function seedWidePreparingRequests(sqlite: DatabaseSync, count: number): void {
  const plan = widestPlan('efficient');
  for (let index = 0; index < count; index += 1)
    insertPaidRequest(sqlite, { plan, status: 'preparing', ownerId: `user-${index}` });
}

/**
 * `count` preparing requests, each its own pool with a 200-slot plan so one 88-slot slice is
 * staged and the request stays `preparing`: the cost of serving many requests in one tick.
 */
function seedManyPreparingRequests(sqlite: DatabaseSync, count: number): void {
  const caseCount = 200;
  const plan: PaidBenchmarkPlan = {
    version: 1,
    router: 'efficient',
    engineIdentity: ENGINE,
    revision: 3,
    repetitions: 1,
    caseIds: Array.from({ length: caseCount }, (_, index) => `case-${index}`),
    pairs: [
      {
        model: 'vendor/many',
        variant: '',
        serving: false,
        missing: btoa(String.fromCharCode(...new Uint8Array(Math.ceil(caseCount / 8)).fill(0xff))),
        covered: btoa(String.fromCharCode(...new Uint8Array(Math.ceil(caseCount / 8)))),
        cost: Array.from({ length: caseCount }, () => 1),
      },
    ],
    counts: { reused: 0, covered: 0, shared: 0, exclusive: caseCount },
    estimateMicrodollars: caseCount,
    maximumMicrodollars: caseCount,
    aliases: [],
    projectId: 'bench-pool-project',
  };
  for (let index = 0; index < count; index += 1)
    insertPaidRequest(sqlite, { plan, status: 'preparing', ownerId: `user-${index}` });
}

describe('scheduled tick D1 budget (production migrations, real handler)', () => {
  const opened: Array<{ directory: string; sqlite: DatabaseSync }> = [];
  let send: Mock<(body: unknown) => Promise<void>>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    send = vi.fn<(body: unknown) => Promise<void>>(async () => undefined);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname.endsWith('/api/openrouter/models'))
        return new Response(JSON.stringify(CATALOG), { status: 200 });
      if (url.pathname.endsWith('/internal/bot-tokens')) {
        if (typeof init?.body !== 'string') throw new Error('expected a string request body');
        const body = JSON.parse(init.body) as {
          audience: string;
          scope: string;
        };
        return new Response(JSON.stringify(utsBotTokenAnswer(body.audience, body.scope)), {
          status: 200,
        });
      }
      if (url.pathname.includes('/models'))
        return new Response(JSON.stringify(CATALOG), { status: 200 });
      return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 404 });
    });
  });

  afterEach(() => {
    for (const { sqlite, directory } of opened.splice(0)) {
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** SQL texts of the plan-body reads this tick issued (the chunked `SELECT id, plan` reads). */
  const planReads: string[] = [];

  function newTickDb(): DatabaseSync {
    const directory = mkdtempSync(join(tmpdir(), 'benchmark-tick-budget-'));
    const sqlite = new DatabaseSync(join(directory, 'tick.sqlite'));
    applyBenchmarkMigrations(sqlite);
    // A real deployment runs an internal bot user; the fixture's placeholder default is
    // refused by the identity resolver, which would stop the drain and alias sync early.
    seedBenchmarkConfig(sqlite, 'efficient', DEFAULT_BENCHMARK_USER_ID);
    seedBenchmarkConfig(sqlite, 'frontier', DEFAULT_BENCHMARK_USER_ID);
    sqlite
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('2026-01-01T00:00:00.000Z');
    opened.push({ directory, sqlite });
    return sqlite;
  }

  /** One real one-minute tick over `sqlite`, returning what it cost D1 and the plan reads it made. */
  async function runTick(sqlite: DatabaseSync): Promise<QueryCounts & { planReads: number }> {
    const counts = { queries: 0, statements: 0 };
    const counting = countingDb(sqlite, counts);
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      BENCH_DB: {
        prepare(sql: string) {
          if (sql.includes('SELECT id, plan FROM paid_benchmark_quotes')) planReads.push(sql);
          return counting.prepare(sql);
        },
        batch: counting.batch,
        exec: counting.exec,
      } as D1Database,
      BENCH_QUEUE: {
        send,
        sendBatch: async (messages: { body: unknown }[]) => {
          for (const message of messages) await send(message.body);
        },
      },
      KILO_WEB_API_BASE_URL: 'https://web.test',
      KILO_CLI_API_URL: 'http://localhost:3000',
      BENCH_RESULT_URL: 'https://bench.test/container/case-result',
      BENCHMARK_SCHEDULER_CONFIG: '{}',
      INTERNAL_API_SECRET_PROD: { get: async () => 'secret' },
      STS: mintingStsBinding({ INTERNAL_API_SECRET: 'secret' }),
    } as unknown as Env;
    planReads.length = 0;
    await worker.scheduled({ cron: '* * * * *' } as ScheduledController, env);
    return { ...counts, planReads: planReads.length };
  }

  it('keeps a worst-case one-minute tick inside the 1,000-query limit, with the split', async () => {
    // Everything the tick does except paid staging: full claim pass over six running runs,
    // twenty pending outputs to re-queue, two full owner pages per router for today's sync.
    const otherSqlite = newTickDb();
    seedRunningRuns(otherSqlite);
    seedPendingOutputs(otherSqlite);
    seedAliasSync(otherSqlite);
    const other = await runTick(otherSqlite);
    expect(send.mock.calls.length).toBeGreaterThan(0);

    // The same tick with the widest paid plan staging its next slice, plus an active request.
    const worstSqlite = newTickDb();
    seedRunningRuns(worstSqlite);
    seedPendingOutputs(worstSqlite);
    seedAliasSync(worstSqlite);
    seedPaidRequests(worstSqlite);
    const worst = await runTick(worstSqlite);

    // The covered shape: every slot promised Kilo-paid with no latched platform run, which is
    // the branch that revalidates the pair's platform membership while staging.
    const coveredSqlite = newTickDb();
    seedRunningRuns(coveredSqlite);
    seedPendingOutputs(coveredSqlite);
    seedAliasSync(coveredSqlite);
    seedPaidRequests(coveredSqlite, true);
    const covered = await runTick(coveredSqlite);

    // Wide plans preparing at once, enough that their stored JSON together exceeds the 2 MB
    // chunk budget (each plan is ~135 KB here), so the read must split into more than one query.
    // The byte total is asserted from the database below, not assumed.
    const wideSqlite = newTickDb();
    seedRunningRuns(wideSqlite);
    seedPendingOutputs(wideSqlite);
    seedAliasSync(wideSqlite);
    seedWidePreparingRequests(wideSqlite, 20);
    const wideStoredBytes = Number(
      (
        wideSqlite
          .prepare(
            `SELECT COALESCE(SUM(length(plan)), 0) AS bytes FROM paid_benchmark_quotes
            WHERE id IN (SELECT quote_id FROM paid_benchmark_requests)`
          )
          .get() as { bytes: number } | undefined
      )?.bytes ?? 0
    );
    const wide = await runTick(wideSqlite);

    // Fifty preparing requests, each staging one 88-slot slice: the per-request fixed reads
    // (quote, counts, settle) are what a cap of 50 actually costs per tick.
    const manySqlite = newTickDb();
    seedRunningRuns(manySqlite);
    seedPendingOutputs(manySqlite);
    seedAliasSync(manySqlite);
    seedManyPreparingRequests(manySqlite, 50);
    const many = await runTick(manySqlite);

    const components = {
      other: other.queries,
      staging: worst.queries - other.queries,
      worst: worst.queries,
      worstStatements: worst.statements,
      coveredWorst: covered.queries,
      manyWorst: many.queries,
      widePlans: wide.queries,
      widePlanReads: wide.planReads,
      wideStoredBytes,
    };
    console.error(JSON.stringify(components));

    // Both router shapes staged for real: a frontier slice (1 repetition, 294 cases) binds just
    // as many parameters as an efficient one, so a silent binding failure on either would show
    // up here as a zero count.
    for (const router of ['efficient', 'frontier']) {
      const row = worstSqlite
        .prepare(
          `SELECT COALESCE(SUM(staged_cases), 0) AS staged FROM paid_benchmark_requests
          WHERE status = 'preparing' AND router = ?`
        )
        .get(router) as { staged: number } | undefined;
      expect(Number(row?.staged ?? 0)).toBeGreaterThan(0);
    }

    // Staging carries the 4,400-slot budget in 50 batches of 88, each with three slice reads
    // and a recount; both router shapes (efficient, 3 repetitions; frontier, 1) are preparing.
    expect(components.staging).toBeLessThanOrEqual(420);
    // The covered fixture stages a full covered slice for both router shapes (platform
    // ownership is seeded, so the branch does not abort), and the pair's platform membership is
    // read once per slice rather than per slot: a per-slot read would add ~88 queries per batch
    // of this fixture, thousands per tick.
    const coveredStaged = coveredSqlite
      .prepare(
        `SELECT COALESCE(SUM(staged_cases), 0) AS staged FROM paid_benchmark_requests
        WHERE status IN ('preparing', 'active')`
      )
      .get() as { staged: number } | undefined;
    expect(Number(coveredStaged?.staged ?? 0)).toBeGreaterThan(0);
    expect(
      coveredSqlite
        .prepare("SELECT COUNT(*) AS failed FROM paid_benchmark_requests WHERE status = 'failed'")
        .get()
    ).toEqual({ failed: 0 });
    expect(components.coveredWorst).toBeLessThanOrEqual(700);
    // Serving the full cap: 50 requests each taking one slice, plus every other part of the
    // tick, must still fit.
    expect(components.manyWorst).toBeLessThanOrEqual(700);
    // Several wide plans in one tick: their staging still fits, and every one of them advanced
    // (the byte-bounded read does not drop a request).
    expect(components.widePlans).toBeLessThanOrEqual(700);
    // The split is real, measured on this tick alone: the served plans together exceed the
    // chunk budget, so the read had to run more than once.
    expect(components.wideStoredBytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(wide.planReads).toBeGreaterThanOrEqual(2);
    const wideStaged = wideSqlite
      .prepare(`SELECT COUNT(*) AS moved FROM paid_benchmark_requests WHERE staged_cases > 0`)
      .get() as { moved: number } | undefined;
    expect(Number(wideStaged?.moved ?? 0)).toBe(20);
    // The whole tick keeps a wide margin under D1's hard limit of 1,000 queries per
    // invocation: about a third stays free for anything a future addition needs.
    expect(components.worst).toBeLessThanOrEqual(700);
    expect(components.worst).toBeLessThan(1_000);
  }, 60_000);

  it('runs the usage-receipts pass once per one-minute tick', async () => {
    vi.useRealTimers();
    const sqlite = newTickDb();
    const usageId = 'aaaa1111-1111-4111-8111-111111111111';
    sqlite
      .prepare(
        `INSERT INTO paid_model_requests
          (id, engine_identity, model, variant, rep, case_id, generation, pool_request_id,
            state, assignment_id, owner_type, owner_id, platform_covered, reason, api,
            executor_user_id, project_id, usage_id, platform_organization_id,
            created_at, updated_at)
        VALUES ('receipts-tick-1', 'engine-test', 'vendor/alpha', 'high', 0, 'case-a', 1, NULL,
          'admitted', 'bbbb2222-2222-4222-8222-222222222222', 'user', 'user-1', 0, NULL,
          'chat/completions', 'bench-user', 'project-test', ?, NULL, ?, ?)`
      )
      .run(usageId, AT, AT);
    let receiptPosts = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname.endsWith('/api/internal/usage/receipts') && init?.method === 'POST') {
        receiptPosts += 1;
        if (typeof init.body !== 'string') throw new Error('expected a string request body');
        const body = JSON.parse(init.body) as { usageIds: string[] };
        return new Response(
          JSON.stringify({
            receipts: body.usageIds.map(id => ({
              usageId: id,
              status: 'pending',
              microdollars: null,
              payerType: null,
              payerId: null,
              projectId: null,
              requestedModel: null,
              model: null,
              createdAt: null,
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.pathname.endsWith('/api/openrouter/models'))
        return new Response(JSON.stringify(CATALOG), { status: 200 });
      if (url.pathname.endsWith('/internal/bot-tokens')) {
        if (typeof init?.body !== 'string') throw new Error('expected a string request body');
        const body = JSON.parse(init.body) as { audience: string; scope: string };
        return new Response(JSON.stringify(utsBotTokenAnswer(body.audience, body.scope)), {
          status: 200,
        });
      }
      if (url.pathname.includes('/models'))
        return new Response(JSON.stringify(CATALOG), { status: 200 });
      return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 404 });
    });

    await runTick(sqlite);

    expect(receiptPosts).toBe(4);
    expect(
      sqlite.prepare('SELECT state FROM paid_model_requests WHERE id = ?').get('receipts-tick-1')
    ).toEqual({ state: 'admitted' });
  }, 30_000);
});
