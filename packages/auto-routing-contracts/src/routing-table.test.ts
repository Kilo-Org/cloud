import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ConsumerCustomRoutingTableSchema,
  ConsumerEffortByComplexitySchema,
  ConsumerRoutingTableSchema,
  CustomRoutingTableSchema,
  EfficientModelPoolSchema,
  MAX_POOL_ENTRIES,
  BenchmarkPairSchema,
  PoolEntrySchema,
  benchmarkPairKey,
  rankCandidates,
  RankedCandidateSchema,
  RoutingTableSchema,
  wilsonLowerBound,
} from './routing-table';
import { BenchmarkRoutingTableResponseSchema, CustomRoutingTableResponseSchema } from './benchmark';

const candidate = (model: string, accuracy: number, avgCostUsd: number) => ({
  model,
  accuracy,
  avgCostUsd,
  meetsThreshold: false,
});

const rankInput = (
  model: string,
  accuracy: number,
  avgCostUsd: number,
  p50LatencyMs: number | null = 10_000
) => ({ model, accuracy, avgCostUsd, p50LatencyMs });

const order = (ranked: { model: string }[]) => ranked.map(c => c.model);

describe('wilsonLowerBound', () => {
  it('returns zero when no cases were measured', () => {
    expect(wilsonLowerBound(1, 0)).toBe(0);
    expect(wilsonLowerBound(1, -1)).toBe(0);
  });

  it('matches known score bounds and supports a custom z score', () => {
    expect(wilsonLowerBound(1, 10)).toBeCloseTo(10 / 11, 10);
    expect(wilsonLowerBound(0, 10)).toBe(0);
    expect(wilsonLowerBound(0.5, 1)).toBeCloseTo((1 - Math.SQRT1_2) / 2, 10);
    expect(wilsonLowerBound(1, 10, 2)).toBeCloseTo(10 / 14, 10);
    expect(wilsonLowerBound(0.7, 10, 0)).toBe(0.7);
  });
});

