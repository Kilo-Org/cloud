import { describe, expect, it, vi } from 'vitest';
import type {
  BenchmarkDeciderModel,
  BenchmarkModelSummary,
  ComplexityLabels,
  RoutingTable,
  TaxonomyRouteKey,
} from '@kilocode/auto-routing-contracts';
import {
  RoutingTableSchema,
  TAXONOMY_ROUTE_KEYS,
  rankCandidates,
} from '@kilocode/auto-routing-contracts';
import {
  buildCustomRoutingTable,
  buildEffortByComplexity,
  buildRoutingTable,
  computeRegistryRoutingTableVersion,
  MIN_COMPLEXITY_CASES,
} from './routing-table-builder';
import type { OfflineSweep } from './scoreboard/schema';

const DECIDER_MODELS: BenchmarkDeciderModel[] = [
  { id: 'model/cheap', variant: null, reasoningEffort: null },
  { id: 'model/value', variant: 'medium', reasoningEffort: null },
  { id: 'model/weak', variant: null, reasoningEffort: null },
];

function summary(
  model: string,
  routeKey: TaxonomyRouteKey | '*',
  accuracy: number,
  avgCostUsd: number | null = 0.001
): BenchmarkModelSummary {
  return {
    model,
    variant: model === 'model/value' ? 'medium' : null,
    routeKey,
    accuracy,
    avgCostUsd,
    avgInputTokens: null,
    avgCachedInputTokens: null,
    avgOutputTokens: null,
    avgReasoningTokens: null,
    avgLatencyMs: 500,
    p50LatencyMs: 450,
    p95LatencyMs: null,
    cases: 10,
    errors: 0,
    timeouts: 0,
    routeAccuracy: null,
  };
}

function summariesForEveryRoute(
  overrides: Partial<Record<TaxonomyRouteKey, BenchmarkModelSummary[]>> = {}
): BenchmarkModelSummary[] {
  return TAXONOMY_ROUTE_KEYS.flatMap(
    routeKey =>
      overrides[routeKey] ?? [
        summary('model/cheap', routeKey, 0.7, 0.007),
        summary('model/value', routeKey, 0.9, 0.008),
        summary('model/weak', routeKey, 0.5, 0.001),
      ]
  );
}

