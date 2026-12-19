import { describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  benchmarkProjectId,
  type BenchmarkConfig,
  type CustomRouterBenchmarkContext,
} from '@kilocode/auto-routing-contracts';
import { openPaidDatabase } from '../test/paid-benchmark-d1';
import { sqliteD1 } from '../test/sqlite-d1';
import { exactPairKey } from './db';
import type { MeasuredCase } from './measurement-revision';
import {
  buildPaidBenchmarkPlan,
  paidPendingOutputsSql,
  paidReuseDrawsSql,
  paidSlotEligibilitySql,
  PAID_EVIDENCE_PAIRS_PER_QUERY,
  planSlotAt,
  planSlotCount,
  planSlotIsCovered,
  planSlotIsMissing,
  readOpenCaseRunsForPairs,
  readPairsPendingOutputs,
  readPairsStoredDraws,
  readServingPairsStillReady,
  stableStringify,
  terminalPairReason,
} from './paid-benchmark-plan';

const CATALOG = {
  data: [
    {
      id: 'vendor/alpha',
      pricing: { prompt: 1e-6, completion: 2e-6 },
      opencode: { variants: { high: { reasoning: { effort: 'high' } } } },
    },
    {
      id: 'vendor/unpriced',
      pricing: null,
    },
    {
      id: 'vendor/cheap',
      pricing: { prompt: 2e-7, completion: 4e-7 },
    },
    {
      id: '~vendor/latest',
      alias_target: 'vendor/alpha',
      pricing: null,
    },
  ],
};

const CONFIG = {
  router: 'efficient',
  deciderModels: [],
  minAccuracy: 0.7,
  accuracyNoiseBand: 0.05,
  classifierRepetitions: 1,
  classifierMaxP95LatencyMs: null,
  switchHorizonTurns: 3,
  switchCostFactor: 1,
  bestAccuracySwitchThreshold: 0,
  lowConfidenceThreshold: 0,
  benchmarkUserId: 'bench-user',
  benchmarkOrgId: 'bench-org',
  updatedAt: '2026-01-01T00:00:00.000Z',
  updatedBy: null,
  productionTokenProfile: null,
} as unknown as BenchmarkConfig;

const ENGINE = 'engine-test';
const ROUTER_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID });

function fixtureCase(id: string, extra: Record<string, unknown> = {}): MeasuredCase {
  return {
    id,
    taskType: 'implementation',
    subtaskType: 'feature_development',
    systemPrompt: 'Answer with the exact output.',
    userPrompt: 'const n = 1; console.log(n);',
    check: { kind: 'exact', value: '1' },
    ...extra,
  } as unknown as MeasuredCase;
}

const CASES = [fixtureCase('case-a'), fixtureCase('case-b'), fixtureCase('case-c')];

function context(entries: CustomRouterBenchmarkContext['entries']): CustomRouterBenchmarkContext {
  return {
    ownerType: 'user',
    ownerId: 'user-1',
    baseRouter: 'efficient',
    entries,
    clientEvalEntryKeys: entries
      .filter(entry => entry.kind === 'client')
      .map(entry => (entry.kind === 'client' ? `client:${entry.provider}/${entry.model}` : '')),
  };
}

function fetchCatalog(): typeof fetch {
  return fetchCatalogData(CATALOG);
}