describe('rankCandidates', () => {
  it('uses the configured noise band without changing the value formula or strict threshold', () => {
    const candidates = [
      rankInput('threshold', 0.95, 1),
      rankInput('cheap-near-threshold', 0.91, 0.000001),
    ];
    expect(order(rankCandidates(candidates, 0.95))).toEqual(['cheap-near-threshold', 'threshold']);
    const strict = rankCandidates(candidates, 0.95, { accuracyNoiseBand: 0 });
    expect(order(strict)).toEqual(['threshold', 'cheap-near-threshold']);
    expect(strict.map(c => c.meetsThreshold)).toEqual([true, false]);
  });

  it('uses first-token latency to break an equal-cost and total-latency tie', () => {
    const ranked = rankCandidates(
      [
        { ...rankInput('slow-first-token', 1, 0.01, 1000), p50TtftMs: 400 },
        { ...rankInput('fast-first-token', 1, 0.01, 1000), p50TtftMs: 100 },
      ],
      0.95
    );
    expect(order(ranked)).toEqual(['fast-first-token', 'slow-first-token']);
    expect(ranked[0].p50TtftMs).toBe(100);
  });

  it('keeps total-latency ordering when first-token latency is unknown', () => {
    const candidates = [
      rankInput('slow-total', 1, 0.01, 2000),
      rankInput('fast-total', 1, 0.01, 1000),
    ];
    expect(order(rankCandidates(candidates, 0.95))).toEqual(['fast-total', 'slow-total']);
    expect(
      order(
        rankCandidates(
          candidates.map(c => ({ ...c, p50TtftMs: null })),
          0.95
        )
      )
    ).toEqual(['fast-total', 'slow-total']);
  });
  it('prefers more measured cases when raw accuracy, latency and cost match', () => {
    const ranked = rankCandidates(
      [
        { ...rankInput('small-sample', 1, 0.01), cases: 10 },
        { ...rankInput('large-sample', 1, 0.01), cases: 100 },
      ],
      0.95
    );
    expect(order(ranked)).toEqual(['large-sample', 'small-sample']);
    expect(ranked.map(c => c.cases)).toEqual([100, 10]);
    expect(ranked.every(c => c.meetsThreshold)).toBe(true);
  });

  it('prefers a well-measured candidate even when its raw accuracy is slightly lower', () => {
    expect(
      order(
        rankCandidates(
          [
            { ...rankInput('small-sample', 1, 0.01), cases: 10 },
            { ...rankInput('large-sample', 0.98, 0.01), cases: 100 },
          ],
          0.95
        )
      )
    ).toEqual(['large-sample', 'small-sample']);
  });

  it('preserves raw-accuracy value ordering when case counts are unknown', () => {
    const candidates = [rankInput('accurate', 1, 0.002), rankInput('in-band-cheaper', 0.9, 0.0005)];
    expect(order(rankCandidates(candidates, 0.95))).toEqual(['accurate', 'in-band-cheaper']);
    expect(
      order(
        rankCandidates(
          candidates.map(c => ({ ...c, cases: null })),
          0.95
        )
      )
    ).toEqual(['accurate', 'in-band-cheaper']);
  });

  it('uses raw accuracy for the competing set and strict threshold flag', () => {
    const ranked = rankCandidates(
      [
        { ...rankInput('below-band', 0.89, 0.000001), cases: 1000 },
        { ...rankInput('meets', 1, 0.01), cases: 1 },
      ],
      0.95
    );
    expect(order(ranked)).toEqual(['meets', 'below-band']);
    expect(ranked.map(c => c.meetsThreshold)).toEqual([true, false]);
  });

  it('uses production prompt cost only when a profile is configured', () => {
    const candidates = [
      {
        ...rankInput('cheap-output', 1, 0.01),
        pricing: {
          promptUsdPerToken: 0.002,
          completionUsdPerToken: 0.003,
          cacheReadUsdPerToken: 0.001,
        },
      },
      {
        ...rankInput('cheap-prompt', 1, 0.02),
        pricing: {
          promptUsdPerToken: 0.0002,
          completionUsdPerToken: 0.003,
          cacheReadUsdPerToken: 0.0001,
        },
      },
    ];
    expect(order(rankCandidates(candidates, 0.9, { profile: null }))).toEqual([
      'cheap-output',
      'cheap-prompt',
    ]);
    const ranked = rankCandidates(candidates, 0.9, {
      profile: { uncachedInputTokens: 20, cachedInputTokens: 80 },
    });
    expect(order(ranked)).toEqual(['cheap-prompt', 'cheap-output']);
    expect(ranked[0].estimatedRequestCostUsd).toBeCloseTo(0.032);
  });

  it('charges cold prompt price for an actual request size, ignoring cache-read price', () => {
    const candidates = [
      {
        ...rankInput('cheap-cache', 1, 0.01),
        pricing: {
          promptUsdPerToken: 0.002,
          completionUsdPerToken: 0.003,
          cacheReadUsdPerToken: 0.00001,
        },
      },
      {
        ...rankInput('cheap-prompt', 1, 0.02),
        pricing: {
          promptUsdPerToken: 0.0002,
          completionUsdPerToken: 0.003,
          cacheReadUsdPerToken: 0.01,
        },
      },
    ];
    expect(order(rankCandidates(candidates, 0.9))).toEqual(['cheap-cache', 'cheap-prompt']);
    const ranked = rankCandidates(candidates, 0.9, { requestTokens: 100 });
    expect(order(ranked)).toEqual(['cheap-prompt', 'cheap-cache']);
    expect(ranked[0].estimatedRequestCostUsd).toBeCloseTo(0.04);
    expect(ranked[1].estimatedRequestCostUsd).toBeCloseTo(0.21);
  });

  it('retains the published estimate for unpriced candidates at an actual request size', () => {
    const ranked = rankCandidates(
      [
        { ...rankInput('unpriced', 1, 0.001), estimatedRequestCostUsd: 0.5 },
        {
          ...rankInput('priced', 1, 0.01),
          pricing: {
            promptUsdPerToken: 0.001,
            completionUsdPerToken: 0.003,
            cacheReadUsdPerToken: null,
          },
        },
      ],
      0.9,
      { requestTokens: 100 }
    );
    expect(order(ranked)).toEqual(['priced', 'unpriced']);
    expect(ranked[0].estimatedRequestCostUsd).toBeCloseTo(0.11);
    expect(ranked[1].estimatedRequestCostUsd).toBe(0.5);
  });

  it('retains the published estimate for unpriced candidates when requestTokens is null or omitted', () => {
    const candidates = [
      { ...rankInput('unpriced', 1, 0, 500), estimatedRequestCostUsd: 0.5 },
      rankInput('paid', 1, 0.01, 500),
    ];
    for (const options of [undefined, { requestTokens: null }, { profile: null }]) {
      const ranked = rankCandidates(candidates, 0.9, options);
      expect(order(ranked)).toEqual(['paid', 'unpriced']);
      expect(ranked[1].estimatedRequestCostUsd).toBe(0.5);
    }
    const withProfile = rankCandidates(candidates, 0.9, {
      profile: { uncachedInputTokens: 100, cachedInputTokens: 0 },
    });
    expect(withProfile[1].estimatedRequestCostUsd).toBe(0.5);
  });

  it('ranks unpriced candidates identically for requestTokens and a cold profile', () => {
    const candidates = [
      { ...rankInput('unpriced', 1, 0.001), estimatedRequestCostUsd: 0.5 },
      {
        ...rankInput('priced', 1, 0.01),
        pricing: {
          promptUsdPerToken: 0.001,
          completionUsdPerToken: 0.003,
          cacheReadUsdPerToken: 0.1,
        },
      },
    ];
    for (const requestTokens of [0, 100]) {
      const byTokens = rankCandidates(candidates, 0.9, { requestTokens });
      const byProfile = rankCandidates(candidates, 0.9, {
        profile: { uncachedInputTokens: requestTokens, cachedInputTokens: 0 },
      });
      expect(order(byTokens)).toEqual(order(byProfile));
      expect(byTokens.map(c => c.estimatedRequestCostUsd)).toEqual(
        byProfile.map(c => c.estimatedRequestCostUsd)
      );
    }
  });

  it('keeps a published $0 unpriced estimate free without requestTokens', () => {
    const ranked = rankCandidates(
      [
        rankInput('paid', 1, 0.0001, 500),
        { ...rankInput('unpriced-free', 0.99, 0.5, 20_000), estimatedRequestCostUsd: 0 },
      ],
      0.95
    );
    expect(order(ranked)).toEqual(['unpriced-free', 'paid']);
    expect(ranked[0].estimatedRequestCostUsd).toBe(0);
  });

  it('keeps a $0 candidate free at an actual request size', () => {
    const ranked = rankCandidates(
      [
        rankInput('paid', 1, 0.0001, 500),
        {
          ...rankInput('free', 0.99, 0, 20_000),
          pricing: {
            promptUsdPerToken: 0,
            completionUsdPerToken: 0,
            cacheReadUsdPerToken: 0,
          },
        },
      ],
      0.95,
      { requestTokens: 100_000 }
    );
    expect(order(ranked)).toEqual(['free', 'paid']);
    expect(ranked[0].estimatedRequestCostUsd).toBe(0);
  });

  it('falls back to observed cost without pricing and prompt price without cache pricing', () => {
    const ranked = rankCandidates(
      [
        rankInput('unpriced', 1, 0.01),
        {
          ...rankInput('priced', 1, 0.001),
          pricing: {
            promptUsdPerToken: 0.002,
            completionUsdPerToken: 0.003,
            cacheReadUsdPerToken: null,
          },
        },
      ],
      0.9,
      { profile: { uncachedInputTokens: 20, cachedInputTokens: 80 } }
    );
    expect(order(ranked)).toEqual(['unpriced', 'priced']);
    expect(ranked[0].estimatedRequestCostUsd).toBe(0.01);
    expect(ranked[1].estimatedRequestCostUsd).toBeCloseTo(0.201);
  });

  it('puts the best-value competing candidate first and the rest by accuracy', () => {
    const ranked = rankCandidates(
      [
        rankInput('lower-raw-cost', 0.7, 0.007),
        rankInput('better-value', 0.9, 0.008),
        rankInput('weak', 0.5, 0.001),
      ],
      0.7
    );
    expect(order(ranked)).toEqual(['better-value', 'lower-raw-cost', 'weak']);
    expect(ranked[0].meetsThreshold).toBe(true);
    expect(ranked[2].meetsThreshold).toBe(false);
    expect(ranked[0].p50LatencyMs).toBe(10_000);
  });
  it('prefers a faster candidate over a slightly cheaper slow one', () => {
    const ranked = rankCandidates(
      [rankInput('cheap-slow', 1, 0.0013, 28_000), rankInput('fast', 1, 0.0017, 11_000)],
      0.95
    );
    expect(order(ranked)).toEqual(['fast', 'cheap-slow']);
  });
  it('lets a candidate inside the noise band compete without marking it as meeting the threshold', () => {
    const ranked = rankCandidates(
      [rankInput('meets', 1, 0.006), rankInput('in-band', 0.9, 0.001)],
      0.95
    );
    expect(order(ranked)).toEqual(['in-band', 'meets']);
    expect(ranked[0].meetsThreshold).toBe(false);
    expect(ranked[1].meetsThreshold).toBe(true);
  });
  it('keeps a candidate below the noise band behind every competing candidate', () => {
    const ranked = rankCandidates(
      [rankInput('meets', 1, 0.01), rankInput('below-band', 0.89, 0.0001)],
      0.95
    );
    expect(order(ranked)).toEqual(['meets', 'below-band']);
  });
  it('needs a large value gain before a lower-accuracy candidate wins', () => {
    const ranked = rankCandidates(
      [rankInput('accurate', 1, 0.002), rankInput('in-band-4x-cheaper', 0.9, 0.0005)],
      0.95
    );
    expect(order(ranked)).toEqual(['accurate', 'in-band-4x-cheaper']);
  });
  it('ranks a competing candidate without latency data after those with it', () => {
    const ranked = rankCandidates(
      [rankInput('no-latency', 1, 0.0001, null), rankInput('measured', 1, 0.01)],
      0.95
    );
    expect(order(ranked)).toEqual(['measured', 'no-latency']);
  });
  it('falls back to highest accuracy when nothing competes', () => {
    const ranked = rankCandidates([rankInput('a', 0.5, 1), rankInput('b', 0.6, 5)], 0.9);
    expect(ranked[0].model).toBe('b');
  });

  it('ranks a $0 candidate inside the band before a cheaper-looking paid candidate', () => {
    const ranked = rankCandidates(
      [rankInput('paid-fast-accurate', 1, 0.0001, 500), rankInput('free-slow', 0.95, 0, 20_000)],
      0.95
    );
    expect(order(ranked)).toEqual(['free-slow', 'paid-fast-accurate']);
    expect(ranked[0].estimatedRequestCostUsd).toBe(0);
  });

  it('orders $0 candidates by latency and Wilson accuracy, not by cost', () => {
    const ranked = rankCandidates(
      [
        { ...rankInput('free-thin-fast', 1, 0, 1_000), cases: 1 },
        { ...rankInput('free-proven-slower', 1, 0, 1_500), cases: 500 },
      ],
      0.95
    );
    expect(order(ranked)).toEqual(['free-proven-slower', 'free-thin-fast']);
  });

  it('keeps a $0 candidate without latency behind $0 candidates with it', () => {
    const ranked = rankCandidates(
      [
        rankInput('paid-measured', 1, 0.0001, 500),
        rankInput('free-unmeasured', 1, 0, null),
        rankInput('free-measured', 0.99, 0, 30_000),
      ],
      0.95
    );
    expect(order(ranked)).toEqual(['free-measured', 'free-unmeasured', 'paid-measured']);
  });

  it('keeps a $0 candidate below the band behind every competing candidate', () => {
    const ranked = rankCandidates(
      [rankInput('paid-meets', 1, 0.01, 10_000), rankInput('free-below-band', 0.89, 0, 100)],
      0.95
    );
    expect(order(ranked)).toEqual(['paid-meets', 'free-below-band']);
  });

  it('carries the stale flag through ranking', () => {
    const ranked = rankCandidates(
      [{ ...rankInput('stale-free', 1, 0), stale: true }, rankInput('fresh-paid', 1, 0.001)],
      0.95
    );
    expect(ranked[0].stale).toBe(true);
  });
});

