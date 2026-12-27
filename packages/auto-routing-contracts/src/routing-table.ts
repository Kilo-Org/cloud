import * as z from 'zod';
import {
  ReasoningComplexitySchema,
  ReasoningEffortSchema,
  VariantSchema,
  refineVariantExclusivity,
} from './reasoning';
import { TaxonomyRouteKeySchema } from './taxonomy';
import { DEFAULT_AUTO_ROUTER, type AutoRouter } from './router';
import { addDuplicateKeyIssues } from './duplicate-keys';
import { isVirtualAutoModelId } from './virtual-auto-model';
import {
  POLICY_SETTINGS,
  POLICY_SETTING_VALUE_DEFAULTS,
  POLICY_SETTING_VALUE_SCHEMAS,
  SWITCH_COST_FACTOR_MIN,
} from './policy-settings';
import {
  ProductionTokenProfileSchema,
  type ProductionTokenProfile,
} from './production-token-profile';

export {
  ProductionTokenProfileSchema,
  type ProductionTokenProfile,
} from './production-token-profile';

/** Maximum models in one benchmark profile registration request. */
export const MAX_POOL_ENTRIES = 10;

const BenchmarkModelIdSchema = z.string().trim().min(1);

export const PoolEntrySchema = z.object({
  model: BenchmarkModelIdSchema.refine(
    model => !isVirtualAutoModelId(model),
    'Pool entry must name a concrete model'
  ),
});
export type PoolEntry = z.infer<typeof PoolEntrySchema>;

export const BenchmarkPairSchema = z.object({
  model: BenchmarkModelIdSchema,
  // Canonical catalog variant key, shared with every other variant field in the package.
  variant: VariantSchema,
});
export type BenchmarkPair = z.infer<typeof BenchmarkPairSchema>;

export function poolEntryKey(entry: PoolEntry): string {
  return JSON.stringify([entry.model]);
}

export function benchmarkPairKey(entry: BenchmarkPair): string {
  return JSON.stringify([entry.model, entry.variant]);
}

/** The unique models of one benchmark profile registration request. */
export const EfficientModelPoolSchema = z
  .array(PoolEntrySchema)
  .min(1)
  .max(MAX_POOL_ENTRIES)
  .superRefine((entries, ctx) => {
    addDuplicateKeyIssues(entries, ctx, poolEntryKey, {
      message: key => `Duplicate pool entry: ${key}`,
    });
  });
export type EfficientModelPool = z.infer<typeof EfficientModelPoolSchema>;

export const CandidatePricingSchema = z.object({
  promptUsdPerToken: z.number().nonnegative(),
  completionUsdPerToken: z.number().nonnegative(),
  cacheReadUsdPerToken: z.number().nonnegative().nullable(),
});
export type CandidatePricing = z.infer<typeof CandidatePricingSchema>;

/** A cached input token is charged the cache-read rate when the entry publishes one, the prompt rate otherwise. */
function cacheInputUsdPerToken(pricing: CandidatePricing): number {
  return pricing.cacheReadUsdPerToken ?? pricing.promptUsdPerToken;
}

export function estimateRequestCostUsd(
  candidate: { avgCostUsd: number; pricing?: CandidatePricing | null | undefined },
  profile: ProductionTokenProfile | null
): number {
  if (profile === null || candidate.pricing == null) return candidate.avgCostUsd;
  return (
    candidate.avgCostUsd +
    profile.uncachedInputTokens * candidate.pricing.promptUsdPerToken +
    profile.cachedInputTokens * cacheInputUsdPerToken(candidate.pricing)
  );
}

type RequestCostCandidate = {
  avgCostUsd: number;
  pricing?: CandidatePricing | null | undefined;
  estimatedRequestCostUsd?: number | null | undefined;
};

/**
 * Request cost for ranking, in the order the `requestTokens` doc states: a priced
 * candidate is charged cold input at the measured prompt size, an unpriced one keeps
 * its published estimate, and everything else falls back to profile pricing.
 */
