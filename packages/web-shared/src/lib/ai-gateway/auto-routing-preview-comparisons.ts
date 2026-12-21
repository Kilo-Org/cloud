import {
  AutoRoutingPreviewComparisonsSchema,
  benchmarkPairKey,
  type AutoRoutingPreviewComparisonContext,
  type AutoRoutingPreviewComparisons,
  type AutoRoutingPreviewComparisonUnavailableReason,
  type AutoRoutingPreviewResponse,
  type BenchmarkPair,
} from '@kilocode/auto-routing-contracts';

type PreviewMeasurement = AutoRoutingPreviewComparisonContext['eligibleCandidates'][number];
type PreviewCandidateComparison = Extract<
  AutoRoutingPreviewComparisons,
  { status: 'available' }
>['candidates'][number];

type PreviewComparisonInput = {
  /** The worker's private context with the benchmark numbers it decided from. */
  comparisonContext: AutoRoutingPreviewResponse['comparisonContext'] | null;
  /** Exact pair selected by the preview worker after the gateway policy check. */
  predictedModel: BenchmarkPair | null;
  /** Canonical current model the gateway verified in the caller's scope and sent to the worker. */
  currentModel: BenchmarkPair | null;
  /** The request's memoized routing policy check. */
  deniedModels: (modelIds: readonly string[]) => Promise<Set<string>>;
};

function unavailable(reason: AutoRoutingPreviewComparisonUnavailableReason) {
  return AutoRoutingPreviewComparisonsSchema.parse({ status: 'unavailable', reason });
}

function labelTaskFit(
  measurement: PreviewMeasurement,
  minAccuracy: number
): PreviewCandidateComparison['taskFit'] {
  if (measurement.accuracy === null) return null;
  return measurement.accuracy >= minAccuracy ? 'meets_threshold' : 'below_threshold';
}

/** Filter the worker's candidates by the caller's policy and label them for an authenticated draft. */
export async function getPreviewCandidateComparisons({
  comparisonContext,
  predictedModel,
  currentModel,
  deniedModels,
}: PreviewComparisonInput): Promise<AutoRoutingPreviewComparisons> {
  if (!comparisonContext) return unavailable('no_comparison_context');
  const { tableVersion, tableGeneratedAt, minAccuracy, eligibleCandidates } = comparisonContext;
  if (minAccuracy === null) return unavailable('no_benchmark_numbers');

  let denied: Set<string>;
  try {
    denied = await deniedModels(eligibleCandidates.map(pair => pair.model));
  } catch (error) {
    console.warn('Auto routing preview comparison candidates unavailable', {
      reason:
        (error instanceof Error || error instanceof DOMException) && error.name === 'TimeoutError'
          ? 'timeout'
          : 'policy_failed',
    });
    return unavailable('policy_check_failed');
  }

  const rows = new Map<string, PreviewMeasurement>();
  for (const candidate of eligibleCandidates) {
    const key = benchmarkPairKey(candidate);
    if (!denied.has(candidate.model) && !rows.has(key)) rows.set(key, candidate);
  }
  const currentKey = currentModel ? benchmarkPairKey(currentModel) : null;
  const measuredCurrent = comparisonContext.currentModel;
  if (currentKey !== null && measuredCurrent && benchmarkPairKey(measuredCurrent) === currentKey) {
    if (!rows.has(currentKey)) rows.set(currentKey, measuredCurrent);
  }
  const predictedKey = predictedModel ? benchmarkPairKey(predictedModel) : null;

  return AutoRoutingPreviewComparisonsSchema.parse({
    status: 'available',
    tableVersion,
    tableGeneratedAt,
    candidates: Array.from(rows, ([key, measurement]): PreviewCandidateComparison => ({
      model: measurement.model,
      variant: measurement.variant,
      avgCostUsdPerBenchmarkCase: measurement.avgCostUsd,
      taskFit: labelTaskFit(measurement, minAccuracy),
      benchmarkRuns: measurement.benchmarkRuns,
      predicted: key === predictedKey,
      current: key === currentKey,
    })),
  });
}