describe('RoutingTableSchema', () => {
  it('preserves sparse complexity mappings and rejects unknown buckets and routes', () => {
    const table = {
      version: 'complexity-fixture',
      generatedAt: new Date(0).toISOString(),
      minAccuracy: 0.7,
      switchCostFactor: 3,
      source: 'benchmark',
      routes: { 'implementation/code_generation': [candidate('m', 1, 1)] },
    };
    const effortByComplexity = {
      'implementation/code_generation': { m: { low: null, high: 'high' } },
    };
    expect(RoutingTableSchema.parse({ ...table, effortByComplexity }).effortByComplexity).toEqual(
      effortByComplexity
    );
    expect(
      CustomRoutingTableSchema.parse({ ...table, effortByComplexity }).effortByComplexity
    ).toEqual(effortByComplexity);
    expect(
      RoutingTableSchema.safeParse({
        ...table,
        effortByComplexity: { 'implementation/code_generation': { m: { impossible: 'high' } } },
      }).success
    ).toBe(false);
    expect(
      RoutingTableSchema.safeParse({
        ...table,
        effortByComplexity: { unknown: { m: { high: 'high' } } },
      }).success
    ).toBe(false);
  });
  it('rejects an empty candidate list for a present route', () => {
    expect(
      RoutingTableSchema.safeParse({
        version: 'v',
        generatedAt: new Date(0).toISOString(),
        minAccuracy: 0.7,
        switchCostFactor: 3,
        source: 'benchmark',
        routes: {
          'implementation/code_generation': [],
          'debugging/bug_fixing': [candidate('m', 1, 1)],
        },
      }).success
    ).toBe(false);
  });

  it('accepts a table that omits a taxonomy route instead of requiring full coverage', () => {
    const parsed = RoutingTableSchema.parse({
      version: 'v',
      generatedAt: new Date(0).toISOString(),
      minAccuracy: 0.7,
      switchCostFactor: 3,
      source: 'benchmark',
      routes: {
        'implementation/code_generation': [candidate('impl', 0.9, 1)],
      },
    });
    expect(Object.keys(parsed.routes)).toEqual(['implementation/code_generation']);
  });

  it('accepts a table routed by classifier taxonomy pair', () => {
    const parsed = RoutingTableSchema.parse({
      version: 'v',
      generatedAt: new Date(0).toISOString(),
      minAccuracy: 0.7,
      switchCostFactor: 3,
      source: 'benchmark',
      routes: {
        'implementation/code_generation': [candidate('impl', 0.9, 1)],
        'debugging/bug_fixing': [candidate('debug', 0.9, 1)],
      },
    });

    expect(parsed.routes['implementation/code_generation']?.[0]?.model).toBe('impl');
    expect(parsed.lowConfidenceThreshold).toBeUndefined();
  });

  it('preserves optional confidence thresholds and validates their range', () => {
    const table = {
      version: 'synthetic-confidence',
      generatedAt: new Date(0).toISOString(),
      minAccuracy: 0.7,
      switchCostFactor: 3,
      source: 'benchmark',
      routes: { 'implementation/code_generation': [candidate('m', 1, 1)] },
    };
    for (const lowConfidenceThreshold of [null, 0, 0.8, 1]) {
      expect(
        RoutingTableSchema.parse({ ...table, lowConfidenceThreshold }).lowConfidenceThreshold
      ).toBe(lowConfidenceThreshold);
    }
    expect(RoutingTableSchema.safeParse({ ...table, lowConfidenceThreshold: -0.1 }).success).toBe(
      false
    );
    expect(RoutingTableSchema.safeParse({ ...table, lowConfidenceThreshold: 1.1 }).success).toBe(
      false
    );
  });

  it('accepts a legacy candidate with reasoningEffort only', () => {
    const parsed = RankedCandidateSchema.parse({
      model: 'm',
      accuracy: 0.9,
      avgCostUsd: 1,
      meetsThreshold: true,
      reasoningEffort: 'high',
    });
    expect(parsed.reasoningEffort).toBe('high');
    expect(parsed.variant).toBeUndefined();
    expect(parsed.cases).toBeUndefined();
  });

  it('accepts a candidate with variant only', () => {
    const parsed = RankedCandidateSchema.parse({
      model: 'm',
      accuracy: 0.9,
      avgCostUsd: 1,
      meetsThreshold: true,
      variant: 'xhigh',
    });
    expect(parsed.variant).toBe('xhigh');
    expect(parsed.reasoningEffort).toBeUndefined();
  });

  it('accepts measured case counts and rejects invalid counts', () => {
    expect(RankedCandidateSchema.parse({ ...candidate('m', 1, 1), cases: 30 }).cases).toBe(30);
    expect(RankedCandidateSchema.parse({ ...candidate('m', 1, 1), cases: null }).cases).toBeNull();
    expect(RankedCandidateSchema.safeParse({ ...candidate('m', 1, 1), cases: -1 }).success).toBe(
      false
    );
    expect(RankedCandidateSchema.safeParse({ ...candidate('m', 1, 1), cases: 1.5 }).success).toBe(
      false
    );
  });

  it('rejects a candidate with both non-null variant and reasoningEffort', () => {
    expect(
      RankedCandidateSchema.safeParse({
        model: 'm',
        accuracy: 0.9,
        avgCostUsd: 1,
        meetsThreshold: true,
        variant: 'xhigh',
        reasoningEffort: 'high',
      }).success
    ).toBe(false);
  });
});

