import {
  customRouterCandidateModel,
  customRouterEntryKey,
  TAXONOMY_ROUTE_KEYS,
  type AutoRouter,
  type TaxonomyRouteKey,
} from '@kilocode/auto-routing-contracts';
import type { AutoRoutingCustomRouterEntry } from '@kilocode/db/schema';
import type { SavingsBenchmark } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-savings-benchmark';

/** The current definition of a pool. History is restated from it, so an edit changes past periods. */
export type CustomRouterDefinition = {
  baseRouter: AutoRouter;
  entries: readonly AutoRoutingCustomRouterEntry[];
  defaultEntryKey: string;
};

/** Gateway answer totals of one pool and subtask, in microdollar integers. */
export type CustomRouterAnswerTotals = {
  /** Null when the answers carry no subtask label. */
  route: TaxonomyRouteKey | null;
  answerCount: number;
  costMicrodollars: number;
  /** The answers that count as Auto answers for savings, the only ones an estimate can use. */
  autoAnswerCount: number;
  autoAnswerCostMicrodollars: number;
};

export type NotEstimatedReason =
  | 'pool_deleted'
  | 'ineligible'
  | 'no_default'
  | 'default_is_client_entry'
  | 'no_default_benchmark'
  | 'unlabelled';

const NOT_ESTIMATED_ORDER: readonly NotEstimatedReason[] = [
  'pool_deleted',
  'ineligible',
  'no_default',
  'default_is_client_entry',
  'no_default_benchmark',
  'unlabelled',
];

export type CustomRouterDefaultResolution =
  | {
      kind: 'estimable';
      /** The default entry's model. */
      defaultModel: string;
      benchmarkVersion: string;
      /** Average USD per answer of the default's null variant, for each subtask the snapshot measures. */
      avgCostUsdByRoute: ReadonlyMap<TaxonomyRouteKey, number>;
    }
  | {
      kind: 'not_estimable';
      /** The default entry's model; client entries are named `client:<provider>/<model>`. */
      defaultModel: string;
      reason: 'default_is_client_entry' | 'no_default_benchmark';
    }
  /** The default key names no pool entry. */
  | { kind: 'not_estimable'; defaultModel: null; reason: 'no_default' };

type Totals = { answerCount: number; costMicrodollars: number };

export type CustomRouterEstimate = {
  /** All observed gateway answers: the estimated answers plus every `notEstimated` entry. */
  spend: Totals;
  /** Null when no answer could be compared, never a zero estimate. */
  estimate: {
    answerCount: number;
    actualCostMicrodollars: number;
    defaultCostMicrodollars: number;
    /** Default cost minus actual cost; negative when the pool cost more than its default. */
    savingsMicrodollars: number;
  } | null;
  notEstimated: Array<{ reason: NotEstimatedReason } & Totals>;
};

/**
 * Resolve a pool's current default entry against the published snapshot of its base router.
 * The comparison is the null variant of the default model, read by its own id first, then by its
 * `measuredAs` id. A null snapshot is a missing publication.
 */
export function resolveCustomRouterDefault(
  definition: CustomRouterDefinition,
  benchmark: SavingsBenchmark | null
): CustomRouterDefaultResolution {
  if (benchmark && benchmark.router !== definition.baseRouter) {
    throw new Error(`Benchmark ${benchmark.router} does not match base ${definition.baseRouter}`);
  }
  const entry = definition.entries.find(
    candidate => customRouterEntryKey(candidate) === definition.defaultEntryKey
  );
  if (!entry) return { kind: 'not_estimable', defaultModel: null, reason: 'no_default' };
  const defaultModel = customRouterCandidateModel(entry);
  if (entry.kind === 'client') {
    return { kind: 'not_estimable', defaultModel, reason: 'default_is_client_entry' };
  }
  for (const model of benchmark ? [entry.model, entry.measuredAs] : []) {
    if (!model || !benchmark) continue;
    const avgCostUsdByRoute = new Map<TaxonomyRouteKey, number>();
    for (const route of TAXONOMY_ROUTE_KEYS) {
      const candidate = benchmark.subtasks[route].find(
        c => c.model === model && c.variant === null
      );
      if (candidate) avgCostUsdByRoute.set(route, candidate.avgCostUsd);
    }
    if (avgCostUsdByRoute.size > 0) {
      return {
        kind: 'estimable',
        defaultModel,
        benchmarkVersion: benchmark.version,
        avgCostUsdByRoute,
      };
    }
  }
  return { kind: 'not_estimable', defaultModel, reason: 'no_default_benchmark' };
}

