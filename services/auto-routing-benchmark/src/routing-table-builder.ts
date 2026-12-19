import {
  CustomRoutingTableSchema,
  benchmarkPairKey,
  RANKING_POLICY_VERSION,
  rankCandidates,
  RoutingTableSchema,
  TAXONOMY_ROUTE_KEYS,
  ReasoningComplexitySchema,
  type ComplexityLabels,
  type EffortByComplexity,
  type BenchmarkDeciderModel,
  type AutoRouter,
  type CandidatePricing,
  type ProductionTokenProfile,
  type BenchmarkModelSummary,
  type CustomRoutingTable,
  type BenchmarkPair,
  type RoutingTable,
  type TaxonomyRouteKey,
} from '@kilocode/auto-routing-contracts';
import type { BenchmarkModelSummaryWithRun } from './db';
import type { OfflineSweep } from './scoreboard/schema';
import { isGradedSweepResult } from './scoreboard/sweep';

export const MIN_COMPLEXITY_CASES = 6;

type ComplexityModelIndex = {
  first: RoutingTable['routes'][TaxonomyRouteKey][number];
  allowedVariants: Set<string | null>;
};

type ComplexityBucketAccumulator = {
  routeKey: string;
  total: number;
  cases: number;
  scoreSum: number;
  costSum: number;
  costCount: number;
  latencies: number[];
  ttfts: number[];
};

type ComplexitySummary = OfflineSweep['summaries'][number];

function medianMetric(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 0 ? (values[middle - 1] + values[middle]) / 2 : values[middle];
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (!value) {
    value = create();
    map.set(key, value);
  }
  return value;
}

