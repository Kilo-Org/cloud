import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stsBinding } from './test-support/sts-bundle';
import {
  TAXONOMY_ROUTE_KEYS,
  benchmarkPairKey,
  type BenchmarkConfig,
} from '@kilocode/auto-routing-contracts';
import type * as DbModule from './db';
import type * as ConfigModule from './config';
import type * as SubscriptionsModule from './subscriptions';
import type * as EligibilityModule from './probe/eligibility';
import type * as SweepModule from './scoreboard/sweep';
import type { OfflineSweep } from './scoreboard/schema';
import { caseSplitForId } from './scoreboard/sweep';
import {
  fetchProductionAutoMetrics,
  optimizeThresholdPolicy,
  reevaluateSystemOptimalSettings,
} from './system-optimal';

vi.mock('./db', async importOriginal => {
  const actual = await importOriginal<typeof DbModule>();
  return {
    ...actual,
    getRoutingCaseResultsForEntries: vi.fn(),
    listReadyCurrentProfilesForEntries: vi.fn(),
    savePolicyComputed: vi.fn(),
  };
});

vi.mock('./config', async importOriginal => {
  const actual = await importOriginal<typeof ConfigModule>();
  return { ...actual, getBenchmarkConfig: vi.fn() };
});

vi.mock('./subscriptions', async importOriginal => ({
  ...(await importOriginal<typeof SubscriptionsModule>()),
  loadSubscriptionSnapshot: vi.fn(),
}));
import { loadSubscriptionSnapshot, PLATFORM_SUBSCRIPTION_OWNER } from './subscriptions';
vi.mock('./probe/eligibility', async importOriginal => ({
  ...(await importOriginal<typeof EligibilityModule>()),
  pairsMissingProbeResults: vi.fn(async () => new Set<string>()),
}));
vi.mock('./scoreboard/sweep', async importOriginal => {
  const actual = await importOriginal<typeof SweepModule>();
  return { ...actual, caseSplitForId: vi.fn(actual.caseSplitForId) };
});
import { pairsMissingProbeResults, PROBE_ROUTE_KEYS } from './probe/eligibility';
import { PROBE_REVISION } from './measurement-revision';

import {
  getRoutingCaseResultsForEntries,
  listReadyCurrentProfilesForEntries,
  savePolicyComputed,
} from './db';
import { getBenchmarkConfig } from './config';

const ROUTES = ['implementation/code_generation', 'debugging/bug_fixing'];

function caseIdsFor(split: 'train' | 'heldOut', count: number): string[] {
  const ids: string[] = [];
  for (let index = 0; ids.length < count; index++) {
    const id = `${split}-case-${index}`;
    if (caseSplitForId(id) === split) ids.push(id);
  }
  return ids;
}

function resultsFor(
  routes: readonly string[],
  split: 'train' | 'heldOut',
  count: number,
  score: number,
  costUsd: number
): OfflineSweep['pairs'][number]['results'] {
  return routes.flatMap(routeKey =>
    caseIdsFor(split, count).map(caseId => ({
      caseId,
      rep: 0,
      routeKey,
      split,
      score,
      costUsd,
      graderCostUsd: 0,
      latencyMs: 100,
      error: null,
    }))
  );
}

function pairsFor(
  models: {
    model: string;
    train: { score: number; costUsd: number };
    heldOut: { score: number; costUsd: number };
  }[],
  routes: readonly string[] = ROUTES,
  cases = 12
): OfflineSweep['pairs'] {
  return models.map(model => ({
    model: model.model,
    variant: null,
    results: [
      ...resultsFor(routes, 'train', cases, model.train.score, model.train.costUsd),
      ...resultsFor(routes, 'heldOut', cases, model.heldOut.score, model.heldOut.costUsd),
    ],
  }));
}

const noPricing = new Map<string, null>();