describe('CustomRoutingTableSchema', () => {
  const base = {
    version: 'v',
    generatedAt: new Date(0).toISOString(),
    minAccuracy: 0.7,
    switchCostFactor: 3,
    source: 'benchmark' as const,
  };

  it('accepts a sparse routes record (omitted taxonomy keys)', () => {
    const parsed = CustomRoutingTableSchema.parse({
      ...base,
      routes: {
        'implementation/code_generation': [candidate('impl', 0.9, 1)],
      },
    });
    expect(Object.keys(parsed.routes)).toEqual(['implementation/code_generation']);
  });

  it('rejects unknown route keys', () => {
    expect(
      CustomRoutingTableSchema.safeParse({
        ...base,
        routes: {
          'not-a-real/route': [candidate('m', 1, 1)],
        },
      }).success
    ).toBe(false);
  });
});

describe('consumer routing table replay under taxonomy skew', () => {
  const recognizedModel = candidate('recognized/model', 0.9, 0.01);
  const headFixture = {
    version: 'head-fixture',
    generatedAt: new Date(0).toISOString(),
    minAccuracy: 0.7,
    switchCostFactor: 3,
    bestAccuracySwitchThreshold: 0.05,
    source: 'benchmark' as const,
    routes: {
      'implementation/code_generation': [recognizedModel],
    },
    effortByComplexity: {
      'implementation/code_generation': {
        'recognized/model': { low: null, high: 'high' },
      },
    },
  };
  const skewedFixture = {
    ...headFixture,
    version: 'skewed-fixture',
    routes: {
      ...headFixture.routes,
      'implementation/code_generation': [recognizedModel, candidate('second/model', 0.8, 0.02)],
      'retired_taxonomy/removed_route': [candidate('retired/model', 0.95, 0.001)],
      'added_taxonomy/new_route': [candidate('added/model', 0.95, 0.001)],
    },
    effortByComplexity: {
      ...headFixture.effortByComplexity,
      'implementation/code_generation': {
        'recognized/model': { low: null, high: 'high', extreme: 'max' },
      },
      'retired_taxonomy/removed_route': { 'retired/model': { high: 'high' } },
    },
  };

  it('replays HEAD-published fixtures through N-1 strict readers and strict publishers', () => {
    // N-1 readers and publishers use the closed schema; HEAD must still emit that shape.
    expect(RoutingTableSchema.parse(headFixture)).toEqual(headFixture);
    expect(CustomRoutingTableSchema.parse(headFixture)).toEqual(headFixture);
    expect(
      BenchmarkRoutingTableResponseSchema.parse({ table: headFixture, publishedAt: null })
    ).toMatchObject({ table: headFixture });
    expect(CustomRoutingTableResponseSchema.parse({ table: headFixture })).toMatchObject({
      table: headFixture,
    });
  });

  it('replays skewed fixtures through HEAD readers, dropping unknown keys', () => {
    const parsed = ConsumerRoutingTableSchema.parse(skewedFixture);
    expect(parsed.version).toBe('skewed-fixture');
    expect(Object.keys(parsed.routes)).toEqual(['implementation/code_generation']);
    expect(parsed.routes['implementation/code_generation']).toHaveLength(2);
    expect(parsed.effortByComplexity).toEqual({
      'implementation/code_generation': {
        'recognized/model': { low: null, high: 'high' },
      },
    });
    expect(ConsumerCustomRoutingTableSchema.parse(skewedFixture)).toEqual(parsed);
    expect(
      BenchmarkRoutingTableResponseSchema.parse({ table: skewedFixture, publishedAt: null })
    ).toMatchObject({ table: parsed });
    expect(CustomRoutingTableResponseSchema.parse({ table: skewedFixture })).toMatchObject({
      table: parsed,
    });
  });

  it('drops unknown effort buckets while validating recognized ones', () => {
    expect(
      ConsumerEffortByComplexitySchema.parse({
        'implementation/code_generation': {
          m: { low: null, high: 'high', impossible: 'high' },
        },
        unknown: { m: { high: 'high' } },
      })
    ).toEqual({ 'implementation/code_generation': { m: { low: null, high: 'high' } } });
    expect(
      ConsumerEffortByComplexitySchema.safeParse({
        'implementation/code_generation': { m: { high: '' } },
      }).success
    ).toBe(false);
  });

  it('keeps strict publisher rejection and validates recognized consumer entries', () => {
    expect(RoutingTableSchema.safeParse(skewedFixture).success).toBe(false);
    expect(CustomRoutingTableSchema.safeParse(skewedFixture).success).toBe(false);
    expect(
      ConsumerRoutingTableSchema.safeParse({
        ...skewedFixture,
        routes: { ...skewedFixture.routes, 'implementation/code_generation': [] },
      }).success
    ).toBe(false);
    expect(
      ConsumerRoutingTableSchema.safeParse({
        ...skewedFixture,
        routes: {
          'implementation/code_generation': [
            { ...recognizedModel, variant: 'xhigh', reasoningEffort: 'high' },
          ],
        },
      }).success
    ).toBe(false);
  });
});