export function buildEffortByComplexity(
  routes: RoutingTable['routes'],
  perCaseResults: OfflineSweep['pairs'],
  labels: ComplexityLabels,
  minAccuracy: number,
  profile: ProductionTokenProfile | null = null,
  accuracyNoiseBand?: number
): EffortByComplexity {
  const routeIndex = new Map<string, Map<string, ComplexityModelIndex>>();
  for (const [route, candidates] of Object.entries(routes)) {
    const models = new Map<string, ComplexityModelIndex>();
    for (const candidate of candidates) {
      let model = models.get(candidate.model);
      if (!model) {
        model = { first: candidate, allowedVariants: new Set() };
        models.set(candidate.model, model);
      }
      model.allowedVariants.add(candidate.variant ?? candidate.reasoningEffort ?? null);
    }
    routeIndex.set(route, models);
  }

  const summariesByBucket = new Map<string, Map<string, Map<string, ComplexitySummary[]>>>();
  const coverageByBucket = new Map<
    string,
    Map<string, Map<string, Map<string | null, Set<string>>>>
  >();

  for (const pair of perCaseResults) {
    let pairGroups: Map<string, Map<string, ComplexityBucketAccumulator>> | undefined;
    for (const result of pair.results) {
      if (result.split !== 'train') continue;
      const bucket = labels[result.caseId];
      if (!bucket) continue;
      if (!routeIndex.get(result.routeKey)?.has(pair.model)) continue;

      let routesAcc = pairGroups?.get(bucket);
      if (!routesAcc) {
        routesAcc = new Map();
        (pairGroups ??= new Map()).set(bucket, routesAcc);
      }
      let acc = routesAcc.get(result.routeKey);
      if (!acc) {
        acc = {
          routeKey: result.routeKey,
          total: 0,
          cases: 0,
          scoreSum: 0,
          costSum: 0,
          costCount: 0,
          latencies: [],
          ttfts: [],
        };
        routesAcc.set(result.routeKey, acc);
      }
      acc.total++;
      if (isGradedSweepResult(result)) {
        acc.cases++;
        acc.scoreSum += result.score;
        if (result.costUsd !== null) {
          acc.costSum += result.costUsd;
          acc.costCount++;
        }
        acc.latencies.push(result.latencyMs);
        if (result.ttftMs != null) acc.ttfts.push(result.ttftMs);

        const routeCoverage = getOrCreate(
          coverageByBucket,
          bucket,
          () => new Map<string, Map<string, Map<string | null, Set<string>>>>()
        );
        const modelCoverage = getOrCreate(
          routeCoverage,
          result.routeKey,
          () => new Map<string, Map<string | null, Set<string>>>()
        );
        const variantCoverage = getOrCreate(
          modelCoverage,
          pair.model,
          () => new Map<string | null, Set<string>>()
        );
        getOrCreate(variantCoverage, pair.variant, () => new Set<string>()).add(result.caseId);
      }
    }
    if (!pairGroups) continue;
    for (const [bucket, routesAcc] of pairGroups) {
      for (const acc of routesAcc.values()) {
        const summary: ComplexitySummary = {
          model: pair.model,
          variant: pair.variant,
          routeKey: acc.routeKey,
          split: 'train',
          accuracy: acc.cases > 0 ? acc.scoreSum / acc.cases : null,
          cases: acc.cases,
          errors: acc.total - acc.cases,
          avgCostUsd: acc.costCount > 0 ? acc.costSum / acc.costCount : null,
          p50LatencyMs: medianMetric(acc.latencies),
          p50TtftMs: medianMetric(acc.ttfts),
        };
        const routeSummaries = getOrCreate(
          getOrCreate(
            summariesByBucket,
            bucket,
            () => new Map<string, Map<string, ComplexitySummary[]>>()
          ),
          acc.routeKey,
          () => new Map<string, ComplexitySummary[]>()
        );
        getOrCreate(routeSummaries, pair.model, (): ComplexitySummary[] => []).push(summary);
      }
    }
  }

  const mapping: EffortByComplexity = {};
  for (const bucket of ReasoningComplexitySchema.options) {
    const bucketSummaries = summariesByBucket.get(bucket);
    const bucketCoverage = coverageByBucket.get(bucket);
    for (const [route, candidates] of Object.entries(routes)) {
      const routeMapping = (mapping[route] ??= {});
      const routeModels = routeIndex.get(route);
      for (const candidate of candidates) {
        if (routeMapping[candidate.model]?.[bucket] !== undefined) continue;
        const modelIndex = routeModels?.get(candidate.model);
        if (!modelIndex) continue;
        const modelCoverage = bucketCoverage?.get(route)?.get(candidate.model);
        const measured = (bucketSummaries?.get(route)?.get(candidate.model) ?? []).filter(
          (summary): summary is ComplexitySummary & { accuracy: number; avgCostUsd: number } =>
            summary.accuracy !== null &&
            summary.avgCostUsd !== null &&
            summary.cases >= MIN_COMPLEXITY_CASES &&
            (modelCoverage?.get(summary.variant)?.size ?? 0) >= MIN_COMPLEXITY_CASES &&
            modelIndex.allowedVariants.has(summary.variant)
        );
        const ranked = rankCandidates(
          measured.map(summary => ({ ...summary, pricing: candidate.pricing })),
          minAccuracy,
          { profile, accuracyNoiseBand }
        );
        (routeMapping[candidate.model] ??= {})[bucket] = ranked[0]
          ? (ranked[0].variant ?? null)
          : (modelIndex.first.variant ?? modelIndex.first.reasoningEffort ?? null);
      }
    }
  }
  return mapping;
}

type AccuracySample = { model: string; variant: string | null; accuracy: number; cases: number };
type PooledPair = { correct: number; cases: number; uniformAccuracy: number | null };

/**
 * Pools each (model, variant) pair's route accuracy toward that pair's
 * case-weighted accuracy over every scored route (`priorSamples` when supplied,
 * otherwise `routes`):
 * `routeAccuracy + (k / (routeCases + k)) * (pooledAccuracy - routeAccuracy)`.
 * A few lucky cases on one route then cannot outrank a pair that is accurate
 * across routes. The estimate replaces `accuracy`, so ranking, thresholds,
 * sticky routing and decide's re-ranking all read the same value persisted in
 * D1. k = 0 returns the candidates as given.
 */