function resolveRequestCostUsd(
  candidate: RequestCostCandidate,
  requestTokens: number | null,
  profile: ProductionTokenProfile | null
): number {
  if (candidate.pricing != null) {
    if (requestTokens !== null) {
      return estimateRequestCostUsd(candidate, {
        uncachedInputTokens: requestTokens,
        cachedInputTokens: 0,
      });
    }
    return estimateRequestCostUsd(candidate, profile);
  }
  return candidate.estimatedRequestCostUsd ?? estimateRequestCostUsd(candidate, profile);
}

// Industry-standard blended price weighting (3 input : 1 output) for summaries without tokens.
const BLENDED_INPUT_WEIGHT = 3;
const BLENDED_OUTPUT_WEIGHT = 1;

function blendedUsdPerToken(pricing: CandidatePricing): number {
  return (
    (BLENDED_INPUT_WEIGHT * pricing.promptUsdPerToken +
      BLENDED_OUTPUT_WEIGHT * pricing.completionUsdPerToken) /
    (BLENDED_INPUT_WEIGHT + BLENDED_OUTPUT_WEIGHT)
  );
}

export type LinkedCostSummary = {
  avgCostUsd: number | null;
  /** Mean input tokens outside the cached-read subset, including cache writes. */
  avgInputTokens?: number | null;
  /** Mean cached-read subset of input, priced at the cache-read rate. */
  avgCachedInputTokens?: number | null;
  avgOutputTokens?: number | null;
  avgReasoningTokens?: number | null;
};

/**
 * Mean cost per case of a platform measurement at the owner's prices (ADR 0005 linked entries).
 * Null owner pricing is $0. Summaries with token means are repriced exactly; older summaries
 * scale the measured cost by the blended price ratio. Null when the cost cannot be derived, which
 * keeps the pair out of ranking rather than ranking it at a guessed price.
 */
export function linkedAvgCostUsd(
  summary: LinkedCostSummary,
  ownerPricing: CandidatePricing | null,
  platformPricing: CandidatePricing | null
): number | null {
  if (ownerPricing === null) return 0;
  const { avgInputTokens, avgCachedInputTokens, avgOutputTokens, avgReasoningTokens } = summary;
  if (
    avgInputTokens != null &&
    avgCachedInputTokens != null &&
    avgOutputTokens != null &&
    avgReasoningTokens != null
  ) {
    return (
      avgInputTokens * ownerPricing.promptUsdPerToken +
      avgCachedInputTokens * cacheInputUsdPerToken(ownerPricing) +
      (avgOutputTokens + avgReasoningTokens) * ownerPricing.completionUsdPerToken
    );
  }
  if (summary.avgCostUsd === null || platformPricing === null) return null;
  const platformBlended = blendedUsdPerToken(platformPricing);
  if (platformBlended <= 0) return null;
  return summary.avgCostUsd * (blendedUsdPerToken(ownerPricing) / platformBlended);
}
/**
 * Ranked candidate. Variant precedence: {@link refineVariantExclusivity}.
 */
export const RankedCandidateSchema = z
  .object({
    model: z.string().trim().min(1),
    // Benchmark accuracy in [0, 1] for this taxonomy route.
    accuracy: z.number().min(0).max(1),
    cases: z.number().int().nonnegative().nullable().optional(),
    // Average observed OpenRouter cost per benchmark case, in USD credits.
    avgCostUsd: z.number().nonnegative(),
    meetsThreshold: z.boolean(),
    pricing: CandidatePricingSchema.nullable().optional(),
    estimatedRequestCostUsd: z.number().nonnegative().nullable().optional(),
    p50TtftMs: z.number().nonnegative().nullable().optional(),
    p50LatencyMs: z.number().nonnegative().nullable().optional(),
    // Canonical catalog variant key the model was benchmarked with.
    // Optional so tables published before this field existed stay valid.
    variant: VariantSchema.optional(),
    // Legacy effort the model was benchmarked with; retained for rolling
    // deploy reads of old published tables. Prefer `variant` when present.
    reasoningEffort: ReasoningEffortSchema.nullable().optional(),
    // True when the measurement behind this candidate is from an older engine
    // identity than the table's. Custom routers only (ADR 0005).
    stale: z.boolean().optional(),
  })
  .superRefine((candidate, ctx) => refineVariantExclusivity(candidate, ctx, 'Candidate'));
