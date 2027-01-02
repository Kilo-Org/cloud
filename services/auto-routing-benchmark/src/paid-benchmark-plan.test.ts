import { describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  AutoRouterSchema,
  PaidBenchmarkQuoteCountsSchema,
  benchmarkProjectId,
  type BenchmarkConfig,
  type CustomRouterBenchmarkContext,
} from '@kilocode/auto-routing-contracts';
import { openPaidDatabase, seedBenchmarkConfig } from '../test/paid-benchmark-d1';
import { sqliteD1 } from '../test/sqlite-d1';
import { exactPairKey } from './db';
import { minimumPromptRevisionsCteSql } from './case-reuse-predicates';
import { PARKED_REQUESTED_AT, type PaidCaseRunRowStatus } from './db-schema';
import type { MeasuredCase } from './measurement-revision';
import {
  PaidBenchmarkPlanSchema,
  buildPaidBenchmarkPlan,
  createTranscriptLengthMemo,
  fallbackCaseCostMicrodollars,
  paidPendingOutputsSql,
  paidReuseDrawsSql,
  paidSlotEligibilitySql,
  planSlotAt,
  planSlotCount,
  planSlotIsCovered,
  planSlotIsMissing,
  type OpenCaseRun,
  readOpenCaseRuns,
  readPlatformRequestedPairs,
  readPairsOpenCaseRuns,
  readPairsPendingOutputs,
  readPairsStoredDraws,
  readServingPairsStillReady,
  sharedShareMicrodollars,
  stableStringify,
  summariseCostHistory,
  terminalPairReason,
  usdToMicrodollars,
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

const CONFIG: BenchmarkConfig = {
  router: 'efficient',
  classifierModels: ['typesafe/jev-1.13'],
  deciderModels: [{ id: 'vendor/platform' }],
  minAccuracy: 0.7,
  accuracyNoiseBand: 0.05,
  switchHorizonTurns: 3,
  benchmarkUserId: 'bench-user',
  benchmarkOrgId: 'bench-org',
  updatedAt: '2026-01-01T00:00:00.000Z',
  updatedBy: null,
  productionTokenProfile: null,
};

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

function probeCase(id: string, transcript: object): MeasuredCase {
  return {
    id,
    taskType: 'implementation',
    subtaskType: 'feature_development',
    check: { kind: 'exact', value: '1' },
    probe: { transcriptId: 'synthetic', cutAfterStep: 1, transcript },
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
    timedOut?: number;
    exitCode?: number;
    error?: string | null;
    router?: string;
    kind?: string;
    status?: string;
    engineIdentity?: string;
    repetitions?: number;
  }
): void {
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO benchmark_runs
        (id, router, kind, status, started_at, engine_identity, repetitions,
          measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
      VALUES (?, ?, ?, ?, ?, ?, ?, 3, 0.7, 1, 80)`
    )
    .run(
      input.runId,
      input.router ?? 'efficient',
      input.kind ?? 'decider',
      input.status ?? 'completed',
      input.startedAt,
      input.engineIdentity ?? ENGINE,
      input.repetitions ?? 3
    );
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO case_results
        (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
          exit_code, prompt_revision, error)
      VALUES (?, ?, ?, ?, 1, 10, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.runId,
      input.model,
      input.variant,
      input.caseId,
      input.costUsd,
      input.rep,
      input.timedOut ?? 0,
      input.exitCode ?? 0,
      input.promptRevision ?? 3,
      input.error ?? null
    );
}

function storePending(
  sqlite: DatabaseSync,
  input: {
    runId: string;
    startedAt: string;
    model: string;
    variant: string;
    caseId: string;
    rep: number;
    payload: string;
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
      `INSERT OR REPLACE INTO pending_decider_outputs
        (run_id, model, variant, case_id, rep, payload, prompt_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.runId,
      input.model,
      input.variant,
      input.caseId,
      input.rep,
      input.payload,
      input.promptRevision ?? 3
    );
}

describe('measured costs', () => {
  it('refuses an impossible cost instead of pricing it at zero', () => {
    expect(usdToMicrodollars(0.0000001)).toBe(1);
    for (const cost of [-0.01, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => usdToMicrodollars(cost)).toThrow(RangeError);
  });

  it('leaves impossible stored costs out of the history', () => {
    const history = summariseCostHistory([
      { case_id: 'case-a', cost_usd: 0.01 },
      { case_id: 'case-a', cost_usd: -5 },
      { case_id: 'case-b', cost_usd: Number.POSITIVE_INFINITY },
    ]);
    expect(history.byCase).toEqual(new Map([['case-a', 10_000]]));
    expect(history.mean).toBe(10_000);
  });

  it('bounds and expires the transcript length memo and clears it explicitly', () => {
    let now = 0;
    const memo = createTranscriptLengthMemo(() => now);
    const first = { id: 'first' };
    memo.set(first, 12);
    expect(memo.get(first)).toBe(12);
    now = 59_999;
    expect(memo.get(first)).toBe(12);
    now = 60_000;
    expect(memo.get(first)).toBeUndefined();
    memo.set(first, 12);
    for (let index = 0; index < 1024; index += 1) memo.set({ id: `entry-${index}` }, index);
    expect(memo.get(first)).toBeUndefined();
    memo.set(first, 7);
    memo.clear();
    expect(memo.get(first)).toBeUndefined();
  });

  it('does not reuse serialized transcript lengths across direct mutable calls', () => {
    const transcript = { id: 'mutable', session: { message: 'short', files: {}, steps: [] } };
    const benchCase = probeCase('probe-mutable', transcript);
    const pricing = {
      promptUsdPerToken: 1e-6,
      completionUsdPerToken: 2e-6,
      cacheReadUsdPerToken: null,
    };
    const before = fallbackCaseCostMicrodollars(benchCase, pricing);
    transcript.session.message = 'x'.repeat(100_000);
    const after = fallbackCaseCostMicrodollars(benchCase, pricing);
    expect(after).toBeGreaterThan(before);
  });

  it('reuses serialized probe transcript lengths across pairs within one pricing pass', async () => {
    const { db } = openPaidDatabase();
    const sharedTranscript = { id: 'shared', text: 'shared-probe-transcript '.repeat(800) };
    const otherTranscript = { id: 'other', text: 'other-probe-transcript '.repeat(800) };
    const cases = [
      probeCase('probe-shared-a', sharedTranscript),
      probeCase('probe-shared-b', sharedTranscript),
      probeCase('probe-other', otherTranscript),
    ];
    const originalStringify = JSON.stringify;
    let sharedSerializations = 0;
    let otherSerializations = 0;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((...args: unknown[]) => {
      if (args[0] === sharedTranscript) sharedSerializations += 1;
      if (args[0] === otherTranscript) otherSerializations += 1;
      return (originalStringify as (...values: unknown[]) => string)(...args);
    }) as typeof JSON.stringify);
    try {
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
          cases,
        }
      );
      expect(outcome.status).toBe('ready');
    } finally {
      spy.mockRestore();
    }
    expect(sharedSerializations).toBe(1);
    expect(otherSerializations).toBe(1);
  });
});

