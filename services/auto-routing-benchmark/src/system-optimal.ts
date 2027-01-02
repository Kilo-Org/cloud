import {
  estimateRequestCostUsd,
  benchmarkPairKey,
  ProductionAutoMetricsResponseSchema,
  rankCandidates,
  resolveEffectivePolicy,
  type AutoRouter,
  type BenchmarkConfig,
  type CandidatePricing,
  type PolicySettingComputedMap,
  type ProductionAutoMetrics,
  type ProductionTokenProfile,
} from '@kilocode/auto-routing-contracts';
import {
  STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
  webInternalSender,
  webInternalCredential,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import { getBenchmarkConfig, invalidateBenchmarkConfigPolicyCache } from './config';
import {
  getRoutingCaseResultsForEntries,
  listReadyCurrentProfilesForEntries,
  savePolicyComputed,
} from './db';
import { formatError } from './error-log';
import { catalogCandidatePrices, fetchBenchmarkModelCatalog } from './platform-models';
import { hasMeasuringRun } from './profile-readiness';
import { variantFromStorage } from './reasoning-effort';
import { currentProfileContextFromConfig } from './profiles';
import {
  PLATFORM_SUBSCRIPTION_OWNER,
  loadSubscriptionSnapshot,
  snapshotPairs,
} from './subscriptions';
import { caseSplitForId, isGradedSweepResult, summarizeSweepResults } from './scoreboard/sweep';
import type { OfflineSweep, OfflineSweepSummary } from './scoreboard/schema';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { ACTIVE_MEASUREMENT_REVISION, PROBE_REVISION } from './measurement-revision';
import { dropIneligibleAgenticResults, pairsMissingProbeResults } from './probe/eligibility';
import { routingTablePolicyKnobs, shrinkRouteAccuracy } from './routing-table-builder';
import { stsBrokerProof, readAutoRoutingBenchmarkSecret } from './secrets';
import { currentTraceContext, withTraceRequestInit } from './trace';

export const MIN_ACCURACY_GRID = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9] as const;
export const ACCURACY_NOISE_BAND_GRID = [0, 0.02, 0.05, 0.08, 0.1] as const;

// Below this the held-out sample cannot separate two thresholds, so the
// optimizer declines to change anything and the current value stands.
const MIN_HELDOUT_GRADED_CASES = 20;
const MIN_EVALUATED_ROUTES = 2;

export type ThresholdOptimization = {
  minAccuracy: number;
  accuracyNoiseBand: number;
  heldOutAccuracy: number;
  estimatedRequestCostUsd: number;
  heldOutCases: number;
  routes: number;
  evidence: string;
};

type GridPoint = {
  minAccuracy: number;
  accuracyNoiseBand: number;
  accuracy: number;
  costUsd: number;
  cases: number;
  routes: number;
};

/**
 * These cases select the policy, so they are validation data, not final evidence.
 * Efficient preserves reference accuracy; Frontier preserves reference cost.
 */