export type RankedCandidate = z.infer<typeof RankedCandidateSchema>;

export { ReasoningComplexitySchema, type ReasoningComplexity } from './reasoning';
export const ComplexityLabelsSchema = z.record(z.string().min(1), ReasoningComplexitySchema);
export type ComplexityLabels = z.infer<typeof ComplexityLabelsSchema>;

export const EffortByComplexitySchema = z
  .record(
    z.string(),
    z.record(
      z.string().trim().min(1),
      z.partialRecord(ReasoningComplexitySchema, z.string().trim().min(1).nullable())
    )
  )
  .superRefine((routes, ctx) => {
    refineTaxonomyRouteKeys(routes, ctx);
  });
export type EffortByComplexity = z.infer<typeof EffortByComplexitySchema>;

const routingTableFields = {
  // Deterministic content hash of assembly contributors and policy knobs.
  version: z.string().min(1),
  generatedAt: z.string().min(1),
  minAccuracy: POLICY_SETTING_VALUE_SCHEMAS.minAccuracy,
  accuracyNoiseBand: POLICY_SETTING_VALUE_SCHEMAS.accuracyNoiseBand.optional(),
  // Keep a session's incumbent model unless the fresh pick is cheaper by
  // more than this factor.
  // A published table accepts any factor at or above the policy minimum: the
  // upper bound is an input limit, and a stored table must keep parsing.
  switchCostFactor: z.number().min(SWITCH_COST_FACTOR_MIN),
  // In best-accuracy mode, keep a threshold-meeting incumbent unless the
  // fresh pick improves accuracy by more than this absolute delta.
  bestAccuracySwitchThreshold: POLICY_SETTING_VALUE_SCHEMAS.bestAccuracySwitchThreshold.default(
    POLICY_SETTINGS.bestAccuracySwitchThreshold.fixed
  ),
  productionTokenProfile: ProductionTokenProfileSchema.nullable().optional(),
  effortByComplexity: EffortByComplexitySchema.optional(),
  switchHorizonTurns: POLICY_SETTING_VALUE_SCHEMAS.switchHorizonTurns.nullable().optional(),
  lowConfidenceThreshold: POLICY_SETTING_VALUE_SCHEMAS.lowConfidenceThreshold.nullable().optional(),
  source: z.enum(['benchmark']),
} as const;

function refineTaxonomyRouteKeys(routes: Record<string, unknown>, ctx: z.RefinementCtx): void {
  for (const key of Object.keys(routes)) {
    if (!TaxonomyRouteKeySchema.safeParse(key).success) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `Unknown taxonomy route ${key}`,
      });
    }
  }
}

const routingTableRoutesSchema = z
  .record(z.string(), z.array(RankedCandidateSchema).min(1))
  .superRefine((routes, ctx) => {
    refineTaxonomyRouteKeys(routes, ctx);
  });

const routingTableShape = {
  ...routingTableFields,
  routes: routingTableRoutesSchema,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripUnknownTaxonomyRoutes(record: unknown): unknown {
  if (!isPlainRecord(record)) return record;
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => TaxonomyRouteKeySchema.safeParse(key).success)
  );
}

function stripUnknownEffortByComplexity(record: unknown): unknown {
  if (!isPlainRecord(record)) return record;
  const result: Record<string, unknown> = {};
  for (const [routeKey, routeValue] of Object.entries(record)) {
    if (!TaxonomyRouteKeySchema.safeParse(routeKey).success) continue;
    if (!isPlainRecord(routeValue)) {
      result[routeKey] = routeValue;
      continue;
    }
    const models: Record<string, unknown> = {};
    for (const [model, complexityMap] of Object.entries(routeValue)) {
      if (!isPlainRecord(complexityMap)) {
        models[model] = complexityMap;
        continue;
      }
      models[model] = Object.fromEntries(
        Object.entries(complexityMap).filter(
          ([label]) => ReasoningComplexitySchema.safeParse(label).success
        )
      );
    }
    result[routeKey] = models;
  }
  return result;
}

