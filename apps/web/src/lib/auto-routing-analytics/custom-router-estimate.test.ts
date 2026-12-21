import { describe, expect, test } from '@jest/globals';

import { TAXONOMY_ROUTE_KEYS, type TaxonomyRouteKey } from '@kilocode/auto-routing-contracts';
import type { SavingsBenchmark } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-savings-benchmark';
import {
  estimateCustomRouterSavings,
  resolveCustomRouterDefault,
  type CustomRouterAnswerTotals,
  type CustomRouterDefinition,
} from './custom-router-estimate';

const BUG: TaxonomyRouteKey = 'debugging/bug_fixing';
const CLEANUP: TaxonomyRouteKey = 'refactoring/code_cleanup';

function benchmark(
  candidates: Partial<Record<TaxonomyRouteKey, SavingsBenchmark['subtasks'][TaxonomyRouteKey]>>
): SavingsBenchmark {
  const subtasks = Object.fromEntries(
    TAXONOMY_ROUTE_KEYS.map(route => [route, candidates[route] ?? []])
  ) as SavingsBenchmark['subtasks'];
  return { router: 'efficient', version: 'v7', publishedAt: null, minAccuracy: 0.5, subtasks };
}

const candidate = (model: string, avgCostUsd: number, variant: string | null = null) => ({
  model,
  variant,
  accuracy: 0.8,
  avgCostUsd,
});

const pool = (overrides: Partial<CustomRouterDefinition> = {}): CustomRouterDefinition => ({
  baseRouter: 'efficient',
  entries: [
    { kind: 'gateway', model: 'vendor/cheap' },
    { kind: 'gateway', model: 'vendor/default' },
  ],
  defaultEntryKey: 'gateway:vendor/default',
  ...overrides,
});

const answers = (
  route: TaxonomyRouteKey | null,
  answerCount: number,
  costMicrodollars: number,
  autoAnswerCount = answerCount,
  autoAnswerCostMicrodollars = costMicrodollars
): CustomRouterAnswerTotals => ({
  route,
  answerCount,
  costMicrodollars,
  autoAnswerCount,
  autoAnswerCostMicrodollars,
});

describe('resolveCustomRouterDefault', () => {
  test('reads the null variant of the default model for each measured subtask', () => {
    const resolution = resolveCustomRouterDefault(
      pool(),
      benchmark({
        [BUG]: [candidate('vendor/default', 9, 'high'), candidate('vendor/default', 0.02)],
        [CLEANUP]: [candidate('vendor/cheap', 0.001)],
      })
    );
    expect(resolution).toEqual({
      kind: 'estimable',
      defaultModel: 'vendor/default',
      benchmarkVersion: 'v7',
      avgCostUsdByRoute: new Map([[BUG, 0.02]]),
    });
  });

  test('falls back to the measuredAs model when the default model is not measured', () => {
    const resolution = resolveCustomRouterDefault(
      pool({ entries: [{ kind: 'gateway', model: 'vendor/default', measuredAs: 'vendor/base' }] }),
      benchmark({ [BUG]: [candidate('vendor/base', 0.03)] })
    );
    expect(resolution).toMatchObject({
      kind: 'estimable',
      defaultModel: 'vendor/default',
      avgCostUsdByRoute: new Map([[BUG, 0.03]]),
    });
  });

  test('reports a default with only variant measurements as missing benchmark coverage', () => {
    expect(
      resolveCustomRouterDefault(
        pool(),
        benchmark({ [BUG]: [candidate('vendor/default', 1, 'high')] })
      )
    ).toEqual({
      kind: 'not_estimable',
      defaultModel: 'vendor/default',
      reason: 'no_default_benchmark',
    });
  });

  test('reports a missing publication as missing benchmark coverage', () => {
    expect(resolveCustomRouterDefault(pool(), null)).toMatchObject({
      reason: 'no_default_benchmark',
    });
  });

  test('does not estimate a client default entry', () => {
    const resolution = resolveCustomRouterDefault(
      pool({
        entries: [
          {
            kind: 'client',
            provider: 'local',
            model: 'vendor/default',
            variants: [],
            capabilities: {
              contextLength: null,
              inputModalities: [],
              toolCall: true,
              reasoning: false,
            },
            pricing: null,
          },
        ],
        defaultEntryKey: 'client:local/vendor/default',
      }),
      benchmark({ [BUG]: [candidate('vendor/default', 0.02)] })
    );
    expect(resolution).toEqual({
      kind: 'not_estimable',
      defaultModel: 'client:local/vendor/default',
      reason: 'default_is_client_entry',
    });
  });

  test('rejects a snapshot of another base router', () => {
    expect(() =>
      resolveCustomRouterDefault(pool({ baseRouter: 'frontier' }), benchmark({}))
    ).toThrow('does not match');
  });

  test('reports no default when the default key names no entry', () => {
    const expected = { kind: 'not_estimable', defaultModel: null, reason: 'no_default' };
    expect(
      resolveCustomRouterDefault(
        pool({ defaultEntryKey: 'gateway:vendor/gone' }),
        benchmark({ [BUG]: [candidate('vendor/default', 0.02)] })
      )
    ).toEqual(expected);
    expect(
      resolveCustomRouterDefault(pool({ defaultEntryKey: 'gateway:vendor/gone' }), null)
    ).toEqual(expected);
  });
});