describe('optimizeThresholdPolicy', () => {
  it.each([
    { router: 'efficient', accuracy: 0.95, cost: 0.0000001 },
    { router: 'frontier', accuracy: 1, cost: 0.001 },
  ] as const)(
    'selects the $router objective within its reference constraint',
    ({ router, accuracy, cost }) => {
      const optimization = optimizeThresholdPolicy({
        router,
        referencePolicy: { minAccuracy: 0.95, accuracyNoiseBand: 0 },
        pairs: pairsFor([
          {
            model: 'reference',
            train: { score: 1, costUsd: 0.02 },
            heldOut: { score: 0.95, costUsd: 0.02 },
          },
          {
            model: 'accurate',
            train: { score: 0.9, costUsd: 0.001 },
            heldOut: { score: 1, costUsd: 0.001 },
          },
          {
            model: 'economical',
            train: { score: 0.6, costUsd: 0.0000001 },
            heldOut: { score: 0.95, costUsd: 0.0000001 },
          },
        ]),
        profile: null,
        pricing: noPricing,
      });
      expect(optimization?.heldOutAccuracy).toBeCloseTo(accuracy);
      expect(optimization?.estimatedRequestCostUsd).toBeCloseTo(cost, 10);
    }
  );

  it('returns null when the held-out sample is too small', () => {
    const optimization = optimizeThresholdPolicy({
      router: 'efficient',
      referencePolicy: { minAccuracy: 0.7, accuracyNoiseBand: 0.05 },
      pairs: pairsFor(
        [
          {
            model: 'strong',
            train: { score: 1, costUsd: 0.001 },
            heldOut: { score: 1, costUsd: 0.001 },
          },
          {
            model: 'also-strong',
            train: { score: 1, costUsd: 0.01 },
            heldOut: { score: 1, costUsd: 0.01 },
          },
        ],
        ROUTES,
        1
      ),
      profile: null,
      pricing: noPricing,
    });

    expect(optimization).toBeNull();
  });

  it('returns null when only one route carries held-out results', () => {
    const optimization = optimizeThresholdPolicy({
      router: 'efficient',
      referencePolicy: { minAccuracy: 0.7, accuracyNoiseBand: 0.05 },
      pairs: pairsFor(
        [
          {
            model: 'strong',
            train: { score: 1, costUsd: 0.001 },
            heldOut: { score: 1, costUsd: 0.001 },
          },
          {
            model: 'also-strong',
            train: { score: 1, costUsd: 0.01 },
            heldOut: { score: 1, costUsd: 0.01 },
          },
        ],
        ROUTES.slice(0, 1)
      ),
      profile: null,
      pricing: noPricing,
    });

    expect(optimization).toBeNull();
  });

  it('counts a held-out case once per route however many models graded it', () => {
    // Six distinct held-out cases on each of two routes is 12 cases, below the
    // 20-case gate, even though three models graded them (36 graded rows).
    const optimization = optimizeThresholdPolicy({
      router: 'efficient',
      referencePolicy: { minAccuracy: 0.7, accuracyNoiseBand: 0.05 },
      pairs: pairsFor(
        ['first', 'second', 'third'].map(model => ({
          model,
          train: { score: 1, costUsd: 0.001 },
          heldOut: { score: 1, costUsd: 0.001 },
        })),
        ROUTES,
        6
      ),
      profile: null,
      pricing: noPricing,
    });

    expect(optimization).toBeNull();
  });
  it.each([0, 1])('tunes when pair %i is absent from a route it does not serve', pairIndex => {
    const pairs = pairsFor(
      ['reference', 'alternative'].map(model => ({
        model,
        train: { score: 1, costUsd: 0.001 },
        heldOut: { score: 1, costUsd: 0.001 },
      }))
    );
    const absent = pairs[pairIndex];
    if (!absent) throw new Error('Missing pair fixture');
    absent.results = absent.results.filter(
      result => result.routeKey === 'implementation/code_generation'
    );
    expect(
      optimizeThresholdPolicy({
        router: 'efficient',
        referencePolicy: { minAccuracy: 0.95, accuracyNoiseBand: 0 },
        pairs,
        profile: null,
        pricing: noPricing,
      })
    ).toMatchObject({ routes: 2, heldOutCases: 24 });
  });

  it.each([0, 1])('declines when pair %i covers only part of a route', pairIndex => {
    const pairs = pairsFor(
      ['reference', 'alternative'].map(model => ({
        model,
        train: { score: 1, costUsd: 0.001 },
        heldOut: { score: 1, costUsd: 0.001 },
      }))
    );
    const incomplete = pairs[pairIndex];
    if (!incomplete) throw new Error('Missing pair fixture');
    // Still present on bug_fixing, but without its held-out cases, so the
    // per-route case sets of the pairs serving that route diverge.
    incomplete.results = incomplete.results.filter(
      result => result.routeKey === 'implementation/code_generation' || result.split === 'train'
    );
    expect(
      optimizeThresholdPolicy({
        router: 'efficient',
        referencePolicy: { minAccuracy: 0.95, accuracyNoiseBand: 0 },
        pairs,
        profile: null,
        pricing: noPricing,
      })
    ).toBeNull();
  });

  it.each(['missing_cost', 'execution_error', 'different_cases', 'duplicate_case'])(
    'keeps the published policy when comparisons contain $0',
    issue => {
      const pairs = pairsFor(
        ['reference', 'alternative'].map(model => ({
          model,
          train: { score: 1, costUsd: 0.001 },
          heldOut: { score: 1, costUsd: 0.001 },
        }))
      );
      const alternative = pairs[1];
      if (!alternative) throw new Error('Missing alternative fixture');
      if (issue === 'missing_cost') {
        alternative.results[0] = { ...alternative.results[0], costUsd: null };
      } else if (issue === 'execution_error') {
        alternative.results[0] = {
          ...alternative.results[0],
          error: 'provider_failure',
          score: null,
        };
      } else if (issue === 'different_cases') {
        const trainIds = caseIdsFor('train', 24).slice(12);
        const validationIds = caseIdsFor('heldOut', 24).slice(12);
        alternative.results = alternative.results.map((result, index) => ({
          ...result,
          caseId:
            (result.split === 'train' ? trainIds[index % 12] : validationIds[index % 12]) ??
            result.caseId,
        }));
      } else {
        const first = alternative.results[0];
        if (!first) throw new Error('Missing result fixture');
        alternative.results.push(first);
      }
      expect(
        optimizeThresholdPolicy({
          router: 'efficient',
          referencePolicy: { minAccuracy: 0.95, accuracyNoiseBand: 0 },
          pairs,
          profile: null,
          pricing: noPricing,
        })
      ).toBeNull();
    }
  );

  it('keeps an equivalent reference without changing its thresholds', () => {
    const optimization = optimizeThresholdPolicy({
      router: 'frontier',
      referencePolicy: { minAccuracy: 0.95, accuracyNoiseBand: 0.02 },
      pairs: pairsFor([
        {
          model: 'reference',
          train: { score: 1, costUsd: 0.001 },
          heldOut: { score: 1, costUsd: 0.001 },
        },
      ]),
      profile: null,
      pricing: noPricing,
    });
    expect(optimization).toMatchObject({ minAccuracy: 0.95, accuracyNoiseBand: 0.02 });
  });

  it('applies the same shrinkage formula and k on the train split only', () => {
    // `spiky` aces the code-generation train sample but is weak elsewhere;
    // `steady` is reliably accurate on both routes.
    const [codeGeneration, bugFixing] = ROUTES;
    if (!codeGeneration || !bugFixing) throw new Error('Missing route fixture');
    const pairs: OfflineSweep['pairs'] = [
      {
        model: 'spiky',
        variant: null,
        results: [
          ...resultsFor([codeGeneration], 'train', 12, 1, 0.001),
          ...resultsFor([bugFixing], 'train', 12, 0.5, 0.001),
          ...resultsFor([codeGeneration], 'heldOut', 12, 0.6, 0.001),
          ...resultsFor([bugFixing], 'heldOut', 12, 0.5, 0.001),
        ],
      },
      {
        model: 'steady',
        variant: null,
        results: [
          ...resultsFor(ROUTES, 'train', 12, 0.95, 0.001),
          ...resultsFor(ROUTES, 'heldOut', 12, 0.95, 0.001),
        ],
      },
    ];
    const optimize = (accuracyShrinkK: number) =>
      optimizeThresholdPolicy({
        router: 'frontier',
        referencePolicy: { minAccuracy: 0.9, accuracyNoiseBand: 0 },
        accuracyShrinkK,
        pairs,
        profile: null,
        pricing: noPricing,
      });

    // Measured ranking picks `spiky` on code generation: (0.6 + 0.95) / 2.
    expect(optimize(0)?.heldOutAccuracy).toBeCloseTo(0.775);
    // The train-only prior is (12 + 12 × 0.5) / 24 = 0.75, so pooling drops
    // `spiky` to (12 + 30 × 0.75) / 42 ≈ 0.821 and `steady` wins both routes.
    // No held-out case feeds that prior.
    expect(optimize(30)?.heldOutAccuracy).toBeCloseTo(0.95);
  });

  it('derives splits from case IDs and leaves input pairs untouched', () => {
    const models = ['first', 'second'].map(model => ({
      model,
      train: { score: 0.9, costUsd: 0.001 },
      heldOut: { score: 0.95, costUsd: 0.001 },
    }));
    const pairs = pairsFor(models);
    const withMismatchedSplits = pairs.map(pair => ({
      ...pair,
      results: pair.results.map(result => ({
        ...result,
        split: result.split === 'train' ? ('heldOut' as const) : ('train' as const),
      })),
    }));
    const before = structuredClone(withMismatchedSplits);
    const referencePolicy = { minAccuracy: 0.9, accuracyNoiseBand: 0 };

    const expected = optimizeThresholdPolicy({
      router: 'efficient',
      referencePolicy,
      pairs,
      profile: null,
      pricing: noPricing,
    });
    const actual = optimizeThresholdPolicy({
      router: 'efficient',
      referencePolicy,
      pairs: withMismatchedSplits,
      profile: null,
      pricing: noPricing,
    });

    expect(actual).toEqual(expected);
    expect(withMismatchedSplits).toEqual(before);
  });

  it('hashes splits once per distinct case ID rather than per result row', () => {
    const models = ['first', 'second', 'third'].map(model => ({
      model,
      train: { score: 0.9, costUsd: 0.001 },
      heldOut: { score: 0.95, costUsd: 0.001 },
    }));
    const pairs = pairsFor(models).map(pair => ({
      ...pair,
      results: [
        ...pair.results,
        ...pair.results.map(result => ({ ...result, rep: result.rep + 1 })),
      ],
    }));
    const distinctCaseIds = new Set(
      pairs.flatMap(pair => pair.results.map(result => result.caseId))
    ).size;
    const resultRows = pairs.reduce((count, pair) => count + pair.results.length, 0);

    vi.mocked(caseSplitForId).mockClear();
    const optimization = optimizeThresholdPolicy({
      router: 'efficient',
      referencePolicy: { minAccuracy: 0.9, accuracyNoiseBand: 0 },
      pairs,
      profile: null,
      pricing: noPricing,
    });

    expect(optimization).not.toBeNull();
    expect(caseSplitForId).toHaveBeenCalledTimes(distinctCaseIds);
    expect(resultRows).toBeGreaterThan(distinctCaseIds);
  });
});