export function optimizeThresholdPolicy(params: {
  router: AutoRouter;
  referencePolicy: { minAccuracy: number; accuracyNoiseBand: number };
  // Same shrinkage formula and k as buildRoutingTable, applied on the train
  // split only: the train-only prior avoids leaking held-out cases into evaluation.
  accuracyShrinkK?: number;
  pairs: OfflineSweep['pairs'];
  profile: ProductionTokenProfile | null;
  pricing: ReadonlyMap<string, CandidatePricing | null>;
}): ThresholdOptimization | null {
  // A case's split depends only on its ID, so cache it for this optimizer call
  // instead of hashing the same case for every model, route, and rep.
  const splitByCaseId = new Map<string, 'train' | 'heldOut'>();
  const splitFor = (caseId: string) => {
    let split = splitByCaseId.get(caseId);
    if (split === undefined) {
      split = caseSplitForId(caseId);
      splitByCaseId.set(caseId, split);
    }
    return split;
  };

  // Probe-ineligible pairs are absent from the agentic routes only, so coverage
  // is per route: every pair present on a route must cover that route's exact
  // case set, but no pair must be present on every route.
  const supportByRoute = new Map<string, Set<string>>();
  // Every model on a route is graded on the same held-out cases, so the sample
  // size is the distinct case ids per route, not the sum over models.
  const heldOutCaseIdsByRoute = new Map<string, Set<string>>();
  const byRoute = new Map<
    string,
    Map<string, { train?: OfflineSweepSummary; heldOut?: OfflineSweepSummary }>
  >();
  for (const pair of params.pairs) {
    const casesByRoute = new Map<string, Set<string>>();
    const resultsByRoute = new Map<
      string,
      {
        train: OfflineSweep['pairs'][number]['results'];
        heldOut: OfflineSweep['pairs'][number]['results'];
      }
    >();
    for (const result of pair.results) {
      if (!isGradedSweepResult(result) || result.costUsd === null) return null;
      const split = splitFor(result.caseId);
      let keys = casesByRoute.get(result.routeKey);
      if (!keys) {
        keys = new Set();
        casesByRoute.set(result.routeKey, keys);
      }
      const supportKey = `${result.caseId.length}:${result.caseId}:${result.rep}`;
      if (keys.has(supportKey)) return null;
      keys.add(supportKey);
      if (split === 'heldOut') {
        let caseIds = heldOutCaseIdsByRoute.get(result.routeKey);
        if (!caseIds) {
          caseIds = new Set();
          heldOutCaseIdsByRoute.set(result.routeKey, caseIds);
        }
        caseIds.add(result.caseId);
      }
      let groups = resultsByRoute.get(result.routeKey);
      if (!groups) {
        groups = { train: [], heldOut: [] };
        resultsByRoute.set(result.routeKey, groups);
      }
      groups[split].push(result);
    }
    const pairKey = benchmarkPairKey({ model: pair.model, variant: pair.variant });
    for (const [route, keys] of casesByRoute) {
      const previous = supportByRoute.get(route);
      if (previous === undefined) supportByRoute.set(route, keys);
      else if (previous.size !== keys.size || [...keys].some(key => !previous.has(key))) {
        return null;
      }
      const groups = resultsByRoute.get(route);
      if (!groups) continue;
      let candidates = byRoute.get(route);
      if (!candidates) {
        candidates = new Map();
        byRoute.set(route, candidates);
      }
      const entry: { train?: OfflineSweepSummary; heldOut?: OfflineSweepSummary } =
        candidates.get(pairKey) ?? {};
      for (const split of ['train', 'heldOut'] as const) {
        const results = groups[split];
        if (results.length === 0) continue;
        const metrics = summarizeSweepResults(results);
        const summary: OfflineSweepSummary = {
          model: pair.model,
          variant: pair.variant,
          routeKey: route,
          split,
          accuracy: metrics.accuracy,
          cases: metrics.cases,
          errors: metrics.errors,
          avgCostUsd: metrics.avgCostUsd,
          p50LatencyMs: metrics.p50LatencyMs,
          p50TtftMs: metrics.p50TtftMs,
        };
        if (split === 'train') entry.train = summary;
        else entry.heldOut = summary;
      }
      candidates.set(pairKey, entry);
    }
  }
  let heldOutCases = 0;
  for (const caseIds of heldOutCaseIdsByRoute.values()) heldOutCases += caseIds.size;

  let evaluableRoutes = 0;
  for (const candidates of byRoute.values()) {
    if (
      [...candidates.values()].some(
        entry => (entry.train?.cases ?? 0) > 0 && (entry.heldOut?.cases ?? 0) > 0
      )
    ) {
      evaluableRoutes += 1;
    }
  }
  if (heldOutCases < MIN_HELDOUT_GRADED_CASES || evaluableRoutes < MIN_EVALUATED_ROUTES) {
    return null;
  }

  const routeCandidates = [...byRoute.values()];
  const trainCandidatesByRoute = shrinkRouteAccuracy(
    routeCandidates.map(candidates =>
      [...candidates.values()].flatMap(entry =>
        entry.train &&
        entry.train.cases > 0 &&
        entry.train.accuracy !== null &&
        entry.train.avgCostUsd !== null
          ? [
              {
                model: entry.train.model,
                variant: entry.train.variant,
                accuracy: entry.train.accuracy,
                cases: entry.train.cases,
                avgCostUsd: entry.train.avgCostUsd,
                p50LatencyMs: entry.train.p50LatencyMs,
                p50TtftMs: entry.train.p50TtftMs,
                pricing: params.pricing.get(entry.train.model) ?? null,
              },
            ]
          : []
      )
    ),
    params.accuracyShrinkK ?? 0
  );
  if (trainCandidatesByRoute.some(trainCandidates => trainCandidates.length === 0)) return null;

  const points: GridPoint[] = [];
  const thresholds = new Set([...MIN_ACCURACY_GRID, params.referencePolicy.minAccuracy]);
  const noiseBands = new Set([
    ...ACCURACY_NOISE_BAND_GRID,
    params.referencePolicy.accuracyNoiseBand,
  ]);
  for (const minAccuracy of thresholds) {
    for (const accuracyNoiseBand of noiseBands) {
      let scoreSum = 0;
      let costSum = 0;
      let cases = 0;
      let routes = 0;
      for (const [index, candidates] of routeCandidates.entries()) {
        const pick = rankCandidates(trainCandidatesByRoute[index] ?? [], minAccuracy, {
          profile: params.profile,
          accuracyNoiseBand,
        })[0];
        if (!pick) return null;
        const heldOut = candidates.get(
          benchmarkPairKey({ model: pick.model, variant: pick.variant ?? null })
        )?.heldOut;
        if (
          !heldOut ||
          heldOut.cases === 0 ||
          heldOut.accuracy === null ||
          heldOut.avgCostUsd === null
        ) {
          return null;
        }
        scoreSum += heldOut.accuracy * heldOut.cases;
        costSum +=
          estimateRequestCostUsd(
            { avgCostUsd: heldOut.avgCostUsd, pricing: pick.pricing ?? null },
            params.profile
          ) * heldOut.cases;
        cases += heldOut.cases;
        routes += 1;
      }
      if (cases === 0) continue;
      const accuracy = scoreSum / cases;
      const costUsd = costSum / cases;
      points.push({
        minAccuracy,
        accuracyNoiseBand,
        accuracy,
        costUsd,
        cases,
        routes,
      });
    }
  }
  if (points.length === 0) return null;

  const reference = points.find(
    point =>
      point.minAccuracy === params.referencePolicy.minAccuracy &&
      point.accuracyNoiseBand === params.referencePolicy.accuracyNoiseBand
  );
  if (!reference) return null;
  if (points.some(point => point.cases !== reference.cases || point.routes !== reference.routes)) {
    return null;
  }
  const eligible = points.filter(point =>
    params.router === 'efficient'
      ? point.accuracy >= reference.accuracy
      : point.costUsd <= reference.costUsd
  );
  const chosen = eligible.toSorted(
    (a, b) =>
      (params.router === 'efficient'
        ? a.costUsd - b.costUsd || b.accuracy - a.accuracy
        : b.accuracy - a.accuracy || a.costUsd - b.costUsd) ||
      Math.abs(a.minAccuracy - reference.minAccuracy) +
        Math.abs(a.accuracyNoiseBand - reference.accuracyNoiseBand) -
        Math.abs(b.minAccuracy - reference.minAccuracy) -
        Math.abs(b.accuracyNoiseBand - reference.accuracyNoiseBand) ||
      a.minAccuracy - b.minAccuracy ||
      a.accuracyNoiseBand - b.accuracyNoiseBand
  )[0];
  if (!chosen) return null;

  return {
    minAccuracy: chosen.minAccuracy,
    accuracyNoiseBand: chosen.accuracyNoiseBand,
    heldOutAccuracy: chosen.accuracy,
    estimatedRequestCostUsd: chosen.costUsd,
    heldOutCases: chosen.cases,
    routes: chosen.routes,
    evidence: `validation grid (${params.router}): accuracy ${chosen.accuracy.toFixed(4)} at $${chosen.costUsd.toFixed(5)}/request; reference accuracy ${reference.accuracy.toFixed(4)} at $${reference.costUsd.toFixed(5)}/request over ${chosen.cases} cases on ${chosen.routes} routes`,
  };
}