describe('paid benchmark plan', () => {
  it('accepts every canonical auto router in a stored plan schema', () => {
    for (const router of AutoRouterSchema.options) {
      const plan = {
        version: 1,
        router,
        engineIdentity: 'engine',
        revision: 1,
        repetitions: 1,
        caseIds: ['case-a'],
        pairs: [],
        counts: { reused: 0, covered: 0, shared: 0, exclusive: 0 },
        estimateMicrodollars: 0,
        maximumMicrodollars: 0,
        aliases: [],
        projectId: 'project',
      };
      expect(PaidBenchmarkPlanSchema.parse(plan)).toEqual(plan);
    }
    expect(
      PaidBenchmarkPlanSchema.safeParse({
        version: 1,
        router: 'unknown',
        engineIdentity: 'engine',
        revision: 1,
        repetitions: 1,
        caseIds: ['case-a'],
        pairs: [],
        counts: { reused: 0, covered: 0, shared: 0, exclusive: 0 },
        estimateMicrodollars: 0,
        maximumMicrodollars: 0,
        aliases: [],
        projectId: 'project',
      }).success
    ).toBe(false);
  });

  it('keeps plan counts and strict aliases aligned with the quote contract', () => {
    const plan = {
      version: 1,
      router: 'efficient',
      engineIdentity: 'engine',
      revision: 1,
      repetitions: 1,
      caseIds: ['case-a'],
      pairs: [],
      counts: Object.fromEntries(
        Object.keys(PaidBenchmarkQuoteCountsSchema.shape).map(key => [key, 0])
      ),
      estimateMicrodollars: 0,
      maximumMicrodollars: 0,
      aliases: [{ model: 'vendor/alpha', target: 'vendor/beta' }],
      projectId: 'project',
    };
    expect(PaidBenchmarkPlanSchema.safeParse(plan).success).toBe(true);
    expect(
      PaidBenchmarkPlanSchema.safeParse({
        ...plan,
        aliases: [{ model: '', target: 'vendor/beta' }],
      }).success
    ).toBe(false);
    expect(
      PaidBenchmarkPlanSchema.safeParse({
        ...plan,
        aliases: [{ model: 'vendor/alpha', target: '' }],
      }).success
    ).toBe(false);
  });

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
    // A failed run still carries eligible decider evidence.
    storeDraw(sqlite, {
      runId: 'run-failed-eligible',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-b',
      rep: 1,
      costUsd: 0.02,
      status: 'failed',
    });
    // Run identity guards: only completed/failed decider runs of the requested router and
    // engine identity are eligible evidence.
    storeDraw(sqlite, {
      runId: 'run-wrong-kind',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.03,
      kind: 'classifier',
    });
    storeDraw(sqlite, {
      runId: 'run-wrong-status',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-b',
      rep: 0,
      costUsd: 0.03,
      status: 'running',
    });
    storeDraw(sqlite, {
      runId: 'run-wrong-router',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.03,
      router: 'frontier',
    });
    storeDraw(sqlite, {
      runId: 'run-wrong-engine',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.03,
      engineIdentity: 'engine-other',
    });
    // A low-revision run still counts when its case has no minimum-revision entry: the
    // revision filter applies only to keys bound in the minimum-revision map.
    storeDraw(sqlite, {
      runId: 'run-unmapped-low-revision',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'unmapped-low-revision',
      rep: 0,
      costUsd: 0.02,
      promptRevision: 2,
    });
    // Repetition bounds: rep === repetitions is not part of the measured slice while rep - 1
    // still is, so the eligibility predicate must compare strictly.
    storeDraw(sqlite, {
      runId: 'run-boundary-rep',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'boundary-case',
      rep: 3,
      costUsd: 0.03,
    });
    storeDraw(sqlite, {
      runId: 'run-within-rep',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/alpha',
      variant: 'high',
      caseId: 'boundary-case',
      rep: 2,
      costUsd: 0.03,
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
    expect(predicate.match(/\?/g) ?? []).toHaveLength(7);
    const rows = sqlite
      .prepare(
        `WITH ${minimumPromptRevisionsCteSql()}
        SELECT source.case_id, source.rep
        FROM case_results AS source
        CROSS JOIN benchmark_runs AS run
        WHERE run.id = source.run_id${predicate}
        ORDER BY source.run_id`
      )
      .all(
        JSON.stringify({ 'supp-agent-term-pwd-base': 3 }),
        'efficient',
        ENGINE,
        3,
        'vendor/alpha',
        'high',
        JSON.stringify(['supp-agent-term-pwd-base', 'case-b', 'case-a', 'unmapped-low-revision']),
        JSON.stringify([0, 1])
      );
    expect(rows).toEqual([
      { case_id: 'case-a', rep: 1 },
      { case_id: 'case-b', rep: 1 },
      { case_id: 'unmapped-low-revision', rep: 0 },
    ]);
    const repBoundaryPredicate = paidSlotEligibilitySql({ caseIds: true });
    expect(repBoundaryPredicate.match(/\?/g) ?? []).toHaveLength(6);
    const boundaryRows = sqlite
      .prepare(
        `WITH ${minimumPromptRevisionsCteSql()}
        SELECT source.case_id, source.rep
        FROM case_results AS source
        CROSS JOIN benchmark_runs AS run
        WHERE run.id = source.run_id${repBoundaryPredicate}
        ORDER BY source.case_id, source.rep`
      )
      .all(
        JSON.stringify({}),
        'efficient',
        ENGINE,
        3,
        'vendor/alpha',
        'high',
        JSON.stringify(['boundary-case'])
      );
    expect(boundaryRows).toEqual([{ case_id: 'boundary-case', rep: 2 }]);
    const reuseSql = paidReuseDrawsSql({ caseIds: true, reps: true });
    const pendingSql = paidPendingOutputsSql({ caseIds: true, reps: true });
    expect(reuseSql).toContain(predicate);
    expect(pendingSql).toContain(predicate);
    for (const sql of [reuseSql, pendingSql]) {
      expect(sql.match(/minimum_prompt_revisions AS MATERIALIZED/g)).toHaveLength(1);
    }
  });

  it('invalidates evidence only when an invalidated profile matches every run scope key', () => {
    const scope = {
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 3,
      model: 'vendor/alpha',
      variant: 'high',
    };
    const fixtures = [
      {
        name: 'exact match',
        profile: scope,
        invalidatedAt: '2026-01-02T00:00:00.000Z',
        expected: [],
      },
      {
        name: 'equal cutoff stays eligible',
        profile: scope,
        invalidatedAt: '2026-01-01T00:00:00.000Z',
        expected: [{ case_id: 'case-a', rep: 0 }],
      },
      {
        name: 'router mismatch',
        profile: { ...scope, router: 'frontier' },
        invalidatedAt: '2026-01-02T00:00:00.000Z',
        expected: [{ case_id: 'case-a', rep: 0 }],
      },
      {
        name: 'engine mismatch',
        profile: { ...scope, engineIdentity: 'engine-other' },
        invalidatedAt: '2026-01-02T00:00:00.000Z',
        expected: [{ case_id: 'case-a', rep: 0 }],
      },
      {
        name: 'repetitions mismatch',
        profile: { ...scope, repetitions: 4 },
        invalidatedAt: '2026-01-02T00:00:00.000Z',
        expected: [{ case_id: 'case-a', rep: 0 }],
      },
      {
        name: 'model mismatch',
        profile: { ...scope, model: 'vendor/other' },
        invalidatedAt: '2026-01-02T00:00:00.000Z',
        expected: [{ case_id: 'case-a', rep: 0 }],
      },
      {
        name: 'variant mismatch',
        profile: { ...scope, variant: 'low' },
        invalidatedAt: '2026-01-02T00:00:00.000Z',
        expected: [{ case_id: 'case-a', rep: 0 }],
      },
    ];
    const predicate = paidSlotEligibilitySql();
    for (const fixture of fixtures) {
      const { sqlite } = openPaidDatabase();
      storeDraw(sqlite, {
        runId: 'run-scope',
        startedAt: '2026-01-01T00:00:00.000Z',
        model: scope.model,
        variant: scope.variant,
        caseId: 'case-a',
        rep: 0,
        costUsd: 0.01,
        router: scope.router,
        engineIdentity: scope.engineIdentity,
        repetitions: scope.repetitions,
      });
      sqlite
        .prepare(
          `INSERT INTO benchmark_profiles
            (router, model, variant, engine_identity, repetitions, status, invalidated_at,
              requested_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'running', ?, '2026-01-01T00:00:00.000Z',
            '2026-01-01T00:00:00.000Z')`
        )
        .run(
          fixture.profile.router,
          fixture.profile.model,
          fixture.profile.variant,
          fixture.profile.engineIdentity,
          fixture.profile.repetitions,
          fixture.invalidatedAt
        );
      const rows = sqlite
        .prepare(
          `WITH ${minimumPromptRevisionsCteSql()}
          SELECT source.case_id, source.rep
          FROM case_results AS source
          CROSS JOIN benchmark_runs AS run
          WHERE run.id = source.run_id${predicate}`
        )
        .all(JSON.stringify({}), scope.router, ENGINE, 3, 'vendor/alpha', 'high');
      expect(rows, fixture.name).toEqual(fixture.expected);
    }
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

  it('excludes parked and pre-cutover non-ready platform rows from platform ownership reads', async () => {
    const { db, sqlite } = openPaidDatabase();
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-02-01T00:00:00.000Z')"
      )
      .run();
    const insert = sqlite.prepare(
      `INSERT INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at, platform_requested, user_requested)
      VALUES ('efficient', ?, 'high', ?, 3, ?, ?, ?, ?, 1, 0)`
    );
    const profiles = [
      ['parked', 'pending', null, PARKED_REQUESTED_AT],
      ['parked-ready', 'ready', 'run-parked', PARKED_REQUESTED_AT],
      ['pre-cutover', 'pending', null, '2026-01-15T00:00:00.000Z'],
      ['ready-pre-cutover', 'ready', null, '2026-01-15T00:00:00.000Z'],
      ['ready-pre-cutover-ranked', 'ready', 'run-ranked', '2026-01-15T00:00:00.000Z'],
      ['live', 'pending', null, '2026-02-15T00:00:00.000Z'],
    ] as const;
    for (const [model, status, runId, requestedAt] of profiles)
      insert.run(model, ENGINE, status, runId, requestedAt, requestedAt);
    const platform = await readPlatformRequestedPairs(db, {
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 3,
      pairs: profiles.map(([model]) => ({ model, variant: 'high' as const })),
    });
    expect([...platform].toSorted()).toEqual(
      [exactPairKey('ready-pre-cutover-ranked', 'high'), exactPairKey('live', 'high')].toSorted()
    );
  });

  it('quotes parked and pre-cutover platform rows at user cost, not Kilo-covered', async () => {
    const quote = async (input: { status: string; requestedAt: string; cutoverAt?: string }) => {
      const { db, sqlite } = openPaidDatabase();
      if (input.cutoverAt)
        sqlite
          .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
          .run(input.cutoverAt);
      sqlite
        .prepare(
          `INSERT INTO benchmark_profiles
            (router, model, variant, engine_identity, repetitions, status, requested_at,
              updated_at, platform_requested, user_requested)
          VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, ?, ?, ?, 1, 0)`
        )
        .run(ENGINE, input.status, input.requestedAt, input.requestedAt);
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
      if (outcome.status !== 'ready') throw new Error('expected a ready quote');
      return outcome.plan;
    };

    for (const input of [
      { status: 'pending', requestedAt: PARKED_REQUESTED_AT },
      {
        status: 'pending',
        requestedAt: '2026-01-15T00:00:00.000Z',
        cutoverAt: '2026-02-01T00:00:00.000Z',
      },
      {
        status: 'ready',
        requestedAt: '2026-01-15T00:00:00.000Z',
        cutoverAt: '2026-02-01T00:00:00.000Z',
      },
    ]) {
      const plan = await quote(input);
      expect(plan.counts).toEqual({ reused: 0, covered: 0, shared: 0, exclusive: 9 });
      expect(plan.maximumMicrodollars).toBeGreaterThan(0);
    }

    const live = await quote({
      status: 'pending',
      requestedAt: '2026-02-15T00:00:00.000Z',
      cutoverAt: '2026-02-01T00:00:00.000Z',
    });
    expect(live.counts).toEqual({ reused: 0, covered: 9, shared: 0, exclusive: 0 });
    expect(live.maximumMicrodollars).toBe(0);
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
  const DUO_CATALOG = {
    data: [
      ...PRICED_CATALOG.data.filter(entry => entry.id === 'vendor/a' || entry.id === 'vendor/b'),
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

    // The three unready pairs' evidence reads run as one set-based query each, all in the
    // same wave as the batched ownership read (ready + terminal wave, then four together).
    expect(maxInFlight()).toBeGreaterThanOrEqual(4);
    // Ready read + terminal read + platform read + three batched evidence reads.
    expect(queries).toHaveLength(6);
    expect(queries.every(query => query.params.length <= 100)).toBe(true);

    const evidenceQueries = {
      draws: queries.find(query => /case_results AS source/i.test(query.sql)),
      runs: queries.find(query => /benchmark_case_runs AS run/i.test(query.sql)),
      pendings: queries.find(query => /pending_decider_outputs AS source/i.test(query.sql)),
    };
    expect(evidenceQueries.draws).toBeDefined();
    expect(evidenceQueries.runs).toBeDefined();
    expect(evidenceQueries.pendings).toBeDefined();
    for (const query of Object.values(evidenceQueries)) {
      expect(query?.params.length ?? Infinity).toBeLessThanOrEqual(5);
      // Every evidence query targets only the unready pairs, never the already-serving pair.
      expect(JSON.stringify(query?.params)).not.toContain('vendor/serving');
    }

    const explain = (query: { sql: string; params: unknown[] }) =>
      sqlite
        .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .all(...(query.params as never[]))
        .map(row => String(row.detail))
        .join('\n');
    const drawsPlan = explain(evidenceQueries.draws!);
    expect(drawsPlan).toMatch(
      /^SEARCH run USING (?:COVERING )?INDEX IX_benchmark_runs_decider_settled_engine_started \(router=\? AND engine_identity=\?\)$/m
    );
    expect(drawsPlan).toMatch(
      /^SEARCH source USING (?:COVERING )?INDEX sqlite_autoindex_case_results_1 \(run_id=\? AND model=\? AND variant=\?\)$/m
    );
    expect(drawsPlan).not.toMatch(/^SCAN (?:source|run)\b/m);
    expect(drawsPlan).not.toContain('IX_case_results_slot');
    const pendingsPlan = explain(evidenceQueries.pendings!);
    expect(pendingsPlan).toMatch(
      /^SEARCH run USING (?:COVERING )?INDEX IX_benchmark_runs_decider_settled_engine_started \(router=\? AND engine_identity=\?\)$/m
    );
    expect(pendingsPlan).toMatch(
      /^SEARCH source USING (?:COVERING )?INDEX sqlite_autoindex_pending_decider_outputs_1 \(run_id=\? AND model=\? AND variant=\?\)$/m
    );
    expect(pendingsPlan).not.toMatch(/^SCAN (?:source|run)\b/m);
    expect(pendingsPlan).not.toContain('IX_pending_decider_outputs_slot');
    const runsPlan = explain(evidenceQueries.runs!);
    expect(runsPlan).toMatch(
      /^SEARCH run USING (?:PRIMARY KEY|INDEX sqlite_autoindex_benchmark_case_runs_1) \(engine_identity=\? AND model=\? AND variant=\? AND rep<\?\)$/m
    );
    expect(runsPlan).toMatch(
      /^SEARCH payer USING (?:PRIMARY KEY|(?:COVERING )?INDEX sqlite_autoindex_benchmark_case_payers_1) \(engine_identity=\? AND model=\? AND variant=\? AND rep=\? AND case_id=\? AND generation=\?\)$/m
    );
    expect(runsPlan).not.toMatch(/^SCAN run\b/m);
    expect(runsPlan).not.toMatch(/^SCAN payer\b/m);
  });

  it('issues a constant number of D1 queries regardless of the unready pair count', async () => {
    const run = async (models: string[]) => {
      const { sqlite } = openPaidDatabase();
      for (const model of models) insertProfile(sqlite, { model, status: 'pending' });
      const { db, queries } = instrumentedPlanDb(sqlite);
      const outcome = await buildPaidBenchmarkPlan(
        {
          db,
          env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
          fetchImpl: fetchCatalogData(PRICED_CATALOG),
        },
        {
          context: context(models.map(model => ({ kind: 'gateway', model }))),
          engineIdentity: ENGINE,
          projectId: PROJECT_ID,
          config: CONFIG,
          cases: CASES,
        }
      );
      expect(outcome.status).toBe('ready');
      return queries;
    };
    const twoPairs = await run(['vendor/a', 'vendor/b']);
    const fivePairs = await run(['vendor/a', 'vendor/b', 'vendor/c', 'vendor/one', 'vendor/two']);
    expect(twoPairs).toHaveLength(6);
    expect(fivePairs).toHaveLength(6);
    expect(
      fivePairs.filter(query =>
        /case_results AS source|benchmark_case_runs AS run|pending_decider_outputs AS source/i.test(
          query.sql
        )
      )
    ).toHaveLength(3);
  });

  it('skips evidence queries for an empty pair list', async () => {
    const { sqlite } = openPaidDatabase();
    const { db, queries } = instrumentedPlanDb(sqlite);
    const slotInput = {
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 3,
      pairs: [],
      minimumRevisions: {},
    } as const;
    expect((await readPairsStoredDraws(db, slotInput)).size).toBe(0);
    expect((await readPairsPendingOutputs(db, slotInput)).size).toBe(0);
    expect((await readPairsOpenCaseRuns(db, { engineIdentity: ENGINE, pairs: [] })).size).toBe(0);
    expect(queries).toHaveLength(0);
  });

  it('isolates stored draws across pairs and variants when ranking batched evidence', async () => {
    const { sqlite } = openPaidDatabase();
    const targetPairs = [
      { model: 'vendor/a', variant: null },
      { model: 'vendor/b', variant: null },
      { model: 'vendor/duo', variant: 'high' },
      { model: 'vendor/duo', variant: 'low' },
    ];
    // Overlapping slots across pairs and variants, multiple slots per pair, and a stale run
    // for vendor/a's slot: ROW_NUMBER must partition by the full pair slot and pick the
    // newest draw without shadowing or duplicating another pair's evidence.
    storeDraw(sqlite, {
      runId: 'run-a-stale',
      startedAt: '2026-01-01T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.9,
    });
    storeDraw(sqlite, {
      runId: 'run-a',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.02,
    });
    storeDraw(sqlite, {
      runId: 'run-b-overlap',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/b',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.07,
    });
    storeDraw(sqlite, {
      runId: 'run-b',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/b',
      variant: '',
      caseId: 'case-b',
      rep: 1,
      costUsd: 0.03,
    });
    // Same slot and start time: the run id is the deterministic tie-break.
    storeDraw(sqlite, {
      runId: 'run-b-tie',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/b',
      variant: '',
      caseId: 'case-b',
      rep: 1,
      costUsd: 0.08,
    });
    // The same pair/case at a different repetition is a separate ranked slot.
    storeDraw(sqlite, {
      runId: 'run-a-rep1',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-a',
      rep: 1,
      costUsd: 0.03,
    });
    // rep === repetitions is outside the measured slice.
    storeDraw(sqlite, {
      runId: 'run-a-rep3',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 3,
      costUsd: 0.11,
    });
    storeDraw(sqlite, {
      runId: 'run-duo-high',
      startedAt: '2026-01-03T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'high',
      caseId: 'case-c',
      rep: 2,
      costUsd: 0.04,
    });
    storeDraw(sqlite, {
      runId: 'run-duo-low-overlap',
      startedAt: '2026-01-02T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'low',
      caseId: 'case-c',
      rep: 2,
      costUsd: 0.06,
    });
    storeDraw(sqlite, {
      runId: 'run-duo-low',
      startedAt: '2026-01-02T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'low',
      caseId: 'case-a',
      rep: 2,
      costUsd: 0.05,
    });
    // Failed draws are unusable even though they match a slot: error text, timeout and a
    // non-zero exit code are all excluded from the batched read.
    storeDraw(sqlite, {
      runId: 'run-error',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 0,
      costUsd: 0.5,
      error: 'provider failed',
    });
    storeDraw(sqlite, {
      runId: 'run-timeout',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 1,
      costUsd: 0.5,
      timedOut: 1,
    });
    storeDraw(sqlite, {
      runId: 'run-exit',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 2,
      costUsd: 0.5,
      exitCode: 1,
    });

    const drawsByPair = await readPairsStoredDraws(sqliteD1(sqlite), {
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 3,
      pairs: [
        ...targetPairs,
        { model: 'vendor/a', variant: '' },
        { model: 'vendor/c', variant: null },
      ],
      minimumRevisions: {},
    });
    const sortedDraws = (key: string) =>
      [...(drawsByPair.get(key) ?? [])].sort(
        (a, b) => a.case_id.localeCompare(b.case_id) || a.rep - b.rep
      );
    expect([...drawsByPair.keys()].sort()).toEqual(
      [
        exactPairKey('vendor/a', null),
        exactPairKey('vendor/b', null),
        exactPairKey('vendor/duo', 'high'),
        exactPairKey('vendor/duo', 'low'),
        exactPairKey('vendor/c', null),
      ].sort()
    );
    expect(sortedDraws(exactPairKey('vendor/a', null))).toEqual([
      { case_id: 'case-a', rep: 0, cost_usd: 0.02 },
      { case_id: 'case-a', rep: 1, cost_usd: 0.03 },
    ]);
    expect(sortedDraws(exactPairKey('vendor/b', null))).toEqual([
      { case_id: 'case-a', rep: 0, cost_usd: 0.07 },
      { case_id: 'case-b', rep: 1, cost_usd: 0.08 },
    ]);
    expect(sortedDraws(exactPairKey('vendor/duo', 'high'))).toEqual([
      { case_id: 'case-c', rep: 2, cost_usd: 0.04 },
    ]);
    expect(sortedDraws(exactPairKey('vendor/duo', 'low'))).toEqual([
      { case_id: 'case-a', rep: 2, cost_usd: 0.05 },
      { case_id: 'case-c', rep: 2, cost_usd: 0.06 },
    ]);
    expect(sortedDraws(exactPairKey('vendor/c', null))).toEqual([]);
    const outcome = await buildPaidBenchmarkPlan(
      {
        db: sqliteD1(sqlite),
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: fetchCatalogData(DUO_CATALOG),
      },
      {
        context: context([
          { kind: 'gateway', model: 'vendor/a' },
          { kind: 'gateway', model: 'vendor/b' },
          { kind: 'gateway', model: 'vendor/duo' },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    const { plan: ready } = outcome;
    expect(ready.pairs).toHaveLength(4);
    expect(ready.counts).toEqual({ reused: 7, covered: 0, shared: 0, exclusive: 29 });

    const expected: {
      model: string;
      variant: string;
      costs: Record<number, number>;
      slots: { caseIndex: number; rep: number }[];
    }[] = [
      {
        model: 'vendor/a',
        variant: '',
        costs: { 0: 25_000 },
        slots: [
          { caseIndex: 0, rep: 0 },
          { caseIndex: 0, rep: 1 },
        ],
      },
      {
        model: 'vendor/b',
        variant: '',
        costs: { 0: 70_000, 1: 80_000 },
        slots: [
          { caseIndex: 0, rep: 0 },
          { caseIndex: 1, rep: 1 },
        ],
      },
      {
        model: 'vendor/duo',
        variant: 'high',
        costs: { 2: 40_000 },
        slots: [{ caseIndex: 2, rep: 2 }],
      },
      {
        model: 'vendor/duo',
        variant: 'low',
        costs: { 0: 50_000, 2: 60_000 },
        slots: [
          { caseIndex: 0, rep: 2 },
          { caseIndex: 2, rep: 2 },
        ],
      },
    ];
    for (const expectedPair of expected) {
      const pairIndex = ready.pairs.findIndex(
        pair => pair.model === expectedPair.model && pair.variant === expectedPair.variant
      );
      expect(pairIndex).toBeGreaterThanOrEqual(0);
      const pair = ready.pairs[pairIndex]!;
      for (const [caseIndex, microdollars] of Object.entries(expectedPair.costs))
        expect(pair.cost[Number(caseIndex)]).toBe(microdollars);
      for (let caseIndex = 0; caseIndex < ready.caseIds.length; caseIndex += 1) {
        for (let rep = 0; rep < ready.repetitions; rep += 1) {
          const reused = expectedPair.slots.some(
            slot => slot.caseIndex === caseIndex && slot.rep === rep
          );
          expect(planSlotIsMissing(ready, pairIndex, caseIndex, rep)).toBe(!reused);
        }
      }
    }
  });

  it('reuses only recoverable pending outputs for their own pair and variant', async () => {
    const { sqlite } = openPaidDatabase();
    const validPayload = JSON.stringify({
      result: { exitCode: 0, timedOut: false, unavailableModelId: null },
    });
    const pendingCases = [...CASES, fixtureCase('supp-agent-term-pwd-base')];

    storePending(sqlite, {
      runId: 'run-pending-a',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      payload: validPayload,
    });
    // Two eligible runs carrying the same slot must collapse to one pending slot.
    storePending(sqlite, {
      runId: 'run-pending-a-repeat',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      payload: validPayload,
    });
    storePending(sqlite, {
      runId: 'run-pending-b',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/b',
      variant: '',
      caseId: 'case-a',
      rep: 1,
      payload: validPayload,
    });
    storePending(sqlite, {
      runId: 'run-pending-high',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'high',
      caseId: 'case-b',
      rep: 1,
      payload: validPayload,
    });
    storePending(sqlite, {
      runId: 'run-pending-high',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'high',
      caseId: 'supp-agent-term-pwd-base',
      rep: 0,
      payload: validPayload,
    });
    storePending(sqlite, {
      runId: 'run-pending-low',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'low',
      caseId: 'case-c',
      rep: 2,
      payload: validPayload,
    });

    // Invalid payloads: malformed JSON, non-zero/non-integer exit code, timeout and an exact
    // unavailable-model result are all non-recoverable.
    storePending(sqlite, {
      runId: 'run-bad-json',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 0,
      payload: '{not json',
    });
    storePending(sqlite, {
      runId: 'run-bad-exit',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-c',
      rep: 1,
      payload: JSON.stringify({ result: { exitCode: 1, timedOut: false } }),
    });
    storePending(sqlite, {
      runId: 'run-bad-exit-type',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 2,
      payload: JSON.stringify({ result: { exitCode: '0', timedOut: false } }),
    });
    storePending(sqlite, {
      runId: 'run-bad-timeout',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'high',
      caseId: 'case-a',
      rep: 0,
      payload: JSON.stringify({ result: { exitCode: 0, timedOut: true } }),
    });
    storePending(sqlite, {
      runId: 'run-bad-unavailable',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'low',
      caseId: 'case-a',
      rep: 0,
      payload: JSON.stringify({
        result: { exitCode: 0, timedOut: false, unavailableModelId: 'vendor/x' },
      }),
    });
    // A real-valued zero exit code and a numeric zero timeout have the right value but the
    // wrong JSON types, so they are not recoverable either.
    storePending(sqlite, {
      runId: 'run-bad-exit-real',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/b',
      variant: '',
      caseId: 'case-b',
      rep: 0,
      payload: '{"result":{"exitCode":0.0,"timedOut":false,"unavailableModelId":null}}',
    });
    storePending(sqlite, {
      runId: 'run-bad-timeout-number',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/b',
      variant: '',
      caseId: 'case-c',
      rep: 0,
      payload: JSON.stringify({ result: { exitCode: 0, timedOut: 0 } }),
    });

    // Outside the measured repetition slice (`rep === repetitions`): excluded.
    storePending(sqlite, {
      runId: 'run-pending-out-of-slice',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 3,
      payload: validPayload,
    });

    // Below the case's minimum prompt revision: excluded.
    storePending(sqlite, {
      runId: 'run-old-revision',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'supp-agent-term-pwd-base',
      rep: 0,
      payload: validPayload,
      promptRevision: 2,
    });

    // Invalidated profile: a pending run started before invalidation is excluded while one
    // started after it stays recoverable.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, invalidated_at,
            requested_at, updated_at)
        VALUES ('efficient', 'vendor/duo', 'low', ?, 3, 'running',
          '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    storePending(sqlite, {
      runId: 'run-invalidated',
      startedAt: '2026-01-01T00:00:00.000Z',
      model: 'vendor/duo',
      variant: 'low',
      caseId: 'case-a',
      rep: 1,
      payload: validPayload,
    });

    // A slot already graded for this run (even an unusable failed grade) is not pending work.
    storePending(sqlite, {
      runId: 'run-pending-a',
      startedAt: '2026-01-04T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-c',
      rep: 2,
      payload: validPayload,
    });
    sqlite
      .prepare(
        `INSERT INTO case_results
          (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
            exit_code, prompt_revision, error)
        VALUES (?, ?, ?, ?, 0, 10, NULL, ?, 0, 1, 3, 'provider failed')`
      )
      .run('run-pending-a', 'vendor/a', '', 'case-c', 2);

    // A graded row only hides the pending output with the same full slot key: differing run,
    // model, variant, case or rep leaves the pending output recoverable, while an exact match
    // hides it.
    const gradedFixtures = [
      {
        pendingRun: 'run-c-pending-run',
        pendingCase: 'case-a',
        pendingRep: 0,
        graded: {
          runId: 'run-c-graded-run',
          model: 'vendor/c',
          variant: '',
          caseId: 'case-a',
          rep: 0,
        },
      },
      {
        pendingRun: 'run-c-pending-model',
        pendingCase: 'case-a',
        pendingRep: 1,
        graded: {
          runId: 'run-c-pending-model',
          model: 'vendor/other',
          variant: '',
          caseId: 'case-a',
          rep: 1,
        },
      },
      {
        pendingRun: 'run-c-pending-variant',
        pendingCase: 'case-a',
        pendingRep: 2,
        graded: {
          runId: 'run-c-pending-variant',
          model: 'vendor/c',
          variant: 'high',
          caseId: 'case-a',
          rep: 2,
        },
      },
      {
        pendingRun: 'run-c-pending-case',
        pendingCase: 'case-b',
        pendingRep: 0,
        graded: {
          runId: 'run-c-pending-case',
          model: 'vendor/c',
          variant: '',
          caseId: 'case-a',
          rep: 0,
        },
      },
      {
        pendingRun: 'run-c-pending-rep',
        pendingCase: 'case-b',
        pendingRep: 1,
        graded: {
          runId: 'run-c-pending-rep',
          model: 'vendor/c',
          variant: '',
          caseId: 'case-b',
          rep: 0,
        },
      },
      {
        pendingRun: 'run-c-exact',
        pendingCase: 'case-b',
        pendingRep: 2,
        graded: {
          runId: 'run-c-exact',
          model: 'vendor/c',
          variant: '',
          caseId: 'case-b',
          rep: 2,
        },
      },
    ];
    const insertGrade = sqlite.prepare(
      `INSERT INTO case_results
        (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
          exit_code, prompt_revision, error)
      VALUES (?, ?, ?, ?, 0, 10, NULL, ?, 0, 1, 3, 'provider failed')`
    );
    for (const fixture of gradedFixtures) {
      storePending(sqlite, {
        runId: fixture.pendingRun,
        startedAt: '2026-01-04T00:00:00.000Z',
        model: 'vendor/c',
        variant: '',
        caseId: fixture.pendingCase,
        rep: fixture.pendingRep,
        payload: validPayload,
      });
      insertGrade.run(
        fixture.graded.runId,
        fixture.graded.model,
        fixture.graded.variant,
        fixture.graded.caseId,
        fixture.graded.rep
      );
    }

    const pendingByPair = await readPairsPendingOutputs(sqliteD1(sqlite), {
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 3,
      pairs: [
        { model: 'vendor/a', variant: null },
        { model: 'vendor/a', variant: '' },
        { model: 'vendor/b', variant: null },
        { model: 'vendor/duo', variant: 'high' },
        { model: 'vendor/duo', variant: 'low' },
        { model: 'vendor/c', variant: null },
      ],
      minimumRevisions: { 'supp-agent-term-pwd-base': 3 },
    });
    const sortedPending = (key: string) =>
      [...(pendingByPair.get(key) ?? [])].sort(
        (a, b) => a.case_id.localeCompare(b.case_id) || a.rep - b.rep
      );
    expect([...pendingByPair.keys()].sort()).toEqual(
      [
        exactPairKey('vendor/a', null),
        exactPairKey('vendor/b', null),
        exactPairKey('vendor/duo', 'high'),
        exactPairKey('vendor/duo', 'low'),
        exactPairKey('vendor/c', null),
      ].sort()
    );
    expect(sortedPending(exactPairKey('vendor/a', null))).toEqual([{ case_id: 'case-a', rep: 0 }]);
    expect(sortedPending(exactPairKey('vendor/b', null))).toEqual([{ case_id: 'case-a', rep: 1 }]);
    expect(sortedPending(exactPairKey('vendor/duo', 'high'))).toEqual([
      { case_id: 'case-b', rep: 1 },
      { case_id: 'supp-agent-term-pwd-base', rep: 0 },
    ]);
    expect(sortedPending(exactPairKey('vendor/duo', 'low'))).toEqual([
      { case_id: 'case-c', rep: 2 },
    ]);
    expect(sortedPending(exactPairKey('vendor/c', null))).toEqual([
      { case_id: 'case-a', rep: 0 },
      { case_id: 'case-a', rep: 1 },
      { case_id: 'case-a', rep: 2 },
      { case_id: 'case-b', rep: 0 },
      { case_id: 'case-b', rep: 1 },
    ]);

    const outcome = await buildPaidBenchmarkPlan(
      {
        db: sqliteD1(sqlite),
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: fetchCatalogData(DUO_CATALOG),
      },
      {
        context: context([
          { kind: 'gateway', model: 'vendor/a' },
          { kind: 'gateway', model: 'vendor/duo' },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: pendingCases,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    const { plan: ready } = outcome;
    expect(ready.counts).toEqual({ reused: 4, covered: 0, shared: 0, exclusive: 32 });

    const pairIndex = (model: string, variant: string) =>
      ready.pairs.findIndex(pair => pair.model === model && pair.variant === variant);
    const expectMissing = (model: string, variant: string, caseIndex: number, rep: number) => {
      const index = pairIndex(model, variant);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(planSlotIsMissing(ready, index, caseIndex, rep)).toBe(true);
    };
    const expectReused = (model: string, variant: string, caseIndex: number, rep: number) => {
      const index = pairIndex(model, variant);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(planSlotIsMissing(ready, index, caseIndex, rep)).toBe(false);
    };

    expectReused('vendor/a', '', 0, 0);
    expectReused('vendor/duo', 'high', 1, 1);
    expectReused('vendor/duo', 'high', 3, 0);
    expectReused('vendor/duo', 'low', 2, 2);

    expectMissing('vendor/a', '', 1, 0);
    expectMissing('vendor/a', '', 2, 1);
    expectMissing('vendor/a', '', 1, 2);
    expectMissing('vendor/a', '', 3, 0);
    expectMissing('vendor/duo', 'high', 0, 0);
    expectMissing('vendor/duo', 'low', 0, 0);
    expectMissing('vendor/duo', 'low', 0, 1);
    expectMissing('vendor/a', '', 2, 2);
  });

  it('maps batched open case runs to their own pair and variant with generation-scoped payer counts', async () => {
    const { sqlite } = openPaidDatabase();
    const insertRun = sqlite.prepare(
      `INSERT INTO benchmark_case_runs
        (engine_identity, model, variant, rep, case_id, status, generation, platform_covered,
          result_usable, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z')`
    );
    insertRun.run(ENGINE, 'vendor/a', '', 0, 'case-a', 'running', 1, 1);
    insertRun.run(ENGINE, 'vendor/a', '', 2, 'case-b', 'running', 1, 0);
    // Out-of-slice repetition (`rep === repetitions`) for case-a: must not be read for a
    // 3-rep plan and must never alias into case-b/rep-0's slot bit (`0 * 3 + 3 === 1 * 3 + 0`).
    insertRun.run(ENGINE, 'vendor/a', '', 3, 'case-a', 'running', 1, 1);
    insertRun.run(ENGINE, 'vendor/b', '', 1, 'case-a', 'running', 1, 0);
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET result_usable = 1
        WHERE engine_identity = ? AND model = 'vendor/b' AND variant = ''
          AND rep = 1 AND case_id = 'case-a'`
      )
      .run(ENGINE);
    insertRun.run(ENGINE, 'vendor/duo', 'high', 1, 'case-b', 'queued', 1, 0);
    // Reopened at generation 2: prior generation 1 payers must not count as active co-payers.
    insertRun.run(ENGINE, 'vendor/duo', 'low', 2, 'case-c', 'running', 2, 0);
    // Terminal and other-engine rows are not open evidence for the requested pairs.
    insertRun.run(ENGINE, 'vendor/a', '', 0, 'case-b', 'cancelled', 1, 1);
    insertRun.run(ENGINE, 'vendor/a', '', 1, 'case-b', 'settled', 1, 1);
    insertRun.run(ENGINE, 'vendor/a', '', 1, 'case-c', 'failed', 1, 0);
    insertRun.run('engine-other', 'vendor/a', '', 2, 'case-c', 'running', 1, 1);

    const insertPayer = sqlite.prepare(
      `INSERT INTO benchmark_case_payers
        (engine_identity, model, variant, rep, case_id, generation, owner_type, owner_id,
          request_id, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z')`
    );
    insertPayer.run(ENGINE, 'vendor/a', '', 0, 'case-a', 1, 'user', 'user-1', 'req-a', 'eligible');
    insertPayer.run(
      ENGINE,
      'vendor/duo',
      'high',
      1,
      'case-b',
      1,
      'user',
      'user-1',
      'req-b1',
      'eligible'
    );
    insertPayer.run(
      ENGINE,
      'vendor/duo',
      'high',
      1,
      'case-b',
      1,
      'organization',
      'org-1',
      'req-b2',
      'accepted'
    );
    insertPayer.run(
      ENGINE,
      'vendor/duo',
      'high',
      1,
      'case-b',
      1,
      'user',
      'user-1',
      'req-b4',
      'eligible'
    );
    insertPayer.run(
      ENGINE,
      'vendor/duo',
      'high',
      1,
      'case-b',
      1,
      'user',
      'user-2',
      'req-b3',
      'detached'
    );
    insertPayer.run(
      ENGINE,
      'vendor/duo',
      'high',
      1,
      'case-b',
      1,
      'user',
      'user-3',
      'req-b6',
      'closed'
    );
    // Same owner id under a different owner type is a distinct payer unit.
    insertPayer.run(
      ENGINE,
      'vendor/duo',
      'high',
      1,
      'case-b',
      1,
      'organization',
      'user-1',
      'req-b5',
      'eligible'
    );
    // Prior-generation accepted payer on the reopened generation-2 case run must be excluded.
    insertPayer.run(
      ENGINE,
      'vendor/duo',
      'low',
      2,
      'case-c',
      1,
      'user',
      'stale-gen-user',
      'req-stale-gen',
      'accepted'
    );
    insertPayer.run(
      'engine-other',
      'vendor/duo',
      'low',
      2,
      'case-c',
      2,
      'user',
      'user-1',
      'req-c',
      'eligible'
    );
    // Payers that differ from the open vendor/a case-b/rep-2 run in exactly one key column
    // must not be counted for it.
    insertPayer.run(
      'engine-other',
      'vendor/a',
      '',
      2,
      'case-b',
      1,
      'user',
      'payer-engine',
      'req-mismatch-engine',
      'eligible'
    );
    insertPayer.run(
      ENGINE,
      'vendor/b',
      '',
      2,
      'case-b',
      1,
      'user',
      'payer-model',
      'req-mismatch-model',
      'eligible'
    );
    insertPayer.run(
      ENGINE,
      'vendor/a',
      'high',
      2,
      'case-b',
      1,
      'user',
      'payer-variant',
      'req-mismatch-variant',
      'eligible'
    );
    insertPayer.run(
      ENGINE,
      'vendor/a',
      '',
      0,
      'case-b',
      1,
      'user',
      'payer-rep',
      'req-mismatch-rep',
      'eligible'
    );
    insertPayer.run(
      ENGINE,
      'vendor/a',
      '',
      2,
      'case-a',
      1,
      'user',
      'payer-case',
      'req-mismatch-case',
      'eligible'
    );

    const pairs = [
      { model: 'vendor/a', variant: null },
      { model: 'vendor/a', variant: '' },
      { model: 'vendor/b', variant: null },
      { model: 'vendor/duo', variant: 'high' },
      { model: 'vendor/duo', variant: 'low' },
      { model: 'vendor/c', variant: null },
    ];
    const runsByPair = await readPairsOpenCaseRuns(sqliteD1(sqlite), {
      engineIdentity: ENGINE,
      pairs,
      repetitions: 3,
    });
    const sortedRuns = <T extends { case_id: string; rep: number }>(
      map: Map<string, T[]>,
      key: string
    ): T[] =>
      [...(map.get(key) ?? [])].sort((a, b) => a.case_id.localeCompare(b.case_id) || a.rep - b.rep);
    expect([...runsByPair.keys()].sort()).toEqual(
      [
        exactPairKey('vendor/a', null),
        exactPairKey('vendor/b', null),
        exactPairKey('vendor/duo', 'high'),
        exactPairKey('vendor/duo', 'low'),
        exactPairKey('vendor/c', null),
      ].sort()
    );
    expect(sortedRuns(runsByPair, exactPairKey('vendor/b', null))).toEqual([
      {
        case_id: 'case-a',
        rep: 1,
        status: 'running',
        platform_covered: 0,
        result_usable: 1,
        payers: 0,
      },
    ]);
    expect(sortedRuns(runsByPair, exactPairKey('vendor/a', null))).toEqual([
      {
        case_id: 'case-a',
        rep: 0,
        status: 'running',
        platform_covered: 1,
        result_usable: 0,
        payers: 1,
      },
      {
        case_id: 'case-b',
        rep: 2,
        status: 'running',
        platform_covered: 0,
        result_usable: 0,
        payers: 0,
      },
    ]);
    expect(sortedRuns(runsByPair, exactPairKey('vendor/duo', 'high'))).toEqual([
      {
        case_id: 'case-b',
        rep: 1,
        status: 'queued',
        platform_covered: 0,
        result_usable: 0,
        payers: 3,
      },
    ]);
    expect(sortedRuns(runsByPair, exactPairKey('vendor/duo', 'low'))).toEqual([
      {
        case_id: 'case-c',
        rep: 2,
        status: 'running',
        platform_covered: 0,
        result_usable: 0,
        payers: 0,
      },
    ]);
    expect(sortedRuns(runsByPair, exactPairKey('vendor/c', null))).toEqual([]);

    // Single-pair open-run reader applies the same generation fence to payer counts.
    const singleDuoLow = await readOpenCaseRuns(sqliteD1(sqlite), {
      engineIdentity: ENGINE,
      pair: { model: 'vendor/duo', variant: 'low' },
    });
    expect(singleDuoLow).toEqual([
      {
        case_id: 'case-c',
        rep: 2,
        status: 'running',
        platform_covered: 0,
        result_usable: 0,
        payers: 0,
      },
    ]);

    // Omitting `repetitions` keeps backward compatibility and returns all open reps.
    const unboundedA = await readPairsOpenCaseRuns(sqliteD1(sqlite), {
      engineIdentity: ENGINE,
      pairs: [{ model: 'vendor/a', variant: null }],
      includePayers: false,
    });
    expect(
      sortedRuns(unboundedA, exactPairKey('vendor/a', null)).map(run => [
        run.case_id,
        run.rep,
        run.payers,
      ])
    ).toEqual([
      ['case-a', 0, 0],
      ['case-a', 3, 0],
      ['case-b', 2, 0],
    ]);

    // End-to-end quote: open runs affect only their own pair, variant and measured slice;
    // out-of-slice rep 3 never aliases into case-b/rep-0 and stale generation-1 payers do
    // not discount a generation-2 case run.
    const outcome = await buildPaidBenchmarkPlan(
      {
        db: sqliteD1(sqlite),
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: fetchCatalogData(DUO_CATALOG),
      },
      {
        context: context([
          { kind: 'gateway', model: 'vendor/a' },
          { kind: 'gateway', model: 'vendor/b' },
          { kind: 'gateway', model: 'vendor/duo' },
        ]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') return;
    const { plan: ready } = outcome;
    expect(ready.counts).toEqual({ reused: 0, covered: 1, shared: 1, exclusive: 34 });
    const pairIndex = (model: string, variant: string) =>
      ready.pairs.findIndex(pair => pair.model === model && pair.variant === variant);
    const vendorAIndex = pairIndex('vendor/a', '');
    expect(planSlotIsCovered(ready, vendorAIndex, 0, 0)).toBe(true);
    expect(planSlotIsCovered(ready, vendorAIndex, 1, 0)).toBe(false);
    expect(planSlotIsCovered(ready, pairIndex('vendor/b', ''), 0, 0)).toBe(false);
    expect(planSlotIsCovered(ready, pairIndex('vendor/duo', 'high'), 1, 1)).toBe(false);
    expect(planSlotIsCovered(ready, pairIndex('vendor/duo', 'low'), 2, 2)).toBe(false);
    const unit = ready.pairs[vendorAIndex]!.cost[0]!;
    expect(unit).toBeGreaterThan(0);
    expect(ready.estimateMicrodollars).toBe(unit * 34 + sharedShareMicrodollars(unit, 3));
    expect(ready.maximumMicrodollars).toBe(unit * 35);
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

describe('batched pair evidence slot filters', () => {
  it('applies optional caseIds/reps filters across pairs with flat D1 parameter counts', async () => {
    const { sqlite } = openPaidDatabase();
    const validPayload = JSON.stringify({
      result: { exitCode: 0, timedOut: false, unavailableModelId: null },
    });
    storeDraw(sqlite, {
      runId: 'filter-draws',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.02,
    });
    storeDraw(sqlite, {
      runId: 'filter-draws',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-a',
      rep: 1,
      costUsd: 0.03,
    });
    storeDraw(sqlite, {
      runId: 'filter-draws',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 0,
      costUsd: 0.04,
    });
    storeDraw(sqlite, {
      runId: 'filter-draws',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/b',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      costUsd: 0.05,
    });
    storePending(sqlite, {
      runId: 'filter-pending-a',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      payload: validPayload,
    });
    storePending(sqlite, {
      runId: 'filter-pending-b',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/a',
      variant: '',
      caseId: 'case-b',
      rep: 0,
      payload: validPayload,
    });
    storePending(sqlite, {
      runId: 'filter-pending-c',
      startedAt: '2026-01-05T00:00:00.000Z',
      model: 'vendor/b',
      variant: '',
      caseId: 'case-a',
      rep: 0,
      payload: validPayload,
    });
    const insertRun = sqlite.prepare(
      `INSERT INTO benchmark_case_runs
        (engine_identity, model, variant, rep, case_id, status, generation, platform_covered,
          result_usable, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'running', 1, 0, 0, '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z')`
    );
    insertRun.run(ENGINE, 'vendor/a', '', 0, 'case-a');
    insertRun.run(ENGINE, 'vendor/a', '', 1, 'case-a');
    insertRun.run(ENGINE, 'vendor/a', '', 0, 'case-b');
    insertRun.run(ENGINE, 'vendor/b', '', 0, 'case-a');

    const { db, queries } = instrumentedPlanDb(sqlite);
    const pairs = [
      { model: 'vendor/a', variant: null },
      { model: 'vendor/b', variant: null },
    ];
    const shared = {
      router: 'efficient' as const,
      engineIdentity: ENGINE,
      repetitions: 3,
      pairs,
      minimumRevisions: {},
      caseIds: ['case-a'],
      reps: [0],
    };
    const draws = await readPairsStoredDraws(db, shared);
    expect(draws.get(exactPairKey('vendor/a', null))).toEqual([
      { case_id: 'case-a', rep: 0, cost_usd: 0.02 },
    ]);
    expect(draws.get(exactPairKey('vendor/b', null))).toEqual([
      { case_id: 'case-a', rep: 0, cost_usd: 0.05 },
    ]);
    const pendings = await readPairsPendingOutputs(db, shared);
    expect(pendings.get(exactPairKey('vendor/a', null))).toEqual([{ case_id: 'case-a', rep: 0 }]);
    expect(pendings.get(exactPairKey('vendor/b', null))).toEqual([{ case_id: 'case-a', rep: 0 }]);
    const runs = await readPairsOpenCaseRuns(db, {
      engineIdentity: ENGINE,
      pairs,
      caseIds: ['case-a'],
      reps: [0],
      includePayers: false,
    });
    for (const key of [exactPairKey('vendor/a', null), exactPairKey('vendor/b', null)]) {
      const found = (runs.get(key) ?? []).map(run => [run.case_id, run.rep]).sort();
      expect(found).toEqual([['case-a', 0]]);
    }
    expect(queries).toHaveLength(3);
    for (const query of queries) {
      expect(query.params.length).toBeLessThanOrEqual(7);
      expect(query.params.some(param => param === JSON.stringify(['case-a']))).toBe(true);
      expect(query.params.some(param => param === JSON.stringify([0]))).toBe(true);
    }
  });
});

describe('quote planning config and catalog reads', () => {
  it('starts the config read and catalog fetch independently when config is not supplied', async () => {
    const { db: baseDb, sqlite } = openPaidDatabase();
    seedBenchmarkConfig(sqlite);
    let configStarted = 0;
    let catalogStarted = 0;
    let releaseConfig!: () => void;
    const configGate = new Promise<void>(resolve => {
      releaseConfig = resolve;
    });
    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>(resolve => {
      releaseCatalog = resolve;
    });
    const db = {
      prepare: baseDb.prepare.bind(baseDb),
      exec: baseDb.exec.bind(baseDb),
      batch: async (statements: D1PreparedStatement[]) => {
        configStarted += 1;
        await configGate;
        return baseDb.batch(statements);
      },
    } as D1Database;
    const deliver = fetchCatalogData(CATALOG);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      catalogStarted += 1;
      await catalogGate;
      return deliver(input, init);
    }) as typeof fetch;
    const pending = buildPaidBenchmarkPlan(
      { db, env: { KILO_WEB_API_BASE_URL: 'https://web.test' }, fetchImpl },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        cases: CASES,
      }
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(configStarted).toBe(1);
    expect(catalogStarted).toBe(1);
    releaseConfig();
    releaseCatalog();
    expect((await pending).status).toBe('ready');
  });

  it('returns a missing config refusal even when the overlapping catalog fetch fails', async () => {
    const { db: baseDb } = openPaidDatabase();
    let releaseConfig!: () => void;
    const configGate = new Promise<void>(resolve => {
      releaseConfig = resolve;
    });
    let configStarted = 0;
    const db = {
      prepare: baseDb.prepare.bind(baseDb),
      exec: baseDb.exec.bind(baseDb),
      batch: async (statements: D1PreparedStatement[]) => {
        configStarted += 1;
        await configGate;
        return baseDb.batch(statements);
      },
    } as D1Database;
    const pending = buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: (() => Promise.reject(new Error('catalog failed'))) as typeof fetch,
      },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        cases: CASES,
      }
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(configStarted).toBe(1);
    releaseConfig();
    expect(await pending).toEqual({
      status: 'blocked',
      reason: 'Benchmark configuration is missing.',
      retryable: false,
    });
  });

  it('propagates a config read error even when the catalog fetch also fails', async () => {
    const { db: baseDb } = openPaidDatabase();
    const db = {
      prepare: baseDb.prepare.bind(baseDb),
      exec: baseDb.exec.bind(baseDb),
      batch: async () => {
        throw new Error('config read failed');
      },
    } as unknown as D1Database;
    await expect(
      buildPaidBenchmarkPlan(
        {
          db,
          env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
          fetchImpl: (() => Promise.reject(new Error('catalog failed'))) as typeof fetch,
        },
        {
          context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
          engineIdentity: ENGINE,
          projectId: PROJECT_ID,
          cases: CASES,
        }
      )
    ).rejects.toThrow('config read failed');
  });

  it('keeps a catalog failure retryable once a config is available', async () => {
    const { db } = openPaidDatabase();
    const outcome = await buildPaidBenchmarkPlan(
      {
        db,
        env: { KILO_WEB_API_BASE_URL: 'https://web.test' },
        fetchImpl: (() => Promise.reject(new Error('catalog failed'))) as typeof fetch,
      },
      {
        context: context([{ kind: 'gateway', model: 'vendor/alpha' }]),
        engineIdentity: ENGINE,
        projectId: PROJECT_ID,
        config: CONFIG,
        cases: CASES,
      }
    );
    expect(outcome).toEqual({
      status: 'blocked',
      reason: 'Benchmark model catalog is unavailable.',
      retryable: true,
    });
  });

  it('avoids the D1 config read when a config override is supplied', async () => {
    const { db: baseDb } = openPaidDatabase();
    let configReads = 0;
    const db = {
      prepare: (sql: string) => {
        if (/benchmark_config|config_classifier_models|config_decider_models/.test(sql))
          configReads += 1;
        return baseDb.prepare(sql);
      },
      exec: baseDb.exec.bind(baseDb),
      batch: baseDb.batch.bind(baseDb),
    } as D1Database;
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
    expect(configReads).toBe(0);
  });
});

describe('batched evidence invalidation and revisions', () => {
  it('hoists invalidation per pair and run and preserves minimums across many slots', async () => {
    const { db, sqlite } = openPaidDatabase();
    const cases = Array.from({ length: 20 }, (_, index) => `slot-${index}`);
    const reps = [0, 1, 2];
    const validPayload = JSON.stringify({
      result: { exitCode: 0, timedOut: false, unavailableModelId: null },
    });
    const insertProfile = sqlite.prepare(
      `INSERT INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, invalidated_at,
          requested_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'running', ?, '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z')`
    );
    // vendor/a is invalidated after its run started; vendor/b's cutoff equals its run start;
    // vendor/c has only mismatched scope invalidation; vendor/d has no profile row.
    insertProfile.run('efficient', 'vendor/a', '', ENGINE, 3, '2026-01-02T00:00:00.000Z');
    insertProfile.run('efficient', 'vendor/b', '', ENGINE, 3, '2026-01-01T00:00:00.000Z');
    for (const scope of [
      ['frontier', 'vendor/c', '', ENGINE, 3],
      ['efficient', 'vendor/c', 'high', ENGINE, 3],
      ['efficient', 'vendor/c', '', 'engine-other', 3],
      ['efficient', 'vendor/c', '', ENGINE, 4],
      ['efficient', 'vendor/other', '', ENGINE, 3],
    ] as const)
      insertProfile.run(...scope, '2026-01-02T00:00:00.000Z');

    for (const model of ['vendor/a', 'vendor/b', 'vendor/c', 'vendor/d'])
      for (const caseId of cases)
        for (const rep of reps) {
          storeDraw(sqlite, {
            runId: `draw-${model}`,
            startedAt: '2026-01-01T00:00:00.000Z',
            model,
            variant: '',
            caseId,
            rep,
            costUsd: 0.01,
            promptRevision: 2,
          });
          storePending(sqlite, {
            runId: `pending-${model}`,
            startedAt: '2026-01-01T00:00:00.000Z',
            model,
            variant: '',
            caseId,
            rep,
            payload: validPayload,
            promptRevision: 2,
          });
        }
    // A newer run for vendor/b must win ranking; its duplicate pending run must deduplicate.
    for (const caseId of cases)
      for (const rep of reps) {
        storeDraw(sqlite, {
          runId: 'draw-vendor/b-newer',
          startedAt: '2026-01-03T00:00:00.000Z',
          model: 'vendor/b',
          variant: '',
          caseId,
          rep,
          costUsd: 0.02,
          promptRevision: 2,
        });
        storePending(sqlite, {
          runId: 'pending-vendor/b-newer',
          startedAt: '2026-01-03T00:00:00.000Z',
          model: 'vendor/b',
          variant: '',
          caseId,
          rep,
          payload: validPayload,
          promptRevision: 2,
        });
      }
    const pairs = ['vendor/a', 'vendor/b', 'vendor/c', 'vendor/d'].map(model => ({
      model,
      variant: null,
    }));
    const minimums = { 'slot-0': 3, 'slot-1': 2, 'slot-2': null } as unknown as Record<
      string,
      number
    >;
    const input = {
      router: 'efficient' as const,
      engineIdentity: ENGINE,
      repetitions: 3,
      pairs,
      minimumRevisions: minimums,
    };
    const draws = await readPairsStoredDraws(db, input);
    const pendings = await readPairsPendingOutputs(db, input);
    expect(draws.get(exactPairKey('vendor/a', null))).toEqual([]);
    expect(pendings.get(exactPairKey('vendor/a', null))).toEqual([]);
    for (const model of ['vendor/b', 'vendor/c', 'vendor/d']) {
      const key = exactPairKey(model, null);
      const modelDraws = draws.get(key) ?? [];
      const modelPendings = pendings.get(key) ?? [];
      expect(modelDraws).toHaveLength(57);
      expect(modelPendings).toHaveLength(57);
      expect(modelDraws.some(draw => draw.case_id === 'slot-0')).toBe(false);
      expect(modelPendings.some(pending => pending.case_id === 'slot-0')).toBe(false);
      expect(new Set(modelDraws.map(draw => `${draw.case_id}:${draw.rep}`)).size).toBe(57);
      expect(new Set(modelPendings.map(pending => `${pending.case_id}:${pending.rep}`)).size).toBe(
        57
      );
      if (model === 'vendor/b') expect(modelDraws.every(draw => draw.cost_usd === 0.02)).toBe(true);
      else expect(modelDraws.every(draw => draw.cost_usd === 0.01)).toBe(true);
    }
    const filtered = {
      ...input,
      caseIds: ['slot-0', 'slot-1', 'slot-2'],
      reps: [0, 2],
    };
    const filteredDraws = await readPairsStoredDraws(db, filtered);
    const filteredPendings = await readPairsPendingOutputs(db, filtered);
    const bKey = exactPairKey('vendor/b', null);
    expect(filteredDraws.get(bKey)).toHaveLength(4);
    expect(filteredPendings.get(bKey)).toHaveLength(4);
    expect(filteredDraws.get(exactPairKey('vendor/a', null))).toEqual([]);
  });
});

describe('OpenCaseRun status contract', () => {
  it('accepts every canonical stored case-run status, including paused', () => {
    const status: PaidCaseRunRowStatus = 'paused';
    const openCaseRun: OpenCaseRun['status'] = status;
    expect(openCaseRun).toBe('paused');
  });
});

describe('stableStringify', () => {
  it('ignores object key order but preserves array order', () => {
    expect(stableStringify({ b: 1, a: [1, 2] })).toBe(stableStringify({ a: [1, 2], b: 1 }));
    expect(stableStringify({ a: [1, 2] })).not.toBe(stableStringify({ a: [2, 1] }));
  });
});