const baseConfig: BenchmarkConfig = {
  router: 'efficient',
  accuracyNoiseBand: 0.05,
  classifierModels: ['classifier/a'],
  deciderModels: [{ id: 'platform/a' }],
  minAccuracy: 0.7,
  productionTokenProfile: null,
  switchHorizonTurns: null,
  benchmarkUserId: null,
  benchmarkOrgId: null,
  policyOverrides: null,
  policyComputed: null,
  updatedAt: '2026-06-01T00:00:00.000Z',
  updatedBy: null,
};

const env = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  BENCH_DB: {} as D1Database,
  STS: stsBinding({ INTERNAL_API_SECRET: 'secret' }),
  KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
} as unknown as Env;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSubscriptionSnapshot)
    .mockReset()
    .mockResolvedValue([
      {
        model: 'platform/a',
        pairs: [{ model: 'platform/a', variant: null }],
        servingPairs: [{ model: 'platform/a', variant: null }],
        resolutionError: null,
      },
    ]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ data: [{ id: 'platform/a' }] }))
  );
  vi.mocked(savePolicyComputed).mockResolvedValue(undefined);
  vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([]);
  vi.mocked(getRoutingCaseResultsForEntries).mockResolvedValue([]);
  vi.mocked(pairsMissingProbeResults).mockResolvedValue(new Set());
});