describe('EfficientModelPoolSchema', () => {
  it('rejects duplicate models', () => {
    const result = EfficientModelPoolSchema.safeParse([{ model: 'a/b' }, { model: 'a/b' }]);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({
          path: [1],
          message: 'Duplicate pool entry: ["a/b"]',
        })
      );
    }
  });

  it('rejects the same model with different legacy variants', () => {
    expect(
      EfficientModelPoolSchema.safeParse([
        { model: 'a/b', variant: 'xhigh' },
        { model: 'a/b', variant: 'max' },
      ]).success
    ).toBe(false);
  });

  it('rejects zero entries', () => {
    expect(EfficientModelPoolSchema.safeParse([]).success).toBe(false);
  });

  it('rejects more than MAX_POOL_ENTRIES entries', () => {
    const entries = Array.from({ length: MAX_POOL_ENTRIES + 1 }, (_, i) => ({
      model: `model/${i}`,
    }));
    expect(EfficientModelPoolSchema.safeParse(entries).success).toBe(false);
  });

  it('accepts null pool via nullable wrapper (inherit)', () => {
    expect(EfficientModelPoolSchema.nullable().safeParse(null).success).toBe(true);
  });

  it('accepts the maximum of 10 unique entries', () => {
    const entries = Array.from({ length: MAX_POOL_ENTRIES }, (_, i) => ({
      model: `model/${i}`,
    }));
    expect(EfficientModelPoolSchema.safeParse(entries).success).toBe(true);
  });
});