describe('buildEffortByComplexity', () => {
  const route = 'implementation/code_generation';
  const routes: RoutingTable['routes'] = {
    [route]: ['low', 'high'].map(variant => ({
      model: 'model/shared',
      variant,
      accuracy: 1,
      avgCostUsd: 0.1,
      meetsThreshold: true,
    })),
  };
  const labels: ComplexityLabels = Object.fromEntries(
    ['low', 'high'].flatMap(bucket =>
      Array.from({ length: MIN_COMPLEXITY_CASES }, (_, i) => [`${bucket}-${i}`, bucket])
    )
  ) as ComplexityLabels;
  function pairs(highCases = MIN_COMPLEXITY_CASES): OfflineSweep['pairs'] {
    return ['low', 'high'].map(variant => ({
      model: 'model/shared',
      variant,
      results: ['low', 'high'].flatMap(bucket =>
        Array.from({ length: bucket === 'high' ? highCases : MIN_COMPLEXITY_CASES }, (_, i) => ({
          caseId: `${bucket}-${i}`,
          rep: 0,
          routeKey: route,
          split: 'train' as const,
          score: 1,
          costUsd: variant === bucket ? 0.01 : 1,
          graderCostUsd: 0,
          latencyMs: 100,
          error: null,
        }))
      ),
    }));
  }

  it('ranks variants independently for each measured complexity bucket', () => {
    expect(buildEffortByComplexity(routes, pairs(), labels, 0.9)).toEqual({
      [route]: { 'model/shared': { low: 'low', medium: 'low', high: 'high' } },
    });
  });

  it('isolates effort mappings across routes and complexity buckets', () => {
    const otherRoute: TaxonomyRouteKey = TAXONOMY_ROUTE_KEYS.find(key => key !== route)!;
    const multiRoutes: RoutingTable['routes'] = {
      [route]: routes[route]!,
      [otherRoute]: routes[route]!,
    };
    const multiLabels: ComplexityLabels = Object.fromEntries(
      ['low', 'high'].flatMap(bucket =>
        Array.from({ length: MIN_COMPLEXITY_CASES }, (_, i) => [`${bucket}-${i}`, bucket])
      )
    ) as ComplexityLabels;
    // Per bucket, route favors (low, high) while otherRoute favors (high, low).
    const scores: Record<string, Record<string, Record<string, [number, number]>>> = {
      [route]: {
        low: { low: [1, 0.01], high: [0.5, 1] },
        high: { low: [0.5, 0.01], high: [1, 1] },
      },
      [otherRoute]: {
        low: { low: [0.5, 0.01], high: [1, 1] },
        high: { low: [1, 0.01], high: [0.5, 1] },
      },
    };
    const multiPairs: OfflineSweep['pairs'] = ['low', 'high'].map(variant => ({
      model: 'model/shared',
      variant,
      results: [route, otherRoute].flatMap(routeKey =>
        ['low', 'high'].flatMap(bucket =>
          Array.from({ length: MIN_COMPLEXITY_CASES }, (_, i) => {
            const [score, costUsd] = scores[routeKey]![bucket]![variant]!;
            return {
              caseId: `${bucket}-${i}`,
              rep: 0,
              routeKey,
              split: 'train' as const,
              score,
              costUsd,
              graderCostUsd: 0,
              latencyMs: 100,
              error: null,
            };
          })
        )
      ),
    }));
    expect(buildEffortByComplexity(multiRoutes, multiPairs, multiLabels, 0.9)).toEqual({
      [route]: { 'model/shared': { low: 'low', medium: 'low', high: 'high' } },
      [otherRoute]: { 'model/shared': { low: 'high', medium: 'low', high: 'low' } },
    });
  });

  it('indexes summaries without allocating JSON.stringify keys', () => {
    const stringify = vi.spyOn(JSON, 'stringify');
    let mapping: ReturnType<typeof buildEffortByComplexity> | undefined;
    let stringifyCalls = 0;
    try {
      mapping = buildEffortByComplexity(routes, pairs(), labels, 0.9);
      stringifyCalls = stringify.mock.calls.length;
    } finally {
      stringify.mockRestore();
    }
    expect(mapping?.[route]?.['model/shared']?.high).toBe('high');
    expect(stringifyCalls).toBe(0);
  });

  it.each([
    { accuracyNoiseBand: undefined, expectedVariant: 'low' },
    { accuracyNoiseBand: 0.05, expectedVariant: 'low' },
    { accuracyNoiseBand: 0.01, expectedVariant: 'high' },
  ])(
    'uses noise band $accuracyNoiseBand consistently for route and complexity rankings',
    ({ accuracyNoiseBand, expectedVariant }) => {
      const minAccuracy = 0.99;
      const measured = pairs().map(pair => ({
        ...pair,
        results: pair.results.map(result => ({
          ...result,
          score: pair.variant === 'low' ? 0.97 : 1,
          costUsd: pair.variant === 'low' ? 0.01 : 1,
        })),
      }));
      const summaries = TAXONOMY_ROUTE_KEYS.flatMap(routeKey =>
        ['low', 'high'].map(variant => ({
          ...summary(
            'model/shared',
            routeKey,
            variant === 'low' ? 0.97 : 1,
            variant === 'low' ? 0.01 : 1
          ),
          variant,
        }))
      );
      const params = {
        generatedAt: '2026-01-01T00:00:00.000Z',
        minAccuracy,
        accuracyNoiseBand,
        switchCostFactor: 3,
        bestAccuracySwitchThreshold: 0.05,
        summaries,
        perCaseResults: measured,
        complexityLabels: labels,
      };
      const platform = buildRoutingTable({
        ...params,
        version: 'noise-band',
        deciderModels: ['low', 'high'].map(variant => ({
          id: 'model/shared',
          variant,
          reasoningEffort: null,
        })),
      });
      const custom = buildCustomRoutingTable({
        ...params,
        readyEntries: ['low', 'high'].map(variant => ({
          entry: { model: 'model/shared', variant },
          runId: 'noise-band',
        })),
        summaries: summaries.map(value => ({ ...value, runId: 'noise-band' })),
      });
      for (const table of [platform, custom]) {
        expect(table?.routes[route]?.[0]?.variant).toBe(expectedVariant);
        expect(table?.effortByComplexity?.[route]?.['model/shared']?.low).toBe(expectedVariant);
        expect(table?.effortByComplexity?.[route]?.['model/shared']?.high).toBe(expectedVariant);
      }
      expect(
        buildEffortByComplexity(
          platform.routes,
          measured,
          labels,
          minAccuracy,
          null,
          accuracyNoiseBand
        )[route]
      ).toEqual(platform.effortByComplexity?.[route]);
    }
  );

  it('uses the route-level variant for sparse and absent buckets', () => {
    const mapping = buildEffortByComplexity(routes, pairs(MIN_COMPLEXITY_CASES - 1), labels, 0.9);
    expect(mapping[route]?.['model/shared']).toEqual({ low: 'low', medium: 'low', high: 'low' });
  });

  it('ignores unlabeled and infrastructure-error cases when deciding bucket coverage', () => {
    expect(buildEffortByComplexity(routes, pairs(), {}, 0.9)[route]?.['model/shared']?.high).toBe(
      'low'
    );
    const failed = pairs().map(pair => ({
      ...pair,
      results: pair.results.map(result =>
        result.caseId.startsWith('high-')
          ? { ...result, error: 'OpenRouter returned HTTP 503' }
          : result
      ),
    }));
    expect(
      buildEffortByComplexity(routes, failed, labels, 0.9)[route]?.['model/shared']?.high
    ).toBe('low');
  });

  it('does not count repetitions as independent cases or train on held-out scores', () => {
    const repeated = pairs(1).map(pair => ({
      ...pair,
      results: pair.results.flatMap(result =>
        Array.from({ length: MIN_COMPLEXITY_CASES }, (_, rep) => ({ ...result, rep }))
      ),
    }));
    expect(
      buildEffortByComplexity(routes, repeated, labels, 0.9)[route]?.['model/shared']?.high
    ).toBe('low');
    const heldOut = pairs().map(pair => ({
      ...pair,
      results: pair.results.map(result => ({ ...result, split: 'heldOut' as const })),
    }));
    expect(
      buildEffortByComplexity(routes, heldOut, labels, 0.9)[route]?.['model/shared']?.high
    ).toBe('low');
  });

  it('does not choose pairs missing from the published model candidates', () => {
    const measured = [
      ...pairs(),
      {
        ...pairs()[0],
        variant: 'unpublished',
        results: pairs()[0].results.map(r => ({ ...r, costUsd: 0 })),
      },
    ];
    expect(
      buildEffortByComplexity(routes, measured, labels, 0.9)[route]?.['model/shared']?.high
    ).toBe('high');
  });

  it('preserves null as the selected variant instead of falling back to a named effort', () => {
    const nullRoutes: RoutingTable['routes'] = {
      [route]: [
        {
          model: 'model/shared',
          variant: 'high',
          accuracy: 1,
          avgCostUsd: 1,
          meetsThreshold: true,
        },
        {
          model: 'model/shared',
          variant: null,
          accuracy: 1,
          avgCostUsd: 0.01,
          meetsThreshold: true,
        },
      ],
    };
    const measured = pairs().map(pair => ({
      ...pair,
      variant: pair.variant === 'low' ? null : 'high',
    }));
    expect(
      buildEffortByComplexity(nullRoutes, measured, labels, 0.9)[route]?.['model/shared']?.low
    ).toBeNull();
  });

  it('includes complexity choices in registry table identity', () => {
    const contributors = [{ runId: 'fixture', model: 'model/shared', variant: 'low' }];
    const knobs = { minAccuracy: 0.9, switchCostFactor: 3, bestAccuracySwitchThreshold: 0.05 };
    const base = computeRegistryRoutingTableVersion(contributors, knobs);
    expect(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        effortByComplexity: buildEffortByComplexity(routes, pairs(), labels, 0.9),
      })
    ).not.toBe(base);
    expect(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        effortByComplexity: { [route]: { 'model/shared': { low: null } } },
      })
    ).not.toBe(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        effortByComplexity: { [route]: { 'model/shared': {} } },
      })
    );
  });

  it('attaches learned efforts when building the full routing table', () => {
    const built = buildRoutingTable({
      version: 'fixture-complexity',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.9,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: [
        { id: 'model/shared', variant: 'low', reasoningEffort: null },
        { id: 'model/shared', variant: 'high', reasoningEffort: null },
      ],
      summaries: TAXONOMY_ROUTE_KEYS.flatMap(routeKey =>
        ['low', 'high'].map(variant => ({
          ...summary('model/shared', routeKey, 1, variant === 'low' ? 0.1 : 1),
          variant,
        }))
      ),
      perCaseResults: pairs(),
      complexityLabels: labels,
    });
    expect(built.effortByComplexity?.[route]?.['model/shared']?.high).toBe('high');
  });
});
describe('production-cost table version', () => {
  it('isolates router, dataset identity and ranking configuration in the version hash', () => {
    const contributors = [{ runId: 'run', model: 'model', variant: 'high' }];
    const knobs = { minAccuracy: 0.9, switchCostFactor: 3, bestAccuracySwitchThreshold: 0.05 };
    const efficient = computeRegistryRoutingTableVersion(contributors, knobs);
    expect(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        router: 'efficient',
        accuracyNoiseBand: 0.05,
        frontierMinAccuracyDelta: 0,
      })
    ).toBe(efficient);
    for (const changed of [
      { router: 'frontier' as const },
      { engineIdentity: 'frontier:v1:dataset' },
      { accuracyNoiseBand: 0.01 },
      { frontierMinAccuracyDelta: 0.1 },
    ]) {
      expect(computeRegistryRoutingTableVersion(contributors, { ...knobs, ...changed })).not.toBe(
        efficient
      );
    }
  });

  it('includes first-token measurements in the version independent of summary order', () => {
    const contributors = [{ runId: 'synthetic-run', model: 'model/cheap', variant: null }];
    const knobs = { minAccuracy: 0.9, switchCostFactor: 3, bestAccuracySwitchThreshold: 0.05 };
    const summaries = [
      { ...summary('model/cheap', TAXONOMY_ROUTE_KEYS[0], 1), p50TtftMs: 100 },
      { ...summary('model/cheap', TAXONOMY_ROUTE_KEYS[1], 1), p50TtftMs: null },
    ];
    const base = computeRegistryRoutingTableVersion(contributors, { ...knobs, summaries });
    expect(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        summaries: [...summaries].reverse(),
      })
    ).toBe(base);
    expect(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        summaries: summaries.map(s => ({ ...s, p50TtftMs: 200 })),
      })
    ).not.toBe(base);
  });
  it('serializes each first-token summary once and preserves the version identity', () => {
    const contributors = [{ runId: 'synthetic-run', model: 'model/cheap', variant: null }];
    const knobs = { minAccuracy: 0.9, switchCostFactor: 3, bestAccuracySwitchThreshold: 0.05 };
    const models = ['model/cheap', 'model/value'];
    const summaries = Array.from({ length: 32 }, (_, i) => ({
      ...summary(
        models[i % models.length]!,
        TAXONOMY_ROUTE_KEYS[i % TAXONOMY_ROUTE_KEYS.length]!,
        0.9
      ),
      variant: i % 3 === 0 ? 'high' : null,
      p50TtftMs: i % 4 === 0 ? null : 100 + i,
    }));
    const stringify = vi.spyOn(JSON, 'stringify');
    let version = '';
    let stringifyCalls = 0;
    try {
      version = computeRegistryRoutingTableVersion(contributors, { ...knobs, summaries });
      stringifyCalls = stringify.mock.calls.length;
    } finally {
      stringify.mockRestore();
    }
    expect(version).toBe('registry-f04a8a43');
    expect(stringifyCalls).toBe(summaries.length + 1);
    expect(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        summaries: [...summaries].reverse(),
      })
    ).toBe(version);
  });
  it('republishes when the profile, horizon or model prices change', () => {
    const contributors = [{ runId: 'synthetic-run', model: 'synthetic/model', variant: null }];
    const knobs = { minAccuracy: 0.9, switchCostFactor: 3, bestAccuracySwitchThreshold: 0.05 };
    const base = computeRegistryRoutingTableVersion(contributors, knobs);
    expect(
      computeRegistryRoutingTableVersion(contributors, { ...knobs, productionTokenProfile: null })
    ).toBe(base);
    expect(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        productionTokenProfile: { uncachedInputTokens: 20, cachedInputTokens: 80 },
      })
    ).not.toBe(base);
    expect(
      computeRegistryRoutingTableVersion(contributors, { ...knobs, switchHorizonTurns: 4 })
    ).not.toBe(base);
    expect(
      computeRegistryRoutingTableVersion(contributors, { ...knobs, lowConfidenceThreshold: 0.8 })
    ).not.toBe(base);
    expect(
      computeRegistryRoutingTableVersion(contributors, { ...knobs, lowConfidenceThreshold: null })
    ).toBe(base);
    expect(
      computeRegistryRoutingTableVersion(contributors, {
        ...knobs,
        prices: new Map([
          [
            'synthetic/model',
            { promptUsdPerToken: 0.002, completionUsdPerToken: 0.003, cacheReadUsdPerToken: null },
          ],
        ]),
      })
    ).not.toBe(base);
  });

  it('hashes the accuracy shrink strength only when pooling is on', () => {
    const contributors = [{ runId: 'synthetic-run', model: 'synthetic/model', variant: null }];
    const knobs = { minAccuracy: 0.9, switchCostFactor: 3, bestAccuracySwitchThreshold: 0.05 };
    const base = computeRegistryRoutingTableVersion(contributors, knobs);
    expect(computeRegistryRoutingTableVersion(contributors, { ...knobs, accuracyShrinkK: 0 })).toBe(
      base
    );
    const pooled = computeRegistryRoutingTableVersion(contributors, {
      ...knobs,
      accuracyShrinkK: 30,
    });
    expect(pooled).not.toBe(base);
    expect(
      computeRegistryRoutingTableVersion(contributors, { ...knobs, accuracyShrinkK: 15 })
    ).not.toBe(pooled);
  });
});