function stripUnknownRoutingTableEntries(value: unknown): unknown {
  if (!isPlainRecord(value)) return value;
  const result: Record<string, unknown> = { ...value };
  if ('routes' in value) result['routes'] = stripUnknownTaxonomyRoutes(value['routes']);
  if ('effortByComplexity' in value) {
    result['effortByComplexity'] = stripUnknownEffortByComplexity(value['effortByComplexity']);
  }
  return result;
}

/**
 * Platform default routing table. Its producer builds an entry for every
 * taxonomy route and refuses to publish one whose candidate list is empty, so a
 * published platform table covers the route set of the taxonomy it was built
 * from. The schema does not require that coverage: a table published before a
 * taxonomy route was added still validates, and a route a table omits falls back
 * to balanced, same as for a custom table.
 */
export const RoutingTableSchema = z.object(routingTableShape);
export type RoutingTable = z.infer<typeof RoutingTableSchema>;

/**
 * Sparse custom routing table assembled for an owner Efficient model pool.
 * Route keys with no graded candidates are omitted (not empty arrays).
 * Consumers must return no decision for an omitted route (balanced fallback);
 * existing `computeDecision` already does this.
 *
 * Validates the same documents as {@link RoutingTableSchema}: it is that same
 * schema. The platform and custom difference is which routes each producer
 * writes, not what the schema accepts.
 */
export const CustomRoutingTableSchema = RoutingTableSchema;
export type CustomRoutingTable = z.infer<typeof CustomRoutingTableSchema>;

/**
 * Consumer readers tolerate taxonomy skew across rolling deploys: route keys and
 * complexity labels this build does not recognize are dropped, while every
 * recognized entry is validated by the strict schema. Strict publisher schemas
 * above remain closed so producers never emit an invalid table.
 */
export const ConsumerEffortByComplexitySchema = z.preprocess(
  stripUnknownEffortByComplexity,
  EffortByComplexitySchema
);
export type ConsumerEffortByComplexity = z.infer<typeof ConsumerEffortByComplexitySchema>;

export const ConsumerRoutingTableSchema = z.preprocess(
  stripUnknownRoutingTableEntries,
  RoutingTableSchema
);
export type ConsumerRoutingTable = z.infer<typeof ConsumerRoutingTableSchema>;

export const ConsumerCustomRoutingTableSchema = ConsumerRoutingTableSchema;
export type ConsumerCustomRoutingTable = z.infer<typeof ConsumerCustomRoutingTableSchema>;

export const ROUTING_TABLE_KV_KEY = 'routing_table_v1';
export const FRONTIER_ROUTING_TABLE_KV_KEY = 'routing_table_frontier_v1';

// Exhaustive map: a new AutoRouter without a key here is a type error.
const ROUTING_TABLE_KV_KEY_BY_ROUTER = {
  efficient: ROUTING_TABLE_KV_KEY,
  frontier: FRONTIER_ROUTING_TABLE_KV_KEY,
} as const satisfies Record<AutoRouter, string>;

export function routingTableKvKey(router: AutoRouter = DEFAULT_AUTO_ROUTER): string {
  return ROUTING_TABLE_KV_KEY_BY_ROUTER[router];
}

export const LATENCY_WEIGHT = 1.5;
export const LATENCY_TOTAL_WEIGHT = 0.15;
export const ACCURACY_WEIGHT = 15;
// Part of every registry table version: a policy change must republish tables
// built from unchanged measurements.
export const RANKING_POLICY_VERSION = 'value-ttft-prodcost-request-pairs-v6';

type RankInput = Omit<RankedCandidate, 'meetsThreshold'> & {
  // Benchmark p50 latency for this route. Null ranks last among competitors.
  p50LatencyMs: number | null;
};

export function wilsonLowerBound(accuracy: number, n: number, zScore = 1.0): number {
  if (n <= 0) return 0;
  const zSquared = zScore * zScore;
  const denominator = 1 + zSquared / n;
  const center = accuracy + zSquared / (2 * n);
  const margin = zScore * Math.sqrt((accuracy * (1 - accuracy) + zSquared / (4 * n)) / n);
  return Math.max(0, (center - margin) / denominator);
}