/**
 * Split a pool's answers into the estimated subset and the reasons the rest is not estimated.
 * The estimate is answer count times the snapshot's average cost, per subtask, rounded once per
 * subtask to whole microdollars. A null resolution is a deleted pool: its whole spend is one
 * `pool_deleted` entry, so spend always equals the estimate plus every `notEstimated` entry.
 */
export function estimateCustomRouterSavings(
  resolution: CustomRouterDefaultResolution | null,
  answers: readonly CustomRouterAnswerTotals[]
): CustomRouterEstimate {
  const spend: Totals = { answerCount: 0, costMicrodollars: 0 };
  const notEstimated = new Map<NotEstimatedReason, Totals>();
  const eligibleByRoute = new Map<TaxonomyRouteKey, Totals>();
  const add = <K>(map: Map<K, Totals>, key: K, answerCount: number, cost: number) => {
    if (answerCount === 0 && cost === 0) return;
    const totals = map.get(key) ?? { answerCount: 0, costMicrodollars: 0 };
    totals.answerCount += answerCount;
    totals.costMicrodollars += cost;
    map.set(key, totals);
  };

  for (const row of answers) {
    if (row.autoAnswerCount > row.answerCount) {
      throw new Error('Auto answers cannot exceed the answers that contain them');
    }
    spend.answerCount += row.answerCount;
    spend.costMicrodollars += row.costMicrodollars;
    if (!resolution) {
      add(notEstimated, 'pool_deleted', row.answerCount, row.costMicrodollars);
      continue;
    }
    const skip = (reason: NotEstimatedReason) =>
      add(notEstimated, reason, row.autoAnswerCount, row.autoAnswerCostMicrodollars);
    add(
      notEstimated,
      'ineligible',
      row.answerCount - row.autoAnswerCount,
      row.costMicrodollars - row.autoAnswerCostMicrodollars
    );
    if (resolution.kind === 'not_estimable') skip(resolution.reason);
    else if (row.route === null) skip('unlabelled');
    else if (!resolution.avgCostUsdByRoute.has(row.route)) skip('no_default_benchmark');
    else add(eligibleByRoute, row.route, row.autoAnswerCount, row.autoAnswerCostMicrodollars);
  }

  let estimate: CustomRouterEstimate['estimate'] = null;
  if (resolution?.kind === 'estimable') {
    for (const [route, avgCostUsd] of resolution.avgCostUsdByRoute) {
      const totals = eligibleByRoute.get(route);
      if (!totals) continue;
      estimate ??= {
        answerCount: 0,
        actualCostMicrodollars: 0,
        defaultCostMicrodollars: 0,
        savingsMicrodollars: 0,
      };
      estimate.answerCount += totals.answerCount;
      estimate.actualCostMicrodollars += totals.costMicrodollars;
      estimate.defaultCostMicrodollars += Math.round(totals.answerCount * avgCostUsd * 1_000_000);
    }
    if (estimate) {
      estimate.savingsMicrodollars =
        estimate.defaultCostMicrodollars - estimate.actualCostMicrodollars;
    }
  }

  return {
    spend,
    estimate,
    notEstimated: NOT_ESTIMATED_ORDER.flatMap(reason => {
      const totals = notEstimated.get(reason);
      return totals ? [{ reason, ...totals }] : [];
    }),
  };
}