describe('virtual auto-model rejection', () => {
  const virtualModelIds = [
    'kilo-auto/efficient',
    'kilo-auto/custom/foo',
    'kilo-auto/',
    'KILO-AUTO/frontier',
    '  kilo-auto/efficient  ',
  ];

  it.each(virtualModelIds)('rejects %j in PoolEntrySchema on the model field', model => {
    const result = PoolEntrySchema.safeParse({ model });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some(
          issue =>
            issue.path.join('.') === 'model' &&
            issue.message === 'Pool entry must name a concrete model'
        )
      ).toBe(true);
    }
  });

  it.each(virtualModelIds)(
    'keeps %j parseable in BenchmarkPairSchema for stored snapshots and previews',
    model => {
      const result = BenchmarkPairSchema.safeParse({ model, variant: null });

      expect(result.success).toBe(true);
      if (result.success) expect(result.data.model).toBe(model.trim());
    }
  );

  it.each(virtualModelIds)('rejects %j in EfficientModelPoolSchema', model => {
    expect(EfficientModelPoolSchema.safeParse([{ model }]).success).toBe(false);
  });

  it.each(['provider/model', '  provider/model  ', 'kilo-auto-other/model'])(
    'accepts concrete model %j',
    model => {
      expect(PoolEntrySchema.safeParse({ model }).success).toBe(true);
      expect(BenchmarkPairSchema.safeParse({ model, variant: 'max' }).success).toBe(true);
      expect(EfficientModelPoolSchema.safeParse([{ model }]).success).toBe(true);
    }
  );
});