describe('estimateCustomRouterSavings', () => {
  const estimable = resolveCustomRouterDefault(
    pool(),
    benchmark({
      [BUG]: [candidate('vendor/default', 0.0000015)],
      [CLEANUP]: [candidate('vendor/default', 0.01)],
    })
  );

  test('estimates eligible answers and reconciles every answer with spend', () => {
    const result = estimateCustomRouterSavings(estimable, [
      answers(BUG, 10, 50, 8, 40),
      answers(CLEANUP, 2, 30_000),
      answers(null, 3, 7),
      answers('investigation/repo_exploration', 4, 9),
    ]);
    expect(result).toEqual({
      spend: { answerCount: 19, costMicrodollars: 30_066 },
      estimate: {
        answerCount: 10,
        actualCostMicrodollars: 30_040,
        defaultCostMicrodollars: 20_012,
        savingsMicrodollars: -10_028,
      },
      notEstimated: [
        { reason: 'ineligible', answerCount: 2, costMicrodollars: 10 },
        { reason: 'no_default_benchmark', answerCount: 4, costMicrodollars: 9 },
        { reason: 'unlabelled', answerCount: 3, costMicrodollars: 7 },
      ],
    });
  });

  test('rounds the default cost once per subtask', () => {
    const result = estimateCustomRouterSavings(estimable, [answers(BUG, 1, 1), answers(BUG, 1, 1)]);
    expect(result.estimate?.defaultCostMicrodollars).toBe(3);
  });

  test('keeps a null estimate when nothing could be compared', () => {
    const notEstimable = resolveCustomRouterDefault(pool(), null);
    expect(estimateCustomRouterSavings(notEstimable, [answers(BUG, 5, 20, 2, 8)])).toEqual({
      spend: { answerCount: 5, costMicrodollars: 20 },
      estimate: null,
      notEstimated: [
        { reason: 'ineligible', answerCount: 3, costMicrodollars: 12 },
        { reason: 'no_default_benchmark', answerCount: 2, costMicrodollars: 8 },
      ],
    });
    expect(estimateCustomRouterSavings(estimable, [answers(BUG, 4, 9, 0, 0)]).estimate).toBeNull();
    expect(estimateCustomRouterSavings(estimable, []).estimate).toBeNull();
  });

  test('reconciles a pool with no default under one no_default reason for its Auto answers', () => {
    const noDefault = resolveCustomRouterDefault(pool({ defaultEntryKey: 'gateway:gone' }), null);
    expect(
      estimateCustomRouterSavings(noDefault, [answers(BUG, 5, 20, 2, 8), answers(null, 1, 3)])
    ).toEqual({
      spend: { answerCount: 6, costMicrodollars: 23 },
      estimate: null,
      notEstimated: [
        { reason: 'ineligible', answerCount: 3, costMicrodollars: 12 },
        { reason: 'no_default', answerCount: 3, costMicrodollars: 11 },
      ],
    });
  });

  test('reports the whole spend of a deleted pool under one pool_deleted reason', () => {
    expect(
      estimateCustomRouterSavings(null, [answers(BUG, 5, 20, 2, 8), answers(null, 1, 3)])
    ).toEqual({
      spend: { answerCount: 6, costMicrodollars: 23 },
      estimate: null,
      notEstimated: [{ reason: 'pool_deleted', answerCount: 6, costMicrodollars: 23 }],
    });
    expect(estimateCustomRouterSavings(null, []).notEstimated).toEqual([]);
  });

  test('rejects more Auto answers than answers', () => {
    expect(() => estimateCustomRouterSavings(estimable, [answers(BUG, 1, 1, 2, 1)])).toThrow(
      'cannot exceed'
    );
  });
});