/**
 * Read production auto-request usage from the web app. Returns null when the
 * endpoint is unavailable, slow, or has no data, so the daily run keeps the
 * last computed values instead of inventing numbers or stalling the tick.
 */
export async function fetchProductionAutoMetrics(
  env: Env & WebInternalAuthEnv & { STS_ENVIRONMENT?: string },
  ctx?: SecretsExecutionContext
): Promise<ProductionAutoMetrics | null> {
  try {
    // The route reads a bearer either way: production and the local stack send an STS
    // `web:auto-routing.production-profile.read` token; any other development deployment sends
    // the internal secret.
    const url = `${env.KILO_WEB_API_BASE_URL}/api/internal/auto-routing-benchmark/production-profile`;
    const credential = await webInternalCredential(
      webInternalSender(env, env.STS_ENVIRONMENT === 'production'),
      STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
      {
        header: 'authorization',
        secret: () => readAutoRoutingBenchmarkSecret(env, 'INTERNAL_API_SECRET', ctx),
        format: secret => `Bearer ${secret}`,
      },
      url,
      { brokerProof: () => stsBrokerProof(env) }
    );
    if (credential.kind === 'unavailable') return null;
    const response = await fetch(
      url,
      withTraceRequestInit(
        {
          redirect: 'manual',
          headers: { [credential.header]: credential.value },
          signal: AbortSignal.timeout(10_000),
        },
        currentTraceContext()
      )
    );
    if (!response.ok) {
      console.warn(
        JSON.stringify({
          event: 'production_auto_metrics_unavailable',
          status: response.status,
        })
      );
      return null;
    }
    const parsed = ProductionAutoMetricsResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      console.warn(
        JSON.stringify({
          event: 'production_auto_metrics_invalid',
          status: response.status,
          issues: parsed.error.issues.slice(0, 10).map(issue => ({
            path: issue.path.map(String).join('.'),
            code: issue.code,
          })),
        })
      );
      return null;
    }
    return parsed.data.metrics;
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'production_auto_metrics_failed',
        error: formatError(error).error,
      })
    );
    return null;
  }
}