function fetchCatalogData(data: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

/**
 * A D1 binding that records every executed statement (with its bound values) and the peak
 * number of queries in flight at once. A serial per-pair waterfall shows up as a low peak and
 * many statements; batched/parallel reads show up as a single wave.
 */
function instrumentedPlanDb(sqlite: DatabaseSync) {
  const base = sqliteD1(sqlite);
  let inFlight = 0;
  let maxInFlight = 0;
  const queries: { sql: string; params: unknown[] }[] = [];
  const rawStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const statementsMeta = new WeakMap<D1PreparedStatement, { sql: string; params: unknown[] }>();
  type AsyncMethod = (...args: unknown[]) => Promise<unknown>;
  const execute = <T>(work: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return Promise.resolve()
      .then(work)
      .finally(() => {
        inFlight -= 1;
      });
  };
  const wrapStatement = (
    statement: D1PreparedStatement,
    sql: string,
    params: unknown[]
  ): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === 'bind')
          return (...values: unknown[]) =>
            wrapStatement(target.bind(...(values as never[])), sql, values);
        if (
          property === 'all' ||
          property === 'first' ||
          property === 'raw' ||
          property === 'run'
        ) {
          const method = target[property] as unknown as AsyncMethod;
          return (...args: unknown[]) => {
            queries.push({ sql, params });
            return execute(() => method.apply(target, args));
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1PreparedStatement;
    rawStatements.set(proxy, statement);
    statementsMeta.set(proxy, { sql, params });
    return proxy;
  };
  const db = {
    prepare(sql: string) {
      return wrapStatement(base.prepare(sql), sql, []);
    },
    exec: base.exec.bind(base),
    batch(statements: D1PreparedStatement[]) {
      const raw: D1PreparedStatement[] = [];
      for (const statement of statements) {
        const meta = statementsMeta.get(statement);
        queries.push(meta ?? { sql: 'batch', params: [] });
        raw.push(rawStatements.get(statement) ?? statement);
      }
      return execute(() => base.batch(raw));
    },
  } as unknown as D1Database;
  return { db, queries, maxInFlight: () => maxInFlight };
}

async function plan(
  input: {
    entries?: CustomRouterBenchmarkContext['entries'];
    cases?: MeasuredCase[];
  } = {}
) {
  const { db } = openPaidDatabase();
  return buildPaidBenchmarkPlan(
    { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
    {
      context: context(input.entries ?? [{ kind: 'gateway', model: 'vendor/alpha' }]),
      engineIdentity: ENGINE,
      projectId: PROJECT_ID,
      config: CONFIG,
      cases: input.cases ?? CASES,
    }
  );
}

function storeDraw(
  sqlite: DatabaseSync,
  input: {
    runId: string;
    startedAt: string;
    model: string;
    variant: string;
    caseId: string;
    rep: number;
    costUsd: number;
    promptRevision?: number;
  }
): void {
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO benchmark_runs
        (id, router, kind, status, started_at, engine_identity, repetitions,
          measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
      VALUES (?, 'efficient', 'decider', 'completed', ?, ?, 3, 3, 0.7, 1, 80)`
    )
    .run(input.runId, input.startedAt, ENGINE);
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO case_results
        (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
          exit_code, prompt_revision)
      VALUES (?, ?, ?, ?, 1, 10, ?, ?, 0, 0, ?)`
    )
    .run(
      input.runId,
      input.model,
      input.variant,
      input.caseId,
      input.costUsd,
      input.rep,
      input.promptRevision ?? 3
    );
}

describe('paid benchmark plan', () => {
  it('prices every missing repetition from the catalog and approves exactly the maximum', async () => {
    const outcome = await plan();
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    const { plan: ready } = outcome;
    expect(ready.pairs.map(pair => pair.model)).toEqual(['vendor/alpha']);
    expect(ready.caseIds).toEqual(['case-a', 'case-b', 'case-c']);
    expect(ready.repetitions).toBe(3);
    expect(planSlotCount(ready)).toBe(9);
    expect(ready.counts).toEqual({ reused: 0, covered: 0, shared: 0, exclusive: 9 });
    // 20k harness input tokens at $1/M plus 512 output tokens at $2/M, rounded up.
    const perCase = 20_000 * 1e-6 + 512 * 2e-6;
    expect(ready.maximumMicrodollars).toBe(Math.ceil(perCase * 1e6) * 9);
    expect(ready.estimateMicrodollars).toBe(ready.maximumMicrodollars);
    const first = planSlotAt(ready, 0);
    expect(first).toEqual({ pairIndex: 0, caseIndex: 0, rep: 0 });
    expect(planSlotIsMissing(ready, 0, 0, 0)).toBe(true);
    expect(planSlotIsCovered(ready, 0, 0, 0)).toBe(false);
  });

  it('reuses a stored draw only for its own repetition index', async () => {
    const { db, sqlite } = openPaidDatabase();
    storeDraw(sqlite, {
      runId: 'run-1',
      startedAt: '2026-01-01T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.02,
    });
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.counts.reused).toBe(1);
    expect(outcome.plan.counts.exclusive).toBe(8);
    // The stored draw is the measured price of that case.
    expect(outcome.plan.pairs[0]?.cost[0]).toBe(20_000);
  });

  it('ignores a draw below the case minimum revision and one invalidated after its run', async () => {
    const { db, sqlite } = openPaidDatabase();
    storeDraw(sqlite, {
      runId: 'run-old',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'supp-agent-term-pwd-base',
      rep: 0,
      costUsd: 0.01,
      promptRevision: 2,
    });
    storeDraw(sqlite, {
      runId: 'run-invalidated',
      startedAt: '2026-01-01T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-b',
      rep: 1,
      costUsd: 0.01,
    });
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, invalidated_at,
            requested_at, updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'running',
          '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: [fixtureCase('supp-agent-term-pwd-base'), fixtureCase('case-b')],
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.counts.reused).toBe(0);
    expect(outcome.plan.counts.exclusive).toBe(6);
  });

  it('shares one slot eligibility predicate across reuse and pending-output reads', () => {
    const { sqlite } = openPaidDatabase();
    storeDraw(sqlite, {
      runId: 'run-below-min',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'supp-agent-term-pwd-base',
      rep: 0,
      costUsd: 0.01,
      promptRevision: 2,
    });
    storeDraw(sqlite, {
      runId: 'run-invalidated',
      startedAt: '2026-01-01T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-b',
      rep: 0,
      costUsd: 0.01,
    });
    storeDraw(sqlite, {
      runId: 'run-outside-case',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'outside-case',
      rep: 0,
      costUsd: 0.01,
    });
    storeDraw(sqlite, {
      runId: 'run-outside-rep',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-a',
      rep: 2,
      costUsd: 0.01,
    });
    storeDraw(sqlite, {
      runId: 'run-eligible',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-a',
      rep: 1,
      costUsd: 0.02,
    });
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, invalidated_at,
            requested_at, updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'running',
          '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const predicate = paidSlotEligibilitySql({ caseIds: true, reps: true });
    expect(predicate.match(/\?/g) ?? []).toHaveLength(8);
    const rows = sqlite
      .prepare(
        `SELECT source.case_id, source.rep
        FROM case_results AS source
        CROSS JOIN benchmark_runs AS run
        WHERE run.id = source.run_id${predicate}
        ORDER BY source.run_id`
      )
      .all(
        'efficient',
        ENGINE,
        3,
        'vendor/alpha',
        'high',
        JSON.stringify(['supp-agent-term-pwd-base', 'case-b', 'case-a']),
        JSON.stringify([0, 1]),
        JSON.stringify({ 'supp-agent-term-pwd-base': 3 })
      );
    expect(rows).toEqual([{ case_id: 'case-a', rep: 1 }]);
    expect(paidReuseDrawsSql({ caseIds: true, reps: true })).toContain(predicate);
    expect(paidPendingOutputsSql({ caseIds: true, reps: true })).toContain(predicate);
  });

  it('classifies sticky platform coverage and existing payers without charging the user', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs
          (engine_identity, model, variant, rep, case_id, status, platform_covered,
            result_usable, created_at, updated_at)
        VALUES (?, 'vendor/alpha', 'high', 0, 'case-a', 'running', 1, 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs
          (engine_identity, model, variant, rep, case_id, status, platform_covered,
            result_usable, created_at, updated_at)
        VALUES (?, 'vendor/alpha', 'high', 1, 'case-a', 'queued', 0, 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_payers
          (engine_identity, model, variant, rep, case_id, generation, owner_type, owner_id,
            request_id, status, created_at, updated_at)
        VALUES (?, 'vendor/alpha', 'high', 1, 'case-a', 1, 'user', 'user-2',
          'request-other', 'eligible', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    const { plan: ready } = outcome;
    expect(ready.counts.covered).toBe(1);
    expect(ready.counts.shared).toBe(1);
    expect(ready.counts.exclusive).toBe(7);
    expect(planSlotIsCovered(ready, 0, 0, 0)).toBe(true);
    expect(planSlotIsMissing(ready, 0, 0, 0)).toBe(true);
    // One case's catalog price at the fixture's rates: 20k input tokens at $1/M plus 512
    // output tokens at $2/M = $0.021024, i.e. 21_024 microdollars.
    expect(ready.pairs[0]?.cost[0]).toBe(21_024);
    // Covered slot costs the user nothing; the shared slot splits one case cost in two, and
    // the approved maximum is the whole cost of the eight slots that are not covered.
    expect(ready.estimateMicrodollars).toBe(21_024 * 7 + 10_512);
    expect(ready.maximumMicrodollars).toBe(21_024 * 8);
  });

  it('keeps a fully reused quote at zero even when the catalog cannot price the model', async () => {
    const { db, sqlite } = openPaidDatabase();
    for (const caseId of ['case-a', 'case-b', 'case-c'])
      for (let rep = 0; rep < 3; rep += 1)
        storeDraw(sqlite, {
          runId: `run-${caseId}-${rep}`,
          startedAt: '2026-01-01T00:00:00.000Z',
          model: 'vendor/unpriced',
          variant: '',
          caseId,
          rep,
          costUsd: 0.01,
        });
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/unpriced' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.counts.reused).toBe(9);
    expect(outcome.plan.maximumMicrodollars).toBe(0);
    expect(outcome.plan.estimateMicrodollars).toBe(0);
  });

  it('fails closed when a slot that must be measured has no price', async () => {
    const outcome = await plan({ entries: [{ kind: 'gateway', model: 'vendor/unpriced' }] });
    expect(outcome.status).toBe('blocked');
    if (outcome.status !== 'blocked') return;
    expect(outcome.retryable).toBe(true);
    expect(outcome.reason).toContain('cannot price');
  });

  it('prices a long-context case from the catalog, never from a short-case mean', async () => {
    const { db, sqlite } = openPaidDatabase();
    storeDraw(sqlite, {
      runId: 'run-cheap',
      startedAt: '2026-01-01T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.001,
    });
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: [
          fixtureCase('case-a'),
          fixtureCase('long-case', {
            longContext: { generator: 'fixture', seed: 1, targetTokens: 100_000 },
          }),
        ],
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.pairs[0]?.cost[1]).toBe(Math.ceil((100_000 * 1e-6 + 512 * 2e-6) * 1e6));
  });

  it('treats a pair already ready at this engine as serving, not as new demand', async () => {
    const { db, sqlite } = openPaidDatabase();
    // The pair is ready at this engine identity and repetition count: it serves today.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    // No revision-3 probe/pwd-base slot becomes demand for a model that already serves, and
    // no quote is produced at all: the pool keeps serving without asking for a benchmark.
    expect(outcome).toEqual({ status: 'empty' });
  });

  it('quotes only the unserved pair when the pool mixes serving and new targets', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([
          { kind: 'gateway', model: 'vendor/alpha' },
          { kind: 'gateway', model: 'vendor/cheap' },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status === 'blocked' ? `blocked: ${outcome.reason}` : outcome.status).toBe(
      'ready'
    );
    if (outcome.status !== 'ready') return;
    // The serving pair costs nothing and the new target is the only demand.
    expect(outcome.plan.counts.reused).toBe(9);
    expect(outcome.plan.counts.exclusive).toBe(9);
    expect(outcome.plan.pairs.map(pair => pair.model)).toEqual(['vendor/alpha', 'vendor/cheap']);
    expect(outcome.plan.pairs[0]?.cost.every(cost => cost === 0)).toBe(true);
    expect(outcome.plan.maximumMicrodollars).toBeGreaterThan(0);
  });

  it('still quotes a pair whose ready profile is at another engine identity', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', 'engine-other', 3, 'ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run();
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.counts.exclusive).toBe(9);
    expect(outcome.plan.maximumMicrodollars).toBeGreaterThan(0);
  });

  it('quotes a zero plan that moves a saved pin to the alias current target', async () => {
    const { db, sqlite } = openPaidDatabase();
    // The alias now resolves to vendor/alpha, and a ready measurement for that target already
    // exists from another pool's shared result. This pool still pins the old target, so the
    // only thing left is the owner's explicit decision to move that pin.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([
          {
            kind: 'gateway',
            model: '~vendor/latest',
            servingPin: { model: 'vendor/old-target', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    // Every slot is a free reuse of the already measured target: nothing is staged as work.
    expect(outcome.plan.counts).toEqual({ reused: 9, covered: 0, shared: 0, exclusive: 0 });
    expect(outcome.plan.estimateMicrodollars).toBe(0);
    expect(outcome.plan.maximumMicrodollars).toBe(0);
    expect(outcome.plan.pairs).toHaveLength(1);
    expect(outcome.plan.pairs[0]).toMatchObject({ model: 'vendor/alpha', serving: true });
    // The plan names the exact alias and its current target, so the callback moves that pin.
    expect(outcome.plan.aliases).toEqual([{ model: '~vendor/latest', target: 'vendor/alpha' }]);
  });

  it('publishes only the alias whose pin must move, never an unchanged sibling alias', async () => {
    const { db, sqlite } = openPaidDatabase();
    // Both aliases resolve to ready targets, and only `~vendor/latest` still pins a stale one.
    const insertProfile = sqlite.prepare(
      `INSERT INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at)
      VALUES ('efficient', ?, ?, ?, 3, 'ready', 'run-ready',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
    );
    insertProfile.run('vendor/alpha', 'high', ENGINE);
    insertProfile.run('vendor/cheap', '', ENGINE);
    const twoAliasCatalog = {
      data: [
        ...CATALOG.data,
        { id: '~vendor/settled', alias_target: 'vendor/cheap', pricing: null },
      ],
    };
    const outcome = await buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: (async () =>
          new Response(JSON.stringify(twoAliasCatalog), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
      },
      {
        context: context([
          {
            kind: 'gateway',
            model: '~vendor/latest',
            servingPin: { model: 'vendor/old-target', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
          {
            kind: 'gateway',
            model: '~vendor/settled',
            servingPin: { model: 'vendor/cheap', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.pairs.every(pair => pair.serving)).toBe(true);
    expect(outcome.plan.maximumMicrodollars).toBe(0);
    // Only the stale pin is republished; the already-correct pin is neither moved nor churned.
    expect(outcome.plan.aliases).toEqual([{ model: '~vendor/latest', target: 'vendor/alpha' }]);
  });

  it('keeps a free pin move confirmable when an unrelated ready sibling is withdrawn', async () => {
    const { db, sqlite } = openPaidDatabase();
    // Two aliases resolve to ready targets; only `~vendor/latest` still pins a stale one.
    const insertProfile = sqlite.prepare(
      `INSERT INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at)
      VALUES ('efficient', ?, ?, ?, 3, 'ready', 'run-ready',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
    );
    insertProfile.run('vendor/alpha', 'high', ENGINE);
    insertProfile.run('vendor/cheap', '', ENGINE);
    const twoAliasCatalog = {
      data: [
        ...CATALOG.data,
        { id: '~vendor/settled', alias_target: 'vendor/cheap', pricing: null },
      ],
    };
    const quoted = await buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: (async () =>
          new Response(JSON.stringify(twoAliasCatalog), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
      },
      {
        context: context([
          {
            kind: 'gateway',
            model: '~vendor/latest',
            servingPin: { model: 'vendor/old-target', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
          {
            kind: 'gateway',
            model: '~vendor/settled',
            servingPin: { model: 'vendor/cheap', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(quoted.status).toBe('ready');
    if (quoted.status !== 'ready') return;
    expect(quoted.plan.aliases).toEqual([{ model: '~vendor/latest', target: 'vendor/alpha' }]);
    expect(await readServingPairsStillReady(db, quoted.plan)).toBe(true);

    // The sibling pair this plan does not publish loses its ready row before the click. The
    // free move still depends only on its own target, so it stays confirmable; requiring the
    // whole plan would refuse it and turn the withdrawn sibling into a paid re-estimate.
    sqlite.prepare("DELETE FROM benchmark_profiles WHERE model = 'vendor/cheap'").run();
    expect(await readServingPairsStillReady(db, quoted.plan)).toBe(true);

    // The published target itself losing readiness is still a refusal.
    sqlite.prepare("DELETE FROM benchmark_profiles WHERE model = 'vendor/alpha'").run();
    expect(await readServingPairsStillReady(db, quoted.plan)).toBe(false);
  });

  it('accepts a pin target ready at one effort variant while another is requeued', async () => {
    const { db, sqlite } = openPaidDatabase();
    // A real two-variant model: the alias resolves to both pairs, so the gate reads both rows.
    const duoCatalog = {
      data: [
        ...CATALOG.data,
        {
          id: 'vendor/duo',
          pricing: { prompt: 1e-6, completion: 2e-6 },
          opencode: {
            variants: {
              high: { reasoning: { effort: 'high' } },
              low: { reasoning: { effort: 'low' } },
            },
          },
        },
        { id: '~vendor/duo-latest', alias_target: 'vendor/duo', pricing: null },
      ],
    };
    const insertProfile = sqlite.prepare(
      `INSERT INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at)
      VALUES ('efficient', 'vendor/duo', ?, ?, 3, ?, ?, '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z')`
    );
    insertProfile.run('high', ENGINE, 'ready', 'run-high');
    insertProfile.run('low', ENGINE, 'ready', 'run-low');
    const quoted = await buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: (async () =>
          new Response(JSON.stringify(duoCatalog), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
      },
      {
        context: context([
          {
            kind: 'gateway',
            model: '~vendor/duo-latest',
            servingPin: { model: 'vendor/old-target', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(quoted.status).toBe('ready');
    if (quoted.status !== 'ready') return;
    expect(quoted.plan.pairs.map(pair => pair.variant).sort()).toEqual(['high', 'low']);
    expect(quoted.plan.pairs.every(pair => pair.serving)).toBe(true);
    expect(quoted.plan.aliases).toEqual([{ model: '~vendor/duo-latest', target: 'vendor/duo' }]);
    expect(await readServingPairsStillReady(db, quoted.plan)).toBe(true);
    // The low variant is requeued before the click: no run is finishing it, but the ready high
    // row still pins the alias, which is exactly what the settlement callback would write.
    // Requiring every variant would refuse a pin that would have succeeded.
    sqlite
      .prepare(
        "UPDATE benchmark_profiles SET status = 'pending', run_id = NULL WHERE variant = 'low'"
      )
      .run();
    expect(await readServingPairsStillReady(db, quoted.plan)).toBe(true);
    // Take away the only ready row: the requeued variant cannot pin the alias on its own.
    sqlite
      .prepare("DELETE FROM benchmark_profiles WHERE model = 'vendor/duo' AND variant = 'high'")
      .run();
    expect(await readServingPairsStillReady(db, quoted.plan)).toBe(false);
  });

  it('quotes nothing when the saved pin already names the alias current target', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([
          {
            kind: 'gateway',
            model: '~vendor/latest',
            servingPin: { model: 'vendor/alpha', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome).toEqual({ status: 'empty' });
  });

  it('quotes nothing for a fully ready alias pool that saved no pin', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: '~vendor/latest' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome).toEqual({ status: 'empty' });
  });

  it('quotes nothing for a fully ready concrete entry that carries a saved pin', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([
          {
            kind: 'gateway',
            model: 'vendor/alpha',
            servingPin: { model: 'vendor/cheap', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    // Only a resolved `~` alias can move a pin; a concrete entry serves what it names.
    expect(outcome).toEqual({ status: 'empty' });
  });

  it('quotes nothing for a pin move on a measuredAs entry', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([
          {
            kind: 'gateway',
            model: '~vendor/latest',
            measuredAs: 'vendor/alpha',
            servingPin: { model: 'vendor/old-target', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome).toEqual({ status: 'empty' });
  });

  it('resolves an alias to its concrete target and records both', async () => {
    const outcome = await plan({ entries: [{ kind: 'gateway', model: '~vendor/latest' }] });
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.pairs.map(pair => [pair.model, pair.variant])).toEqual([
      ['vendor/alpha', 'high'],
    ]);
    expect(outcome.plan.aliases).toEqual([{ model: '~vendor/latest', target: 'vendor/alpha' }]);
  });

  it('is empty for a pool with no gateway entry the worker may measure', async () => {
    const outcome = await plan({
      entries: [
        {
          kind: 'client',
          provider: 'ollama',
          model: 'qwen3:32b',
          variants: [],
          capabilities: {
            contextLength: 32_000,
            inputModalities: ['text'],
            toolCall: true,
            reasoning: false,
          },
          pricing: null,
        },
      ],
    });
    expect(outcome).toEqual({ status: 'empty' });
  });

  it('blocks a pair the catalog cannot benchmark', async () => {
    const outcome = await plan({ entries: [{ kind: 'gateway', model: 'missing/model' }] });
    expect(outcome.status).toBe('blocked');
  });
});

describe('platform ownership', () => {
  it('quotes a platform-requested pair as Kilo-covered before any case run exists', async () => {
    const { db, sqlite } = openPaidDatabase();
    // The platform subscription admitted this pair; its own run has not materialized a case.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, requested_at,
            updated_at, platform_requested, user_requested)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'pending',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, 0)`
      )
      .run(ENGINE);
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    // Kilo pays: nothing is charged to the user and no price is needed.
    expect(outcome.plan.counts).toEqual({ reused: 0, covered: 9, shared: 0, exclusive: 0 });
    expect(outcome.plan.estimateMicrodollars).toBe(0);
    expect(outcome.plan.maximumMicrodollars).toBe(0);
  });

  it('does not treat another engine or repetition count as platform-owned', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, requested_at,
            updated_at, platform_requested, user_requested)
        VALUES ('efficient', 'vendor/alpha', 'high', 'engine-other', 3, 'pending',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, 0)`
      )
      .run();
    const outcome = await buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl: fetchCatalog() },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.counts.exclusive).toBe(9);
    expect(outcome.plan.maximumMicrodollars).toBeGreaterThan(0);
  });
});

describe('D1 batching and parallel reads', () => {
  const PRICED_MODELS = [
    'vendor/a',
    'vendor/b',
    'vendor/c',
    'vendor/one',
    'vendor/three',
    'vendor/two',
    'vendor/serving',
  ];
  const PRICED_CATALOG = {
    data: PRICED_MODELS.map(id => ({
      id,
      pricing: { prompt: 1e-6, completion: 2e-6 },
    })),
  };
  function insertProfile(
    sqlite: DatabaseSync,
    input: {
      model: string;
      status: string;
      runId?: string | null;
      failureReason?: string | null;
      platformRequested?: number;
    }
  ): void {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, failure_reason,
            requested_at, updated_at, platform_requested, user_requested)
          VALUES ('efficient', ?, '', ?, 3, ?, ?, ?, '2026-01-01T00:00:00.000Z',
            '2026-01-01T00:00:00.000Z', ?, 1)`
      )
      .run(
        input.model,
        ENGINE,
        input.status,
        input.runId ?? null,
        input.failureReason ?? null,
        input.platformRequested ?? 0
      );
  }

  it('batches platform ownership for non-ready pairs and reads pair evidence in one wave', async () => {
    const { sqlite } = openPaidDatabase();
    insertProfile(sqlite, { model: 'vendor/serving', status: 'ready', runId: 'run-ready' });
    insertProfile(sqlite, { model: 'vendor/two', status: 'pending', platformRequested: 1 });
    const { db, queries, maxInFlight } = instrumentedPlanDb(sqlite);
    const outcome = await buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: fetchCatalogData(PRICED_CATALOG),
      },
      {
        context: context([
          { kind: 'gateway', model: 'vendor/serving' },
          { kind: 'gateway', model: 'vendor/one' },
          { kind: 'gateway', model: 'vendor/two' },
          { kind: 'gateway', model: 'vendor/three' },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.counts).toEqual({ reused: 9, covered: 9, shared: 0, exclusive: 18 });

    // One batched platform-ownership query for the three unready pairs, never one per pair and
    // never including the pair that already serves.
    const platformQueries = queries.filter(query => /platform_requested = 1/i.test(query.sql));
    expect(platformQueries).toHaveLength(1);
    expect(platformQueries[0]?.params).toHaveLength(4);
    expect(JSON.stringify(platformQueries[0]?.params)).not.toContain('vendor/serving');

    // The three unready pairs' evidence reads start together with the ownership read:
    // 1 platform query + 3 batched evidence readers = 4 in one bounded wave.
    expect(maxInFlight()).toBeGreaterThanOrEqual(4);
    // Ready read + terminal read + platform read + three batched evidence reads.
    expect(queries).toHaveLength(6);
    expect(queries.every(query => query.params.length <= 100)).toBe(true);
    const evidenceQueries = queries.filter(query => /FROM wanted\b/i.test(query.sql));
    expect(evidenceQueries).toHaveLength(3);
    expect(evidenceQueries.every(query => query.params.length <= 5)).toBe(true);
    expect(evidenceQueries.every(query => /json_each\(\?\)/i.test(query.sql))).toBe(true);
  });

  it('keeps quote evidence reads O(1) and isolates batched pairs and variants', async () => {
    const catalog = {
      data: [
        ...PRICED_CATALOG.data,
        {
          id: 'vendor/duo',
          pricing: { prompt: 1e-6, completion: 2e-6 },
          opencode: {
            variants: {
              high: { reasoning: { effort: 'high' } },
              low: { reasoning: { effort: 'low' } },
            },
          },
        },
      ],
    };
    const cases = CASES;

    const single = openPaidDatabase();
    const singleRun = instrumentedPlanDb(single.sqlite);
    const singleOutcome = await buildPaidBenchmarkPlan(
      {
        db: singleRun.db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: fetchCatalogData(catalog),
      },
      {
        context: context([{ kind: 'gateway', model: 'vendor/a' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases,
      }
    );
    expect(singleOutcome.status).toBe('ready');
    expect(singleRun.queries).toHaveLength(6);

    const { sqlite } = openPaidDatabase();
    // Two stored draws for the high variant of vendor/duo at the same slot: only the newest
    // may win, and neither may leak to the low variant or another model.
    storeDraw(sqlite, {
      runId: 'run-duo-old',
      startedAt: '2026-01-01T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'high',
      caseId: 'case-a',
      rep: 1,
      costUsd: 0.05,
    });
    storeDraw(sqlite, {
      runId: 'run-duo-new',
      startedAt: '2026-01-02T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'high',
      caseId: 'case-a',
      rep: 1,
      costUsd: 0.02,
    });
    // A recoverable pending output for vendor/a only.
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, status, started_at, engine_identity, repetitions,
            measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
        VALUES ('run-pending', 'efficient', 'decider', 'completed',
          '2026-01-03T00:00:00.000Z', ?, 3, 3, 0.7, 1, 80)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs
          (run_id, model, variant, case_id, rep, payload, prompt_revision)
        VALUES ('run-pending', 'vendor/a', '', 'case-c', 2, ?, 3)`
      )
      .run(JSON.stringify({ result: { exitCode: 0, timedOut: false } }));
    // An open case run with two accepted/eligible payers for vendor/b, and one cancelled
    // sticky run for vendor/c that must not count as covered.
    const insertCaseRun = sqlite.prepare(
      `INSERT INTO benchmark_case_runs
        (engine_identity, model, variant, rep, case_id, status, platform_covered,
          result_usable, created_at, updated_at)
      VALUES (?, ?, '', ?, 'case-a', ?, ?, 0,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
    );
    insertCaseRun.run(ENGINE, 'vendor/b', 0, 'running', 0);
    insertCaseRun.run(ENGINE, 'vendor/c', 0, 'cancelled', 1);
    const insertPayer = sqlite.prepare(
      `INSERT INTO benchmark_case_payers
        (engine_identity, model, variant, rep, case_id, generation, owner_type, owner_id,
          request_id, status, created_at, updated_at)
      VALUES (?, 'vendor/b', '', 0, 'case-a', 1, ?, ?, ?, ?,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
    );
    insertPayer.run(ENGINE, 'user', 'user-2', 'request-2', 'eligible');
    insertPayer.run(ENGINE, 'org', 'org-3', 'request-3', 'accepted');
    insertPayer.run(ENGINE, 'user', 'user-4', 'request-4', 'cancelled');

    const { db, queries } = instrumentedPlanDb(sqlite);
    const outcome = await buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: fetchCatalogData(catalog),
      },
      {
        context: context([
          { kind: 'gateway', model: 'vendor/a' },
          { kind: 'gateway', model: 'vendor/b' },
          { kind: 'gateway', model: 'vendor/c' },
          { kind: 'gateway', model: 'vendor/duo' },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    // Five unready pairs (including two variants of vendor/duo) still cost exactly six
    // queries: two setup reads and one bounded wave of four set-based evidence reads.
    expect(queries).toHaveLength(6);
    expect(queries.every(query => query.params.length <= 100)).toBe(true);

    const pairIndex = (model: string, variant: string) => {
      const index = outcome.plan.pairs.findIndex(
        item => item.model === model && item.variant === variant
      );
      if (index < 0) throw new Error(`missing plan pair ${model}/${variant}`);
      return index;
    };
    const pair = (model: string, variant: string) => {
      const found = outcome.plan.pairs[pairIndex(model, variant)];
      if (!found) throw new Error(`missing plan pair ${model}/${variant}`);
      return found;
    };
    // vendor/duo high reuses only its newest draw at rep 1, never the low variant.
    expect(planSlotIsMissing(outcome.plan, pairIndex('vendor/duo', 'high'), 0, 1)).toBe(false);
    expect(pair('vendor/duo', 'high').cost[0]).toBe(20_000);
    expect(planSlotIsMissing(outcome.plan, pairIndex('vendor/duo', 'low'), 0, 1)).toBe(true);
    // vendor/a reuses its pending-output slot; the same slot stays missing on vendor/b.
    expect(planSlotIsMissing(outcome.plan, pairIndex('vendor/a', ''), 2, 2)).toBe(false);
    expect(planSlotIsMissing(outcome.plan, pairIndex('vendor/b', ''), 2, 2)).toBe(true);
    // vendor/b's running slot has two payer units (the cancelled payer does not count), so
    // it is shared; vendor/c's cancelled sticky run is not open and stays exclusive/missing.
    expect(planSlotIsCovered(outcome.plan, pairIndex('vendor/b', ''), 0, 0)).toBe(false);
    expect(planSlotIsMissing(outcome.plan, pairIndex('vendor/b', ''), 0, 0)).toBe(true);
    expect(outcome.plan.counts.shared).toBe(1);
    expect(planSlotIsCovered(outcome.plan, pairIndex('vendor/c', ''), 0, 0)).toBe(false);
    // Only the shared slot's share differs from its maximum: two live payer units, not three
    // (the cancelled payer must not dilute the estimate).
    const sharedUnit = pair('vendor/b', '').cost[0] ?? 0;
    expect(outcome.plan.maximumMicrodollars - outcome.plan.estimateMicrodollars).toBe(
      sharedUnit - Math.ceil(sharedUnit / 3)
    );
    // Each batched reader drives from the wanted list and seeks the slot index or PK.
    const evidence = queries.filter(query => /FROM wanted\b/i.test(query.sql));
    expect(evidence.every(query => query.params.length <= 5)).toBe(true);
    expect(evidence).toHaveLength(3);
    const explain = (query: (typeof evidence)[number]) =>
      (
        sqlite
          .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
          .all(...(query.params as (string | number | null)[])) as { detail: string }[]
      )
        .map(row => row.detail)
        .join('\n');
    const stored = explain(evidence.find(query => /case_results AS source/i.test(query.sql))!);
    expect(stored).toContain('SEARCH source USING INDEX IX_case_results_slot');
    expect(stored).toMatch(
      /SEARCH run USING (?:PRIMARY KEY|INDEX sqlite_autoindex_benchmark_runs_1)/
    );
    const pending = explain(
      evidence.find(query => /pending_decider_outputs AS source/i.test(query.sql))!
    );
    expect(pending).toContain('SEARCH source USING INDEX IX_pending_decider_outputs_slot');
    const runs = explain(evidence.find(query => /benchmark_case_runs AS run/i.test(query.sql))!);
    expect(runs).toMatch(
      /SEARCH run USING (?:PRIMARY KEY|INDEX sqlite_autoindex_benchmark_case_runs_1) \(engine_identity=\? AND model=\? AND variant=\?\)/
    );
    expect(runs).not.toMatch(/^SCAN run\b/m);

    // Pin both exclusions directly: the cancelled payer is not a payer unit, and the
    // cancelled sticky run is not returned as an open run at all.
    const openRuns = await readOpenCaseRunsForPairs(db, {
      engineIdentity: ENGINE,
      pairs: [
        { model: 'vendor/b', variant: null },
        { model: 'vendor/c', variant: null },
      ],
    });
    const vendorBRuns = openRuns.get(exactPairKey('vendor/b', null)) ?? [];
    expect(vendorBRuns).toHaveLength(1);
    expect(vendorBRuns[0]?.status).toBe('running');
    expect(vendorBRuns[0]?.payers).toBe(2);
    expect(openRuns.get(exactPairKey('vendor/c', null))).toEqual([]);
  });

  it('chunks evidence reads for wide unready pair sets and merges every batch', async () => {
    const { sqlite } = openPaidDatabase();
    const pairs = Array.from({ length: PAID_EVIDENCE_PAIRS_PER_QUERY * 2 + 1 }, (_, index) => ({
      model: `vendor/model-${index}`,
      variant: null,
    }));
    // Seed evidence in the final chunk so a missed batch would drop it.
    const lastPair = pairs[pairs.length - 1]!;
    storeDraw(sqlite, {
      runId: 'run-last',
      startedAt: '2026-01-01T00:00:00.000Z',
      model: lastPair.model,
      variant: '',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.03,
    });
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, status, started_at, engine_identity, repetitions,
            measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
        VALUES ('run-pending-last', 'efficient', 'decider', 'completed',
          '2026-01-01T00:00:00.000Z', ?, 3, 3, 0.7, 1, 80)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs
          (run_id, model, variant, case_id, rep, payload, prompt_revision)
        VALUES ('run-pending-last', ?, '', 'case-b', 0, ?, 3)`
      )
      .run(lastPair.model, JSON.stringify({ result: { exitCode: 0, timedOut: false } }));
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs
          (engine_identity, model, variant, rep, case_id, status, platform_covered,
            result_usable, created_at, updated_at)
        VALUES (?, ?, '', 0, 'case-a', 'running', 0, 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE, lastPair.model);
    const { db, queries } = instrumentedPlanDb(sqlite);
    const bindings = {
      router: 'efficient' as const,
      engineIdentity: ENGINE,
      repetitions: 3,
      pairs,
      minimumRevisions: {},
    };
    const draws = await readPairsStoredDraws(db, bindings);
    const pendings = await readPairsPendingOutputs(db, bindings);
    const openRuns = await readOpenCaseRunsForPairs(db, {
      engineIdentity: ENGINE,
      pairs,
    });
    expect(queries).toHaveLength(9);
    const batchSizes = queries.map(
      query => (JSON.parse(query.params[0] as string) as unknown[]).length
    );
    expect(batchSizes).toEqual([
      PAID_EVIDENCE_PAIRS_PER_QUERY,
      PAID_EVIDENCE_PAIRS_PER_QUERY,
      1,
      PAID_EVIDENCE_PAIRS_PER_QUERY,
      PAID_EVIDENCE_PAIRS_PER_QUERY,
      1,
      PAID_EVIDENCE_PAIRS_PER_QUERY,
      PAID_EVIDENCE_PAIRS_PER_QUERY,
      1,
    ]);
    expect(draws.size).toBe(pairs.length);
    expect(pendings.size).toBe(pairs.length);
    expect(openRuns.size).toBe(pairs.length);
    expect(draws.get(exactPairKey(lastPair.model, null))).toEqual([
      { case_id: 'case-a', rep: 0, cost_usd: 0.03 },
    ]);
    expect(pendings.get(exactPairKey(lastPair.model, null))).toEqual([
      { case_id: 'case-b', rep: 0 },
    ]);
    expect(openRuns.get(exactPairKey(lastPair.model, null))).toEqual([
      {
        case_id: 'case-a',
        rep: 0,
        status: 'running',
        platform_covered: 0,
        result_usable: 0,
        payers: 0,
      },
    ]);
  });

  it('skips platform-ownership and pair-evidence reads when every resolved pair already serves', async () => {
    const { sqlite } = openPaidDatabase();
    insertProfile(sqlite, { model: 'vendor/serving', status: 'ready', runId: 'run-ready' });
    const { db, queries } = instrumentedPlanDb(sqlite);
    const outcome = await buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: fetchCatalogData({
          data: [
            ...PRICED_CATALOG.data,
            { id: '~vendor/latest', alias_target: 'vendor/serving', pricing: null },
          ],
        }),
      },
      {
        context: context([
          {
            kind: 'gateway',
            model: '~vendor/latest',
            servingPin: { model: 'vendor/old-target', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    expect(outcome.plan.pairs.every(pair => pair.serving)).toBe(true);
    expect(queries.filter(query => /platform_requested = 1/i.test(query.sql))).toHaveLength(0);
    expect(
      queries.filter(query =>
        /case_results|benchmark_case_runs|pending_decider_outputs/i.test(query.sql)
      )
    ).toHaveLength(0);
    expect(queries).toHaveLength(2);
  });

  it('checks terminal unavailable status in one query and blocks with the first pair reason', async () => {
    const { sqlite } = openPaidDatabase();
    insertProfile(sqlite, {
      model: 'vendor/b',
      status: 'unavailable',
      failureReason: 'B_FAILED',
    });
    insertProfile(sqlite, { model: 'vendor/c', status: 'unavailable' });
    const { db, queries } = instrumentedPlanDb(sqlite);
    const outcome = await buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: fetchCatalogData(PRICED_CATALOG),
      },
      {
        context: context([
          { kind: 'gateway', model: 'vendor/a' },
          { kind: 'gateway', model: 'vendor/b' },
          { kind: 'gateway', model: 'vendor/c' },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome).toEqual({ status: 'blocked', reason: 'B_FAILED', retryable: false });
    expect(queries.filter(query => /status = 'unavailable'/i.test(query.sql))).toHaveLength(1);
    expect(queries.every(query => query.params.length <= 100)).toBe(true);

    // The single-pair helper keeps its exported behavior, including the default reason.
    expect(
      await terminalPairReason(db, {
        router: 'efficient',
        engineIdentity: ENGINE,
        pair: { model: 'vendor/c', variant: null },
      })
    ).toBe(
      'This model is permanently failed in the benchmark registry; an operator must re-admit it.'
    );
    // A caller passing the storage form of the default variant ('' instead of null) still
    // resolves the same terminal row.
    expect(
      await terminalPairReason(db, {
        router: 'efficient',
        engineIdentity: ENGINE,
        pair: { model: 'vendor/c', variant: '' },
      })
    ).toBe(
      'This model is permanently failed in the benchmark registry; an operator must re-admit it.'
    );
    expect(
      await terminalPairReason(db, {
        router: 'efficient',
        engineIdentity: ENGINE,
        pair: { model: 'vendor/a', variant: null },
      })
    ).toBeNull();
  });
});

describe('stableStringify', () => {
  it('ignores object key order but preserves array order', () => {
    expect(stableStringify({ b: 1, a: [1, 2] })).toBe(stableStringify({ a: [1, 2], b: 1 }));
    expect(stableStringify({ a: [1, 2] })).not.toBe(stableStringify({ a: [2, 1] }));
  });
});