describe('buildRoutingTable', () => {
  it('publishes prompt-cost ranking and the production switching settings', () => {
    const params = {
      version: 'synthetic-production-cost',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.9,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: DECIDER_MODELS,
      summaries: TAXONOMY_ROUTE_KEYS.flatMap(routeKey => [
        summary('model/cheap', routeKey, 1, 0.01),
        summary('model/value', routeKey, 1, 0.02),
      ]),
      prices: new Map([
        [
          'model/cheap',
          { promptUsdPerToken: 0.002, completionUsdPerToken: 0.003, cacheReadUsdPerToken: 0.001 },
        ],
        [
          'model/value',
          { promptUsdPerToken: 0.0002, completionUsdPerToken: 0.003, cacheReadUsdPerToken: 0.0001 },
        ],
      ]),
    };
    const route = 'implementation/code_generation';
    expect(buildRoutingTable(params).routes[route]?.[0]?.model).toBe('model/cheap');
    const productionTokenProfile = { uncachedInputTokens: 20, cachedInputTokens: 80 };
    const table = buildRoutingTable({
      ...params,
      productionTokenProfile,
      switchHorizonTurns: 4,
      lowConfidenceThreshold: 0.8,
    });
    expect(table.routes[route]?.[0]?.model).toBe('model/value');
    expect(table.routes[route]?.[0]?.estimatedRequestCostUsd).toBeCloseTo(0.032);
    expect(table.routes[route]?.[0]?.pricing).toEqual(params.prices.get('model/value'));
    expect(table.productionTokenProfile).toEqual(productionTokenProfile);
    expect(table.switchHorizonTurns).toBe(4);
    expect(table.lowConfidenceThreshold).toBe(0.8);
    expect(table.routes[route]?.[0]?.cases).toBe(10);
  });

  it('ranks equally accurate candidates by their measured sample size', () => {
    const routeKey = 'implementation/code_generation';
    const table = buildRoutingTable({
      version: 'synthetic-wilson',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.95,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: DECIDER_MODELS,
      summaries: summariesForEveryRoute({
        [routeKey]: [
          { ...summary('model/cheap', routeKey, 1), cases: 10 },
          { ...summary('model/value', routeKey, 1), cases: 100 },
        ],
      }),
    });
    expect(table.routes[routeKey]?.map(c => [c.model, c.cases])).toEqual([
      ['model/value', 100],
      ['model/cheap', 10],
    ]);
  });

  it('ranks candidates by lowest cost per accuracy for each taxonomy route', () => {
    const table = buildRoutingTable({
      version: 'test-run-1',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: DECIDER_MODELS,
      summaries: summariesForEveryRoute(),
    });

    expect(table.routes['implementation/code_generation']?.map(c => c.model)).toEqual([
      'model/value',
      'model/cheap',
      'model/weak',
    ]);
  });

  it('excludes a model whose route summary has no cost signal', () => {
    const routeKey = 'implementation/code_generation';
    const table = buildRoutingTable({
      version: 'test-run-nocost',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: DECIDER_MODELS,
      summaries: summariesForEveryRoute({
        [routeKey]: [
          summary('model/cheap', routeKey, 0.7, null),
          summary('model/value', routeKey, 0.9, 0.008),
        ],
      }),
    });

    expect(table.routes[routeKey]?.map(c => c.model)).toEqual(['model/value']);
  });

  it('publishes canonical variant-only identities from the run snapshot', () => {
    const table = buildRoutingTable({
      version: 'test-run-4',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: DECIDER_MODELS,
      summaries: summariesForEveryRoute(),
    });

    const value = table.routes['implementation/code_generation']?.find(
      c => c.model === 'model/value'
    );
    expect(value?.variant).toBe('medium');
    expect(value).not.toHaveProperty('reasoningEffort');

    const cheap = table.routes['implementation/code_generation']?.find(
      c => c.model === 'model/cheap'
    );
    expect(cheap).not.toHaveProperty('reasoningEffort');
    expect(cheap?.variant).toBeNull();
  });

  it('two variants of one model appear as distinct candidates with matched efforts', () => {
    const routeKey = 'implementation/code_generation' as const;
    const table = buildRoutingTable({
      version: 'test-run-two-variants',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.5,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: [
        { id: 'model/a', reasoningEffort: 'high' },
        { id: 'model/a', reasoningEffort: 'low' },
      ],
      summaries: TAXONOMY_ROUTE_KEYS.flatMap(rk => {
        if (rk !== routeKey) {
          // Non-focus routes need both pairs so no route is empty and exact
          // (model, variant) matching still binds each summary to its effort.
          return [
            { ...summary('model/a', rk, 0.8, 0.001), variant: 'high' },
            { ...summary('model/a', rk, 0.75, 0.0015), variant: 'low' },
          ];
        }
        return [
          { ...summary('model/a', rk, 0.9, 0.002), variant: 'high' },
          { ...summary('model/a', rk, 0.7, 0.001), variant: 'low' },
        ];
      }),
    });
    const cands = table.routes[routeKey] ?? [];
    expect(cands).toHaveLength(2);
    expect(cands.map(c => c.model)).toEqual(['model/a', 'model/a']);
    // Per-candidate pairing: accuracy 0.9 was measured at high, 0.7 at low.
    // A swapping matcher that only checks the effort set would still fail here.
    const highAcc = cands.find(c => c.accuracy === 0.9);
    const lowAcc = cands.find(c => c.accuracy === 0.7);
    expect(highAcc?.variant).toBe('high');
    expect(lowAcc?.variant).toBe('low');
    expect(highAcc).not.toHaveProperty('reasoningEffort');
    expect(lowAcc).not.toHaveProperty('reasoningEffort');
  });

  it('binds candidates to an exact (model, variant) snapshot match', () => {
    const routeKey = 'implementation/code_generation' as const;
    const table = buildRoutingTable({
      version: 'test-run-exact-pair',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.5,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: [
        { id: 'model/a', reasoningEffort: 'high' },
        { id: 'model/a', reasoningEffort: 'low' },
        { id: 'model/b', reasoningEffort: 'medium' },
      ],
      summaries: TAXONOMY_ROUTE_KEYS.flatMap(rk => [
        { ...summary('model/a', rk, 0.9, 0.002), variant: 'high' },
        { ...summary('model/b', rk, 0.8, 0.003), variant: 'medium' },
      ]),
    });
    const a = table.routes[routeKey]?.find(c => c.model === 'model/a');
    const b = table.routes[routeKey]?.find(c => c.model === 'model/b');
    expect(a?.variant).toBe('high');
    expect(b?.variant).toBe('medium');
  });

  it('resolves an explicit null variant with legacy reasoningEffort to the snapshot effort', () => {
    const routeKey = 'implementation/code_generation' as const;
    const table = buildRoutingTable({
      version: 'test-run-null-variant-legacy-effort',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.5,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: [{ id: 'model/a', variant: null, reasoningEffort: 'high' }],
      summaries: TAXONOMY_ROUTE_KEYS.map(rk => ({
        ...summary('model/a', rk, 0.9, 0.002),
        variant: 'high',
      })),
    });
    const cand = table.routes[routeKey]?.[0];
    expect(cand?.variant).toBe('high');
    expect(cand).not.toHaveProperty('reasoningEffort');
  });

  it('rejects a mismatched effort even when the snapshot has only one model row', () => {
    expect(() =>
      buildRoutingTable({
        version: 'test-run-no-alias-transfer',
        generatedAt: '2026-01-01T00:00:00.000Z',
        minAccuracy: 0.7,
        switchCostFactor: 3,
        bestAccuracySwitchThreshold: 0.05,
        deciderModels: [{ id: 'model/value', variant: 'thinking', reasoningEffort: null }],
        summaries: TAXONOMY_ROUTE_KEYS.map(rk => summary('model/value', rk, 0.9, 0.002)),
      })
    ).toThrow(/no snapshot row for model model\/value variant "medium"/);
  });

  it('throws when multiple snapshot rows exist and none matches the summary pair', () => {
    expect(() =>
      buildRoutingTable({
        version: 'test-run-ambiguous-snapshot',
        generatedAt: '2026-01-01T00:00:00.000Z',
        minAccuracy: 0.5,
        switchCostFactor: 3,
        bestAccuracySwitchThreshold: 0.05,
        deciderModels: [
          { id: 'model/a', reasoningEffort: 'high' },
          { id: 'model/a', reasoningEffort: 'low' },
        ],
        // Summary has no variant and two snapshot rows → cannot bind safely.
        summaries: TAXONOMY_ROUTE_KEYS.map(rk => summary('model/a', rk, 0.9, 0.002)),
      })
    ).toThrow(/no snapshot row for model model\/a/);
  });

  it('throws when any taxonomy route has no candidates', () => {
    expect(() =>
      buildRoutingTable({
        version: 'test-run-missing-route',
        generatedAt: '2026-01-01T00:00:00.000Z',
        minAccuracy: 0.7,
        switchCostFactor: 3,
        bestAccuracySwitchThreshold: 0.05,
        deciderModels: DECIDER_MODELS,
        summaries: summariesForEveryRoute({ 'implementation/code_generation': [] }),
      })
    ).toThrow();
  });

  it('ignores classifier-style * route summaries', () => {
    const table = buildRoutingTable({
      version: 'test-run-classifier-summary',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: DECIDER_MODELS,
      summaries: [...summariesForEveryRoute(), summary('model/value', '*', 1, 0.0001)],
    });

    expect(table.routes['implementation/code_generation']).toHaveLength(3);
  });

  it('emits variant for a snapshot entry whose key is outside the effort enum', () => {
    const table = buildRoutingTable({
      version: 'test-run-non-enum-variant',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: [{ id: 'model/max', variant: 'max', reasoningEffort: null }],
      summaries: TAXONOMY_ROUTE_KEYS.map(routeKey => ({
        ...summary('model/max', routeKey, 0.9, 0.002),
        variant: 'max',
      })),
    });
    const cand = table.routes['implementation/code_generation']?.[0];
    expect(cand).toBeDefined();
    expect(cand?.variant).toBe('max');
    expect(cand).not.toHaveProperty('reasoningEffort');
    // The published artifact must satisfy the contract schema (variant field allowed).
    expect(RoutingTableSchema.parse(table)).toEqual(table);
  });

  describe('accuracy shrink', () => {
    const route = 'implementation/code_generation';
    const pricing = {
      promptUsdPerToken: 0.000001,
      completionUsdPerToken: 0.000002,
      cacheReadUsdPerToken: null,
    };
    // `model/cheap` aces a small sample on one route and is weak on every
    // other route; `model/value` is 0.9 accurate everywhere.
    const params = {
      version: 'synthetic-shrink',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      deciderModels: DECIDER_MODELS,
      prices: new Map([
        ['model/cheap', pricing],
        ['model/value', pricing],
      ]),
      summaries: TAXONOMY_ROUTE_KEYS.flatMap(routeKey => [
        routeKey === route
          ? { ...summary('model/cheap', routeKey, 1, 0.007), cases: 8 }
          : summary('model/cheap', routeKey, 0.5, 0.007),
        summary('model/value', routeKey, 0.9, 0.008),
      ]),
    };

    it('leaves ranking and published fields unchanged at k = 0', () => {
      const table = buildRoutingTable({ ...params, accuracyShrinkK: 0 });
      expect(table).toEqual(buildRoutingTable(params));
      expect(table.routes[route]?.map(c => [c.model, c.accuracy, c.meetsThreshold])).toEqual([
        ['model/cheap', 1, true],
        ['model/value', 0.9, true],
      ]);
      for (const candidates of Object.values(table.routes)) {
        for (const candidate of candidates)
          expect(candidate).not.toHaveProperty('measuredAccuracy');
      }
    });

    it('ranks a lucky sample below a pair accurate across routes at k = 15 and k = 30', () => {
      const otherRoutes = TAXONOMY_ROUTE_KEYS.length - 1;
      const pooledCheap = (8 + otherRoutes * 10 * 0.5) / (8 + otherRoutes * 10);
      for (const k of [15, 30]) {
        const table = buildRoutingTable({ ...params, accuracyShrinkK: k });
        const candidates = table.routes[route] ?? [];

        expect(candidates.map(c => c.model)).toEqual(['model/value', 'model/cheap']);
        expect(candidates[0]?.accuracy).toBe(0.9);
        expect(candidates[1]?.accuracy).toBeCloseTo(1 + (k / (8 + k)) * (pooledCheap - 1));
        expect(candidates[0]).not.toHaveProperty('measuredAccuracy');
        expect(candidates[1]).not.toHaveProperty('measuredAccuracy');
        expect(RoutingTableSchema.parse(table)).toEqual(table);
      }
    });

    it('includes scored unpriced routes in the pair accuracy prior', () => {
      const unpricedRoute: TaxonomyRouteKey = 'refactoring/code_cleanup';
      const table = buildRoutingTable({
        ...params,
        accuracyShrinkK: 15,
        summaries: [
          ...TAXONOMY_ROUTE_KEYS.map(routeKey => summary('model/value', routeKey, 0.9, 0.008)),
          { ...summary('model/cheap', route, 1, 0.007), cases: 10 },
          { ...summary('model/cheap', unpricedRoute, 0, 0.007), cases: 90, avgCostUsd: null },
        ],
      });

      // Unpriced route is not rankable on its own route...
      expect(table.routes[unpricedRoute]?.map(c => c.model)).toEqual(['model/value']);
      // ...but its 0/90 accuracy pulls the pair prior to 0.1 and shrinks 10/10 to 0.46.
      const cheap = table.routes[route]?.find(c => c.model === 'model/cheap');
      expect(cheap?.accuracy).toBeCloseTo(1 + (15 / 25) * (0.1 - 1));
      expect(table.routes[route]?.map(c => c.model)).toEqual(['model/value', 'model/cheap']);
    });

    it('preserves exact floating-point threshold identity on a single route', () => {
      const table = buildRoutingTable({
        ...params,
        minAccuracy: 0.7,
        accuracyShrinkK: 30,
        summaries: [
          ...TAXONOMY_ROUTE_KEYS.map(routeKey => summary('model/value', routeKey, 0.9, 0.008)),
          { ...summary('model/cheap', route, 0.7, 0.007), cases: 12 },
        ],
      });
      const cheap = table.routes[route]?.find(c => c.model === 'model/cheap');
      expect(cheap?.accuracy).toBe(0.7);
      expect(cheap?.meetsThreshold).toBe(true);
    });

    it('preserves fallbackRoutes and fallbackEffortByComplexity for held routes', () => {
      const heldRoute: TaxonomyRouteKey = 'refactoring/code_cleanup';
      const fallbackHigh = {
        model: 'model/shared',
        accuracy: 0.9,
        cases: 10,
        avgCostUsd: 0.008,
        meetsThreshold: true,
        variant: 'high' as const,
      };
      const fallbackLow = {
        model: 'model/shared',
        accuracy: 0.75,
        cases: 10,
        avgCostUsd: 0.007,
        meetsThreshold: true,
        variant: 'low' as const,
      };
      const table = buildRoutingTable({
        ...params,
        accuracyShrinkK: 15,
        deciderModels: [
          ...DECIDER_MODELS,
          { id: 'model/shared', variant: 'high', reasoningEffort: null },
          { id: 'model/shared', variant: 'low', reasoningEffort: null },
        ],
        summaries: params.summaries.filter(s => s.routeKey !== heldRoute),
        perCaseResults: [],
        complexityLabels: {},
        fallbackRoutes: { [heldRoute]: [fallbackHigh, fallbackLow] },
        fallbackEffortByComplexity: {
          [heldRoute]: {
            'model/shared': { low: 'low', medium: 'low', high: 'low' },
          },
        },
      });
      expect(table.routes[heldRoute]).toEqual([fallbackHigh, fallbackLow]);
      expect(table.effortByComplexity?.[heldRoute]?.['model/shared']).toEqual({
        low: 'low',
        medium: 'low',
        high: 'low',
      });
      expect(RoutingTableSchema.parse(table)).toEqual(table);
    });

    it('keeps the pooled order when decide re-ranks for a request size', () => {
      const pooled = buildRoutingTable({ ...params, accuracyShrinkK: 15 }).routes[route] ?? [];
      const unpooled = buildRoutingTable({ ...params, accuracyShrinkK: 0 }).routes[route] ?? [];
      const rerank = (candidates: typeof pooled) =>
        rankCandidates(
          candidates.map(c => ({
            ...c,
            p50LatencyMs: c.p50LatencyMs ?? null,
          })),
          params.minAccuracy,
          { requestTokens: 20_000, accuracyNoiseBand: 0.05 }
        ).map(c => c.model);

      expect(rerank(pooled)).toEqual(['model/value', 'model/cheap']);
      // The unpooled accuracy alone would flip the pick back.
      expect(rerank(unpooled)).toEqual(['model/cheap', 'model/value']);
    });

    it('aligns the complexity fallback with the published pooled variant order', () => {
      const shared = (
        variant: string,
        routeKey: TaxonomyRouteKey,
        accuracy: number,
        cases: number,
        avgCostUsd: number
      ) => ({ ...summary('model/shared', routeKey, accuracy, avgCostUsd), variant, cases });
      const variantParams = {
        ...params,
        deciderModels: ['low', 'high'].map(variant => ({
          id: 'model/shared',
          variant,
          reasoningEffort: null,
        })),
        summaries: TAXONOMY_ROUTE_KEYS.flatMap(routeKey => [
          routeKey === route
            ? shared('low', routeKey, 1, 8, 0.007)
            : shared('low', routeKey, 0.5, 10, 0.007),
          shared('high', routeKey, 0.9, 10, 0.008),
        ]),
        // No bucket reaches MIN_COMPLEXITY_CASES, so every bucket falls back to route order.
        perCaseResults: [],
        complexityLabels: {},
      };
      const measured = buildRoutingTable(variantParams);
      const pooled = buildRoutingTable({ ...variantParams, accuracyShrinkK: 15 });

      // Pooling demotes the lucky `low` sample below the accuracy floor while
      // its sibling `high` still passes, and publishes `high` first.
      expect(pooled.routes[route]?.map(c => [c.variant, c.meetsThreshold])).toEqual([
        ['high', true],
        ['low', false],
      ]);
      expect(measured.effortByComplexity?.[route]?.['model/shared']).toEqual({
        low: 'low',
        medium: 'low',
        high: 'low',
      });
      // The no-bucket fallback must follow that pooled order: pinning the
      // demoted `low` variant would drop the passing `high` sibling at serve time.
      expect(pooled.effortByComplexity?.[route]?.['model/shared']).toEqual({
        low: 'high',
        medium: 'high',
        high: 'high',
      });
    });
  });
});