describe('reevaluateSystemOptimalSettings', () => {
  it('evaluates persisted serving pairs rather than desired or live alias targets', async () => {
    vi.mocked(getBenchmarkConfig).mockResolvedValue({
      ...baseConfig,
      deciderModels: [{ id: '~platform/latest' }],
    });
    vi.mocked(loadSubscriptionSnapshot).mockResolvedValue([
      {
        model: '~platform/latest',
        pairs: [{ model: 'platform/next', variant: null }],
        servingPairs: [{ model: 'platform/a', variant: null }],
        resolutionError: null,
      },
    ]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: [
            { id: '~platform/latest', alias_target: 'platform/live' },
            { id: 'platform/a' },
            { id: 'platform/next' },
            { id: 'platform/live' },
          ],
        })
      )
    );
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([
      { model: 'platform/a', variant: '', run_id: 'cached-run' },
    ]);

    await reevaluateSystemOptimalSettings(env, 'efficient', null);

    expect(loadSubscriptionSnapshot).toHaveBeenCalledWith(
      env.BENCH_DB,
      'efficient',
      PLATFORM_SUBSCRIPTION_OWNER
    );
    expect(listReadyCurrentProfilesForEntries).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.anything(),
      [{ model: 'platform/a', variant: null }]
    );
    expect(getRoutingCaseResultsForEntries).toHaveBeenCalledWith(env.BENCH_DB, [
      { entry: { model: 'platform/a', variant: null }, runId: 'cached-run' },
    ]);
  });

  it('keeps the previous computed threshold when the registry has no ready entries', async () => {
    vi.mocked(getBenchmarkConfig).mockResolvedValue({
      ...baseConfig,
      policyComputed: {
        minAccuracy: {
          value: 0.65,
          computedAt: '2026-06-01T00:00:00.000Z',
          source: 'held-out-grid',
          evidence: 'earlier run',
        },
      },
    });

    const saved = await reevaluateSystemOptimalSettings(env, 'efficient', {
      windowHours: 6,
      sampleRequests: 100,
      uncachedInputTokens: 1000,
      cachedInputTokens: 200,
      medianTurnsPerSession: 7.2,
    });

    expect(saved).toMatchObject({
      minAccuracy: { value: 0.65 },
      productionTokenProfile: { value: { uncachedInputTokens: 1000, cachedInputTokens: 200 } },
      switchHorizonTurns: { value: 7 },
    });
    expect(savePolicyComputed).toHaveBeenCalledWith(
      env.BENCH_DB,
      'efficient',
      expect.objectContaining({ minAccuracy: expect.objectContaining({ value: 0.65 }) })
    );
  });

  it('leaves stored values alone when there is no production data and too few cases', async () => {
    vi.mocked(getBenchmarkConfig).mockResolvedValue(baseConfig);
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([
      { model: 'platform/a', variant: '', run_id: 'run-1' },
    ]);
    vi.mocked(getRoutingCaseResultsForEntries).mockResolvedValue(
      pairsFor(
        [
          {
            model: 'strong',
            train: { score: 1, costUsd: 0.001 },
            heldOut: { score: 1, costUsd: 0.001 },
          },
        ],
        ROUTES,
        1
      )
    );

    const saved = await reevaluateSystemOptimalSettings(env, 'efficient', null);

    expect(saved).toBeNull();
    expect(savePolicyComputed).not.toHaveBeenCalled();
  });

  it('drops ineligible agentic results before optimizing efficient thresholds', async () => {
    const agenticRoute = PROBE_ROUTE_KEYS[0];
    if (!agenticRoute) throw new Error('Missing probe route fixture');
    vi.mocked(getBenchmarkConfig).mockResolvedValue(baseConfig);
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([
      { model: 'platform/a', variant: '', run_id: 'run-1' },
    ]);
    vi.mocked(pairsMissingProbeResults).mockResolvedValue(
      new Set([benchmarkPairKey({ model: 'platform/a', variant: null })])
    );
    vi.mocked(getRoutingCaseResultsForEntries).mockResolvedValue([
      {
        model: 'platform/a',
        variant: null,
        results: [
          ...resultsFor([...ROUTES, agenticRoute], 'train', 12, 0.9, 0.001),
          ...resultsFor([...ROUTES, agenticRoute], 'heldOut', 12, 0.9, 0.001),
        ],
      },
    ]);

    const saved = await reevaluateSystemOptimalSettings(env, 'efficient', null);

    expect(pairsMissingProbeResults).toHaveBeenCalledWith(env.BENCH_DB, {
      entries: [{ entry: { model: 'platform/a', variant: null }, runId: 'run-1' }],
      revision: PROBE_REVISION,
    });
    expect(saved?.minAccuracy?.evidence).toContain('on 2 routes');
  });

  it('starts probe eligibility concurrently with loading routing case results', async () => {
    vi.mocked(getBenchmarkConfig).mockResolvedValue(baseConfig);
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([
      { model: 'platform/a', variant: '', run_id: 'run-1' },
    ]);
    let releaseProbes: (missing: Set<string>) => void = () => {};
    const probes = new Promise<Set<string>>(resolve => {
      releaseProbes = resolve;
    });
    vi.mocked(pairsMissingProbeResults).mockImplementationOnce(() => probes);

    const pending = reevaluateSystemOptimalSettings(env, 'efficient', null);
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(pairsMissingProbeResults).toHaveBeenCalled();
      expect(getRoutingCaseResultsForEntries).toHaveBeenCalled();
    } finally {
      releaseProbes(new Set());
    }
    await expect(pending).resolves.toBeNull();
  });

  it('tunes thresholds under partial probe coverage', async () => {
    vi.mocked(getBenchmarkConfig).mockResolvedValue(baseConfig);
    vi.mocked(loadSubscriptionSnapshot).mockResolvedValue([
      {
        model: 'platform/complete',
        pairs: [{ model: 'platform/complete', variant: null }],
        servingPairs: [{ model: 'platform/complete', variant: null }],
        resolutionError: null,
      },
      {
        model: 'platform/incomplete',
        pairs: [{ model: 'platform/incomplete', variant: null }],
        servingPairs: [{ model: 'platform/incomplete', variant: null }],
        resolutionError: null,
      },
    ]);
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([
      { model: 'platform/complete', variant: '', run_id: 'run-complete' },
      { model: 'platform/incomplete', variant: '', run_id: 'run-incomplete' },
    ]);
    vi.mocked(pairsMissingProbeResults).mockResolvedValue(
      new Set([benchmarkPairKey({ model: 'platform/incomplete', variant: null })])
    );
    // Both pairs are measured on every route; dropping ineligible agentic
    // results then leaves `platform/incomplete` on the non-agentic routes
    // only, while `platform/complete` keeps all 18 routes.
    vi.mocked(getRoutingCaseResultsForEntries).mockResolvedValue(
      ['platform/complete', 'platform/incomplete'].map(model => ({
        model,
        variant: null,
        results: [
          ...resultsFor(TAXONOMY_ROUTE_KEYS, 'train', 12, 0.9, 0.001),
          ...resultsFor(TAXONOMY_ROUTE_KEYS, 'heldOut', 12, 0.9, 0.001),
        ],
      }))
    );

    const saved = await reevaluateSystemOptimalSettings(env, 'efficient', null);

    expect(pairsMissingProbeResults).toHaveBeenCalledWith(env.BENCH_DB, {
      entries: [
        { entry: { model: 'platform/complete', variant: null }, runId: 'run-complete' },
        { entry: { model: 'platform/incomplete', variant: null }, runId: 'run-incomplete' },
      ],
      revision: PROBE_REVISION,
    });
    expect(saved?.minAccuracy?.evidence).toContain(`on ${TAXONOMY_ROUTE_KEYS.length} routes`);
  });

  it('keeps production-derived settings when the catalog is unavailable', async () => {
    vi.mocked(getBenchmarkConfig).mockResolvedValue({
      ...baseConfig,
      policyComputed: {
        minAccuracy: {
          value: 0.65,
          computedAt: '2026-06-01T00:00:00.000Z',
          source: 'held-out-grid',
          evidence: 'earlier run',
        },
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unavailable', { status: 503 }))
    );

    const saved = await reevaluateSystemOptimalSettings(env, 'efficient', {
      windowHours: 6,
      sampleRequests: 100,
      uncachedInputTokens: 1000,
      cachedInputTokens: 200,
      medianTurnsPerSession: 4,
    });

    expect(saved).toMatchObject({
      minAccuracy: { value: 0.65, evidence: 'earlier run' },
      productionTokenProfile: { value: { uncachedInputTokens: 1000, cachedInputTokens: 200 } },
      switchHorizonTurns: { value: 4 },
    });
    expect(savePolicyComputed).toHaveBeenCalledWith(
      env.BENCH_DB,
      'efficient',
      expect.objectContaining({
        productionTokenProfile: expect.objectContaining({ source: 'production-usage' }),
      })
    );
  });
});