export function effectiveLatencyMs(c: {
  p50LatencyMs: number | null;
  p50TtftMs?: number | null | undefined;
}): number | null {
  if (c.p50LatencyMs === null) return null;
  return c.p50TtftMs == null ? c.p50LatencyMs : c.p50TtftMs + LATENCY_TOTAL_WEIGHT * c.p50LatencyMs;
}

type ValueInput = {
  accuracy: number;
  // Lowered to the small-sample bound when present, so a small sample cannot outrank a
  // measured one.
  cases?: number | null | undefined;
  p50LatencyMs: number | null;
  p50TtftMs?: number | null | undefined;
  ignoreLatency?: boolean | undefined;
};

// ADR 0005: within the accuracy band a $0 candidate beats every paid one and takes no cost
// term, so it omits `avgCostUsd` and scores `effectiveLatency^1.5 / accuracy^15`. Observed paid
// cost keeps the value formula. One guard and one pair of exponents decide every score.
export function rankValue(c: ValueInput & { avgCostUsd?: number | undefined }): number {
  const accuracy = c.cases == null ? c.accuracy : wilsonLowerBound(c.accuracy, c.cases);
  const effectiveLatency = c.ignoreLatency ? 1 : effectiveLatencyMs(c);
  if (effectiveLatency === null || accuracy <= 0) return Number.POSITIVE_INFINITY;
  return ((c.avgCostUsd ?? 1) * effectiveLatency ** LATENCY_WEIGHT) / accuracy ** ACCURACY_WEIGHT;
}

// Candidates within the accuracy noise band of the threshold come first, best
// value first; the rest follow ordered by accuracy so a degenerate table still
// routes sensibly. `meetsThreshold` stays the strict `accuracy >= minAccuracy`
// flag that sticky routing reads.
export function rankCandidates(
  candidates: ReadonlyArray<RankInput>,
  minAccuracy: number,
  options?: {
    profile?: ProductionTokenProfile | null;
    accuracyNoiseBand?: number;
    // Actual prompt size of one request. Priced candidates are charged cold
    // input (cache state is unmeasured); unpriced candidates retain their
    // published estimate. Takes precedence over `profile`.
    requestTokens?: number | null;
    ignoreLatency?: boolean;
  }
): RankedCandidate[] {
  const floor =
    minAccuracy - (options?.accuracyNoiseBand ?? POLICY_SETTING_VALUE_DEFAULTS.accuracyNoiseBand);
  const requestTokens = options?.requestTokens ?? null;
  const byAccuracyThenCost = (
    x: { accuracy: number; avgCostUsd: number },
    y: { accuracy: number; avgCostUsd: number }
  ) => y.accuracy - x.accuracy || x.avgCostUsd - y.avgCostUsd;
  return candidates
    .map(({ p50LatencyMs, ...c }) => {
      const estimatedRequestCostUsd = resolveRequestCostUsd(
        c,
        requestTokens,
        options?.profile ?? null
      );
      const competes = c.accuracy > 0 && c.accuracy >= floor;
      const free = estimatedRequestCostUsd === 0;
      return {
        candidate: {
          ...c,
          p50LatencyMs,
          estimatedRequestCostUsd,
          meetsThreshold: c.accuracy >= minAccuracy,
        },
        competes,
        free,
        value: rankValue({
          avgCostUsd: free ? undefined : estimatedRequestCostUsd,
          accuracy: c.accuracy,
          cases: c.cases,
          p50LatencyMs,
          p50TtftMs: c.p50TtftMs,
          ignoreLatency: options?.ignoreLatency,
        }),
      };
    })
    .toSorted((a, b) => {
      if (a.competes !== b.competes) return a.competes ? -1 : 1;
      if (!a.competes) return byAccuracyThenCost(a.candidate, b.candidate);
      if (a.free !== b.free) return a.free ? -1 : 1;
      if (a.value !== b.value) return a.value < b.value ? -1 : 1;
      return byAccuracyThenCost(a.candidate, b.candidate);
    })
    .map(s => s.candidate);
}