export function shrinkRouteAccuracy<T extends AccuracySample>(
  routes: readonly (readonly T[])[],
  k: number,
  priorSamples?: readonly AccuracySample[]
): T[][] {
  if (k === 0) return routes.map(candidates => [...candidates]);
  const pooled = new Map<string, PooledPair>();
  for (const sample of priorSamples ?? routes.flat()) {
    if (sample.cases <= 0) continue;
    const key = benchmarkPairKey(sample);
    const pair = pooled.get(key);
    if (!pair) {
      pooled.set(key, {
        correct: sample.accuracy * sample.cases,
        cases: sample.cases,
        uniformAccuracy: sample.accuracy,
      });
    } else {
      pair.correct += sample.accuracy * sample.cases;
      pair.cases += sample.cases;
      if (pair.uniformAccuracy !== sample.accuracy) pair.uniformAccuracy = null;
    }
  }
  return routes.map(candidates =>
    candidates.map(candidate => {
      const pair = pooled.get(benchmarkPairKey(candidate));
      if (!pair || pair.cases === 0) return candidate;
      const pooledAccuracy = pair.uniformAccuracy ?? pair.correct / pair.cases;
      const weight = k / (candidate.cases + k);
      const accuracy =
        candidate.accuracy === pooledAccuracy
          ? candidate.accuracy
          : candidate.accuracy + weight * (pooledAccuracy - candidate.accuracy);
      return {
        ...candidate,
        accuracy,
      };
    })
  );
}