describe('buildCustomRoutingTable tie order', () => {
  // Tied fixtures: two models with one null variant that match on every ranking
  // key, and one model whose two variants match each other. Nothing but the row
  // order reaching the ranker can separate them, so a shuffle must not move a
  // single candidate, route key or effort entry.
  const base = {
    generatedAt: '2026-01-01T00:00:00.000Z',
    minAccuracy: 0.7,
    switchCostFactor: 3,
    bestAccuracySwitchThreshold: 0.05,
  };
  const pairs = [
    { model: 'vendor/aaa', variant: null },
    { model: 'vendor/m', variant: 'high' },
    { model: 'vendor/m', variant: 'low' },
    { model: 'vendor/zzz', variant: null },
  ] as const;
  const routes: TaxonomyRouteKey[] = ['implementation/code_generation', 'debugging/bug_fixing'];
  const readyEntries = pairs.map(pair => ({ entry: { ...pair }, runId: 'run-tied' }));
  const summaries = pairs.flatMap(pair =>
    routes.map(routeKey => ({
      ...summary(pair.model, routeKey, 0.9, 0.001),
      variant: pair.variant,
      runId: 'run-tied',
    }))
  );
  const complexityLabels: ComplexityLabels = Object.fromEntries(
    ['low', 'high'].flatMap(bucket =>
      Array.from({ length: MIN_COMPLEXITY_CASES }, (_, i) => [`${bucket}-${i}`, bucket])
    )
  ) as ComplexityLabels;
  const perCaseResults: OfflineSweep['pairs'] = pairs.map(pair => ({
    model: pair.model,
    variant: pair.variant,
    results: routes.flatMap(routeKey =>
      ['low', 'high'].flatMap(bucket =>
        Array.from({ length: MIN_COMPLEXITY_CASES }, (_, i) => ({
          caseId: `${bucket}-${i}`,
          rep: 0,
          routeKey,
          split: 'train' as const,
          score: 0.9,
          costUsd: 0.001,
          graderCostUsd: 0,
          latencyMs: 100,
          error: null,
        }))
      )
    ),
  }));

  const build = (params: {
    readyEntries: typeof readyEntries;
    summaries: typeof summaries;
    perCaseResults: typeof perCaseResults;
  }) =>
    buildCustomRoutingTable({
      ...base,
      ...params,
      complexityLabels,
    });

  const canonical = build({ readyEntries, summaries, perCaseResults });
  const baseline = JSON.stringify(canonical);

  /** Fisher–Yates over a seeded PRNG so a failure names the seed that broke it. */
  function shuffle<T>(rows: readonly T[], seed: number): T[] {
    let state = seed >>> 0;
    const random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const out = [...rows];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  it('orders exactly tied candidates by identity, not by arrival', () => {
    expect(canonical).not.toBeNull();
    expect(
      canonical!.routes['implementation/code_generation']?.map(c => [c.model, c.variant])
    ).toEqual([
      ['vendor/aaa', null],
      ['vendor/m', 'high'],
      ['vendor/m', 'low'],
      ['vendor/zzz', null],
    ]);
    expect(canonical!.effortByComplexity?.['implementation/code_generation']?.['vendor/m']).toEqual(
      {
        low: 'high',
        medium: 'high',
        high: 'high',
      }
    );
  });

  it.each([1, 2, 3, 5, 8, 13, 21, 34])(
    'keeps routes, effort and version for shuffle seed %i',
    seed => {
      const table = build({
        readyEntries: shuffle(readyEntries, seed),
        summaries: shuffle(summaries, seed + 1),
        perCaseResults: shuffle(perCaseResults, seed + 2).map(pair => ({
          ...pair,
          results: shuffle(pair.results, seed + 3),
        })),
      });
      expect(table?.version).toBe(canonical!.version);
      expect(table?.routes).toEqual(canonical!.routes);
      expect(table?.effortByComplexity).toEqual(canonical!.effortByComplexity);
      expect(JSON.stringify(table)).toBe(baseline);
    }
  );
});