describe('fetchProductionAutoMetrics', () => {
  it('treats a request that hits the timeout as unavailable', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      return controller.signal;
    });
    // Never settles on its own: only the abort signal can end the request.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) return;
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener('abort', () => reject(signal.reason));
          })
      )
    );

    await expect(fetchProductionAutoMetrics(env)).resolves.toBeNull();
    expect(timeout).toHaveBeenCalledWith(10_000);
    timeout.mockRestore();
  });

  it('logs bounded schema issues and returns null for a schema-invalid 200 response', async () => {
    const invalidBody = {
      metrics: {
        windowHours: 'bad-window-hours-sentinel',
        sampleRequests: -1,
        uncachedInputTokens: null,
        cachedInputTokens: 'bad-cached-tokens-sentinel',
        medianTurnsPerSession: 0,
      },
      extra: 'raw-response-sentinel',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(invalidBody), { status: 200 }))
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(fetchProductionAutoMetrics(env)).resolves.toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    const raw = warn.mock.calls[0]?.[0];
    expect(typeof raw).toBe('string');
    const logged = JSON.parse(raw as string);
    expect(logged).toMatchObject({
      event: 'production_auto_metrics_invalid',
      status: 200,
    });
    expect(logged.issues.length).toBeGreaterThan(0);
    expect(logged.issues.length).toBeLessThanOrEqual(10);
    for (const issue of logged.issues) {
      expect(Object.keys(issue).sort()).toEqual(['code', 'path']);
      expect(typeof issue.code).toBe('string');
      expect(typeof issue.path).toBe('string');
    }
    expect(raw).not.toContain('raw-response-sentinel');
    expect(raw).not.toContain('bad-window-hours-sentinel');
    expect(raw).not.toContain('bad-cached-tokens-sentinel');
    warn.mockRestore();
  });

  it('returns metrics from a valid 200 response without a warning', async () => {
    const metrics = {
      windowHours: 24,
      sampleRequests: 10,
      uncachedInputTokens: 1000,
      cachedInputTokens: 200,
      medianTurnsPerSession: 4,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ metrics }), { status: 200 }))
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(fetchProductionAutoMetrics(env)).resolves.toEqual(metrics);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('sends the internal secret as a bearer outside production and the local stack', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(fetchProductionAutoMetrics(env)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://app.kilo.ai/api/internal/auto-routing-benchmark/production-profile',
      expect.objectContaining({ headers: { authorization: 'Bearer secret' } })
    );
  });

  it('sends a web:auto-routing.production-profile.read STS token on the local stack, never the secret', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readBundle = vi.fn();
    const minted: unknown[] = [];

    await expect(
      fetchProductionAutoMetrics({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ...env,
        STS_ISSUER: LOCAL_STS_ISSUER,
        STS: {
          getBundle: readBundle,
          async mintTokens(request) {
            minted.push(request);
            return {
              status: 'ok',
              tokens: request.tokens.map(({ audience, scope }) => ({
                status: 'issued',
                audience,
                scope,
                token: 'sts-profile-token',
                jti: 'jti-profile',
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              })),
            };
          },
        },
      })
    ).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://app.kilo.ai/api/internal/auto-routing-benchmark/production-profile',
      expect.objectContaining({ headers: { authorization: 'Bearer sts-profile-token' } })
    );
    expect(readBundle).not.toHaveBeenCalled();
    expect(minted).toEqual([
      { tokens: [{ audience: 'web', scope: 'web:auto-routing.production-profile.read' }] },
    ]);
  });

  it('mints the production-profile token in production', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readBundle = vi.fn();
    const minted: unknown[] = [];

    await expect(
      fetchProductionAutoMetrics({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ...env,
        STS_ENVIRONMENT: 'production',
        STS: {
          getBundle: readBundle,
          async mintTokens(request) {
            minted.push(request);
            return {
              status: 'ok',
              tokens: request.tokens.map(({ audience, scope }) => ({
                status: 'issued',
                audience,
                scope,
                token: 'sts-profile-token',
                jti: 'jti-profile',
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              })),
            };
          },
        },
      })
    ).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://app.kilo.ai/api/internal/auto-routing-benchmark/production-profile',
      expect.objectContaining({ headers: { authorization: 'Bearer sts-profile-token' } })
    );
    expect(readBundle).not.toHaveBeenCalled();
    expect(minted).toEqual([
      { tokens: [{ audience: 'web', scope: 'web:auto-routing.production-profile.read' }] },
    ]);
  });
});