// Builds the full platform routing table from per-(model, taxonomy-route)
// decider summaries. Models with zero graded cases in a route are excluded from
// that route, as are models with no cost signal at all (avgCostUsd null means
// every case failed to report cost; ranking such a model as cheapest would hand
// it the route). Throws when any route ends up empty so the caller keeps the
// previous published table.
export function buildRoutingTable(params: {
  /** Table identity. Derived from the contributing registry rows, not one run. */
  version: string;
  generatedAt: string;
  minAccuracy: number;
  accuracyNoiseBand?: number;
  // Strength of pooling route accuracy toward the pair's accuracy over all
  // routes (see shrinkRouteAccuracy). Absent or 0 ranks measured accuracy.
  accuracyShrinkK?: number;
  switchCostFactor: number;
  bestAccuracySwitchThreshold: number;
  productionTokenProfile?: ProductionTokenProfile | null;
  switchHorizonTurns?: number | null;
  lowConfidenceThreshold?: number | null;
  prices?: ReadonlyMap<string, CandidatePricing | null>;
  deciderModels: BenchmarkDeciderModel[];
  summaries: BenchmarkModelSummary[];
  perCaseResults?: OfflineSweep['pairs'];
  complexityLabels?: ComplexityLabels;
  /**
   * Candidates a route serves when this build ranks none of its own, so a held route keeps
   * the live table's entries instead of emptying (src/probe/eligibility.ts).
   */
  fallbackRoutes?: Partial<Record<TaxonomyRouteKey, RoutingTable['routes'][TaxonomyRouteKey]>>;
  /**
   * Effort-by-complexity mappings a held route keeps from the live table when
   * this build ranks no candidates of its own and serves `fallbackRoutes`.
   */
  fallbackEffortByComplexity?: Partial<Record<TaxonomyRouteKey, EffortByComplexity[string]>>;
}): RoutingTable {
  const {
    version,
    generatedAt,
    minAccuracy,
    switchCostFactor,
    bestAccuracySwitchThreshold,
    deciderModels,
    summaries,
  } = params;
  // Bind every summary to its exact measured pair; never transfer alias scores.
  const snapshotVariant = (m: BenchmarkDeciderModel): string | null =>
    m.variant !== undefined ? (m.variant ?? null) : (m.reasoningEffort ?? null);

  const findSnapshot = (
    model: string,
    variant: string | null | undefined
  ): BenchmarkDeciderModel => {
    const appVariant = variant ?? null;
    const exact = deciderModels.find(m => m.id === model && snapshotVariant(m) === appVariant);
    if (exact) return exact;
    throw new Error(`no snapshot row for model ${model} variant ${JSON.stringify(appVariant)}`);
  };

  const taxonomyRoutes = new Set<string>(TAXONOMY_ROUTE_KEYS);
  // Accumulate each pair's all-route prior from all scored routes (cases > 0),
  // including unpriced ones, before filtering out avgCostUsd === null for ranking.
  const priorSamples: AccuracySample[] = summaries
    .filter(s => s.cases > 0 && taxonomyRoutes.has(s.routeKey))
    .map(s => ({
      model: s.model,
      variant: s.variant ?? null,
      accuracy: s.accuracy,
      cases: s.cases,
    }));
  const measuredByRoute = TAXONOMY_ROUTE_KEYS.map(routeKey =>
    summaries
      .filter(s => s.routeKey === routeKey && s.cases > 0 && s.avgCostUsd !== null)
      .map(s => {
        const cfg = findSnapshot(s.model, s.variant);
        const variant = snapshotVariant(cfg);
        return {
          model: s.model,
          accuracy: s.accuracy,
          cases: s.cases,
          avgCostUsd: s.avgCostUsd ?? 0,
          p50LatencyMs: s.p50LatencyMs,
          p50TtftMs: s.p50TtftMs,
          variant,
          pricing: params.prices?.get(s.model) ?? null,
        };
      })
  );
  const accuracyShrinkK = params.accuracyShrinkK ?? 0;
  const heldRoutes = new Set<TaxonomyRouteKey>();
  const rankRoutes = (byRoute: readonly Parameters<typeof rankCandidates>[0][]) =>
    Object.fromEntries(
      TAXONOMY_ROUTE_KEYS.map((routeKey, index) => {
        const ranked = rankCandidates(byRoute[index] ?? [], minAccuracy, {
          profile: params.productionTokenProfile ?? null,
          accuracyNoiseBand: params.accuracyNoiseBand,
        });
        const fallback = params.fallbackRoutes?.[routeKey];
        if (ranked.length === 0 && fallback) {
          // Held routes keep the live table's published candidates until fresh
          // summaries are eligible (raw summaries are absent for a held route).
          heldRoutes.add(routeKey);
          return [routeKey, fallback] as const;
        }
        return [routeKey, ranked] as const;
      })
    );
  const routes = rankRoutes(shrinkRouteAccuracy(measuredByRoute, accuracyShrinkK, priorSamples));
  let effortByComplexity: EffortByComplexity | undefined;
  if (params.perCaseResults && params.complexityLabels) {
    effortByComplexity = buildEffortByComplexity(
      routes,
      params.perCaseResults,
      params.complexityLabels,
      minAccuracy,
      params.productionTokenProfile ?? null,
      params.accuracyNoiseBand
    );
    for (const routeKey of heldRoutes) {
      const fallbackEffort = params.fallbackEffortByComplexity?.[routeKey];
      if (fallbackEffort) effortByComplexity[routeKey] = fallbackEffort;
    }
  }

  const table: RoutingTable = {
    version,
    generatedAt,
    minAccuracy,
    accuracyNoiseBand: params.accuracyNoiseBand ?? 0.05,
    switchCostFactor,
    bestAccuracySwitchThreshold,
    productionTokenProfile: params.productionTokenProfile ?? null,
    switchHorizonTurns: params.switchHorizonTurns ?? null,
    lowConfidenceThreshold: params.lowConfidenceThreshold ?? null,
    source: 'benchmark',
    routes,
    ...(effortByComplexity ? { effortByComplexity } : {}),
  };

  // RoutingTableSchema enforces .min(1) on each route array; throws ZodError
  // when a route is empty — caller logs and skips publish, keeping the previous
  // live table intact.
  return RoutingTableSchema.parse(table);
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Deterministic version id for a table assembled from the registry: a hash of
 * the contributing (runId, model, variant) triples and the ranking policy, so
 * identical assembly inputs produce the same id and cache-hit. Used by both the
 * platform table and each owner's sparse custom table.
 */
export function computeRegistryRoutingTableVersion(
  contributors: readonly { runId: string; model: string; variant: string | null }[],
  // The knobs are part of the table's identity, not just its metadata:
  // `rankCandidates` drops candidates below `minAccuracy`, and the other two
  // steer the router at serve time. Leaving them out lets a threshold-only
  // config save rebuild an identically versioned table, which the publisher
  // then skips — the live table would keep the old thresholds until some new
  // measurement happened to change the ready set.
  knobs: {
    router?: AutoRouter;
    engineIdentity?: string;
    accuracyNoiseBand?: number;
    accuracyShrinkK?: number;
    frontierMinAccuracyDelta?: number;
    minAccuracy: number;
    switchCostFactor: number;
    bestAccuracySwitchThreshold: number;
    productionTokenProfile?: ProductionTokenProfile | null;
    switchHorizonTurns?: number | null;
    lowConfidenceThreshold?: number | null;
    prices?: ReadonlyMap<string, CandidatePricing | null>;
    summaries?: readonly BenchmarkModelSummary[];
    effortByComplexity?: EffortByComplexity;
  }
): string {
  const parts = [...contributors].map(c => `${c.runId}\0${c.model}\0${c.variant ?? ''}`).sort();
  // Read the knobs positionally: hashing the object would make the version
  // depend on the caller's key order.
  return `${knobs.router === 'frontier' ? 'frontier-' : ''}registry-${fnv1aHex(
    JSON.stringify({
      parts,
      router: knobs.router ?? 'efficient',
      engineIdentity: knobs.engineIdentity ?? null,
      accuracyNoiseBand: knobs.accuracyNoiseBand ?? 0.05,
      frontierMinAccuracyDelta: knobs.frontierMinAccuracyDelta ?? 0,
      knobs: [knobs.minAccuracy, knobs.switchCostFactor, knobs.bestAccuracySwitchThreshold],
      profile: knobs.productionTokenProfile
        ? [
            knobs.productionTokenProfile.uncachedInputTokens,
            knobs.productionTokenProfile.cachedInputTokens,
          ]
        : null,
      horizon: knobs.switchHorizonTurns ?? null,
      lowConfidenceThreshold: knobs.lowConfidenceThreshold ?? null,
      effortByComplexity: Object.entries(knobs.effortByComplexity ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([route, models]) => [
          route,
          Object.entries(models)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([model, buckets]) => [
              model,
              ReasoningComplexitySchema.options.map(bucket => ({
                bucket,
                variant: buckets[bucket],
              })),
            ]),
        ]),
      ttfts: (knobs.summaries ?? [])
        .map(summary => [
          summary.model,
          summary.variant ?? null,
          summary.routeKey,
          summary.p50TtftMs ?? null,
        ])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      prices: [...new Set(contributors.map(c => c.model))].sort().map(model => {
        const pricing = knobs.prices?.get(model);
        return [
          model,
          pricing
            ? [
                pricing.promptUsdPerToken,
                pricing.completionUsdPerToken,
                pricing.cacheReadUsdPerToken,
              ]
            : null,
        ];
      }),
      // A ranking change reorders tables built from unchanged measurements.
      policy: RANKING_POLICY_VERSION,
      // Only a pooling table hashes k, so every k = 0 version stays as it was.
      ...((knobs.accuracyShrinkK ?? 0) > 0 ? { accuracyShrinkK: knobs.accuracyShrinkK } : {}),
    })
  )}`;
}

/**
 * Keep only summaries that belong to a ready entry's own measuring run: exact
 * (model, variant) AND run_id must match, so measurements never leak across
 * runs. Shared by the platform table and every owner's sparse custom table —
 * both read the same registry.
 */
export function filterSummariesByProvenance(
  readyEntries: readonly { entry: BenchmarkPair; runId: string }[],
  summaries: readonly BenchmarkModelSummaryWithRun[]
): BenchmarkModelSummaryWithRun[] {
  const provenanceByPair = new Map(
    readyEntries.map(r => [benchmarkPairKey(r.entry), r.runId] as const)
  );
  return summaries.filter(summary => {
    const pairKey = benchmarkPairKey({ model: summary.model, variant: summary.variant ?? null });
    return provenanceByPair.get(pairKey) === summary.runId;
  });
}

/**
 * Re-establish the order the deployed table published: the `model_summaries`
 * primary key `(run_id, model, variant, route_key)`, which is the order an
 * unqualified scan returned. The ranker is stable, so tied candidates keep
 * whatever row order reaches it; without this a caller's order decides routes.
 */
function canonicalSummaryOrder(
  summaries: readonly BenchmarkModelSummaryWithRun[]
): BenchmarkModelSummaryWithRun[] {
  return summaries
    .map(summary => ({
      summary,
      key: `${summary.runId}\u0000${summary.model}\u0000${summary.variant ?? ''}\u0000${summary.routeKey}`,
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(entry => entry.summary);
}

/**
 * Order case results as the deployed projection emitted them.
 *
 * The deployed assembly handed `buildEffortByComplexity` the case rows in entry-resolution order:
 * each pool entry contributed its catalog's variant list in declaration order, and the reader
 * returned one pair per measured row. A tied variant pair therefore resolved to the variant the
 * catalog declared first, which is not the same as the variant name that sorts first. Sorting by
 * identity alone would silently change `effortByComplexity` for a pool whose served candidates
 * never moved, so pairs follow `order` — the caller's resolved pair sequence — and case ids and
 * repetitions within a pair follow `case_results` primary-key order.
 *
 * `order` is a property of the resolved entries, not of the caller's array: a pair it does not
 * name sorts after the named ones by its own key, so no input ordering can decide a tie.
 */
function canonicalCaseOrder(
  pairs: OfflineSweep['pairs'],
  order?: readonly BenchmarkPair[]
): OfflineSweep['pairs'] {
  const position = new Map<string, number>();
  for (const pair of order ?? []) {
    const key = benchmarkPairKey(pair);
    if (!position.has(key)) position.set(key, position.size);
  }
  const last = Number.MAX_SAFE_INTEGER;
  return pairs
    .map((pair, index) => {
      const key = benchmarkPairKey(pair);
      return { pair, index, key, rank: position.get(key) ?? last };
    })
    .sort((a, b) =>
      a.rank !== b.rank
        ? a.rank - b.rank
        : a.key !== b.key
          ? a.key < b.key
            ? -1
            : 1
          : a.index - b.index
    )
    .map(({ pair }) => ({
      ...pair,
      results: [...pair.results].sort((a, b) =>
        a.caseId !== b.caseId ? (a.caseId < b.caseId ? -1 : 1) : a.rep - b.rep
      ),
    }));
}

/**
 * Assemble a SPARSE custom routing table for the requested ready Pool entries
 * only. Uses per-route summaries from each profile's provenance run only —
 * exact (model, variant) AND run_id must match; no cross-run leakage. Omits
 * route keys with no graded candidates; returns null when no requested entry
 * contributes. Candidates carry exact `variant` (never reasoningEffort), and
 * `stale: true` when their entry was measured under an older engine identity.
 */
export function buildCustomRoutingTable(params: {
  generatedAt: string;
  router?: AutoRouter;
  engineIdentity?: string;
  minAccuracy: number;
  accuracyNoiseBand?: number;
  frontierMinAccuracyDelta?: number;
  switchCostFactor: number;
  bestAccuracySwitchThreshold: number;
  productionTokenProfile?: ProductionTokenProfile | null;
  switchHorizonTurns?: number | null;
  lowConfidenceThreshold?: number | null;
  prices?: ReadonlyMap<string, CandidatePricing | null>;
  perCaseResults?: OfflineSweep['pairs'];
  /**
   * The measured pairs in entry-resolution order, which is what the deployed assembly fed the
   * effort builder. Ties between variants of one model resolve to the first pair here, so this
   * sequence — not the case-array order and not variant-name order — decides `effortByComplexity`.
   */
  casePairOrder?: readonly BenchmarkPair[];
  complexityLabels?: ComplexityLabels;
  /** Ready profiles with provenance run ids. */
  readyEntries: readonly {
    entry: BenchmarkPair;
    runId: string;
    stale?: boolean;
  }[];
  /**
   * Summaries from provenance runs, each carrying its measuring `runId`.
   * Assembly selects only rows whose pair AND runId match the ready entry.
   */
  summaries: readonly BenchmarkModelSummaryWithRun[];
}): CustomRoutingTable | null {
  const {
    generatedAt,
    minAccuracy,
    switchCostFactor,
    bestAccuracySwitchThreshold,
    readyEntries,
    summaries,
  } = params;

  if (readyEntries.length === 0) return null;

  const filtered = canonicalSummaryOrder(filterSummariesByProvenance(readyEntries, summaries));
  const stalePairs = new Set(readyEntries.filter(r => r.stale).map(r => benchmarkPairKey(r.entry)));

  const routes: CustomRoutingTable['routes'] = {};
  for (const routeKey of TAXONOMY_ROUTE_KEYS) {
    const candidates = rankCandidates(
      filtered
        .filter(s => s.routeKey === routeKey && s.cases > 0 && s.avgCostUsd !== null)
        .map(s => ({
          model: s.model,
          accuracy: s.accuracy,
          cases: s.cases,
          avgCostUsd: s.avgCostUsd ?? 0,
          p50LatencyMs: s.p50LatencyMs,
          p50TtftMs: s.p50TtftMs,
          pricing: params.prices?.get(s.model) ?? null,
          // Exact-pair identity only — never emit reasoningEffort on custom tables.
          variant: s.variant ?? null,
          ...(stalePairs.has(benchmarkPairKey({ model: s.model, variant: s.variant ?? null }))
            ? { stale: true }
            : {}),
        })),
      minAccuracy,
      {
        profile: params.productionTokenProfile ?? null,
        accuracyNoiseBand: params.accuracyNoiseBand,
      }
    );
    if (candidates.length > 0) {
      routes[routeKey] = candidates;
    }
  }

  if (Object.keys(routes).length === 0) return null;
  const effortByComplexity =
    params.perCaseResults && params.complexityLabels
      ? buildEffortByComplexity(
          routes,
          canonicalCaseOrder(params.perCaseResults, params.casePairOrder),
          params.complexityLabels,
          minAccuracy,
          params.productionTokenProfile ?? null,
          params.accuracyNoiseBand
        )
      : undefined;

  const version = computeRegistryRoutingTableVersion(
    readyEntries.map(r => ({
      runId: r.runId,
      model: r.entry.model,
      variant: r.entry.variant,
    })),
    {
      router: params.router,
      engineIdentity: params.engineIdentity,
      minAccuracy,
      accuracyNoiseBand: params.accuracyNoiseBand,
      frontierMinAccuracyDelta: params.frontierMinAccuracyDelta,
      switchCostFactor,
      bestAccuracySwitchThreshold,
      productionTokenProfile: params.productionTokenProfile,
      switchHorizonTurns: params.switchHorizonTurns,
      lowConfidenceThreshold: params.lowConfidenceThreshold,
      prices: params.prices,
      summaries: filtered,
      effortByComplexity,
    }
  );

  const table: CustomRoutingTable = {
    version,
    generatedAt,
    minAccuracy,
    accuracyNoiseBand: params.accuracyNoiseBand ?? 0.05,
    switchCostFactor,
    bestAccuracySwitchThreshold,
    productionTokenProfile: params.productionTokenProfile ?? null,
    switchHorizonTurns: params.switchHorizonTurns ?? null,
    lowConfidenceThreshold: params.lowConfidenceThreshold ?? null,
    source: 'benchmark',
    routes,
    ...(effortByComplexity ? { effortByComplexity } : {}),
  };

  return CustomRoutingTableSchema.parse(table);
}