describe('benchmarkPairKey', () => {
  it('distinguishes xhigh, max, and null variants of one model', () => {
    const model = 'provider/model';
    const keys = [
      benchmarkPairKey({ model, variant: 'xhigh' }),
      benchmarkPairKey({ model, variant: 'max' }),
      benchmarkPairKey({ model, variant: null }),
    ];
    expect(new Set(keys).size).toBe(3);
  });
});

describe('routing-table downstream compiler compatibility', () => {
  it('typechecks cleanly under strict downstream compiler flags', () => {
    const packageRoot = fileURLToPath(new URL('..', import.meta.url));
    const filePath = fileURLToPath(new URL('./routing-table.ts', import.meta.url));
    const tsgoBin = path.resolve(
      path.dirname(
        createRequire(import.meta.url).resolve('@typescript/native-preview/package.json')
      ),
      'bin/tsgo'
    );
    const result = spawnSync(
      tsgoBin,
      [
        '--ignoreConfig',
        '--noEmit',
        '--strict',
        '--skipLibCheck',
        '--isolatedModules',
        '--noImplicitReturns',
        '--noFallthroughCasesInSwitch',
        '--noUncheckedIndexedAccess',
        '--noPropertyAccessFromIndexSignature',
        '--module',
        'ESNext',
        '--moduleResolution',
        'bundler',
        '--target',
        'es2022',
        '--lib',
        'esnext,webworker',
        '--types',
        'node',
        filePath,
      ],
      { cwd: packageRoot, encoding: 'utf8' }
    );
    expect({
      status: result.status,
      output: `${result.stdout}${result.stderr}`.trim(),
    }).toEqual({ status: 0, output: '' });
  }, 15_000);
});