/**
 * Recompute every auto policy setting for one router and store the result.
 * Idempotent: rerunning on unchanged data writes the same values. Settings the
 * run cannot compute keep their previous record.
 */
export async function reevaluateSystemOptimalSettings(
  env: Env,
  router: AutoRouter,
  production: ProductionAutoMetrics | null
): Promise<PolicySettingComputedMap | null> {
  const config = await getBenchmarkConfig(env.BENCH_DB, router);
  if (!config) return null;

  const computedAt = new Date().toISOString();
  const fresh: PolicySettingComputedMap = {};
  if (production && production.sampleRequests > 0) {
    fresh.productionTokenProfile = {
      value: {
        uncachedInputTokens: production.uncachedInputTokens,
        cachedInputTokens: production.cachedInputTokens,
      },
      computedAt,
      source: 'production-usage',
      evidence: `mean input tokens over ${production.sampleRequests} auto requests in the last ${production.windowHours}h`,
    };
    if (production.medianTurnsPerSession !== null) {
      const turns = Math.max(1, Math.round(production.medianTurnsPerSession));
      fresh.switchHorizonTurns = {
        value: turns,
        computedAt,
        source: 'production-usage',
        evidence: `median ${production.medianTurnsPerSession.toFixed(1)} auto requests per session in the last ${production.windowHours}h`,
      };
    }
  }

  const profile = resolveEffectivePolicy({
    ...config,
    policyComputed: { ...(config.policyComputed ?? {}), ...fresh },
  }).productionTokenProfile;
  // The thresholds need the catalog and registry; the production records above
  // do not, so a catalog or D1 failure here must not discard them.
  const optimization = await optimizeRegistryThresholds(env, config, router, profile).catch(
    error => {
      console.warn(
        JSON.stringify({
          event: 'system_optimal_thresholds_skipped',
          router,
          error: formatError(error).error,
        })
      );
      return null;
    }
  );
  if (optimization) {
    fresh.minAccuracy = {
      value: optimization.minAccuracy,
      computedAt,
      source: 'held-out-grid',
      evidence: optimization.evidence,
    };
    fresh.accuracyNoiseBand = {
      value: optimization.accuracyNoiseBand,
      computedAt,
      source: 'held-out-grid',
      evidence: optimization.evidence,
    };
  }

  if (Object.keys(fresh).length === 0) return null;
  const saved = { ...(config.policyComputed ?? {}), ...fresh };
  try {
    await savePolicyComputed(env.BENCH_DB, router, saved);
    return saved;
  } finally {
    invalidateBenchmarkConfigPolicyCache(env.BENCH_DB, router);
  }
}

async function optimizeRegistryThresholds(
  env: Env,
  config: BenchmarkConfig,
  router: AutoRouter,
  profile: ProductionTokenProfile | null
): Promise<ThresholdOptimization | null> {
  const current = currentProfileContextFromConfig(config);
  const catalog = await fetchBenchmarkModelCatalog(env);
  const desired = snapshotPairs(
    await loadSubscriptionSnapshot(env.BENCH_DB, router, PLATFORM_SUBSCRIPTION_OWNER),
    true
  );
  const readyRows = await listReadyCurrentProfilesForEntries(env.BENCH_DB, current, desired);
  const readyEntries = readyRows
    .filter((row): row is typeof row & { run_id: string } => hasMeasuringRun(row.run_id))
    .map(row => ({
      entry: { model: row.model, variant: variantFromStorage(row.variant) },
      runId: row.run_id,
    }));
  if (readyEntries.length === 0) return null;
  const policy = resolveEffectivePolicy(config);
  const knobs = routingTablePolicyKnobs(config, router);
  const probesActive = router === 'efficient' && ACTIVE_MEASUREMENT_REVISION >= PROBE_REVISION;
  const [ineligible, results] = await Promise.all([
    probesActive
      ? pairsMissingProbeResults(env.BENCH_DB, {
          entries: readyEntries,
          revision: PROBE_REVISION,
        })
      : Promise.resolve(new Set<string>()),
    getRoutingCaseResultsForEntries(env.BENCH_DB, readyEntries),
  ]);
  const pairs = dropIneligibleAgenticResults(results, ineligible);
  return optimizeThresholdPolicy({
    router,
    referencePolicy: {
      minAccuracy: knobs.minAccuracy,
      accuracyNoiseBand: knobs.accuracyNoiseBand,
    },
    accuracyShrinkK: policy.accuracyShrinkK,
    pairs,
    profile,
    pricing: catalogCandidatePrices(catalog),
  });
}
