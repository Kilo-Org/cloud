import { createHash } from 'node:crypto';
import type { OfflineSweepSummary } from './schema';

export type SweepSplit = 'train' | 'heldOut';

type SweepCaseFields = {
  caseId: string;
  rep: number;
  routeKey: string;
  score: number | null;
  costUsd: number | null;
  graderCostUsd: number;
  latencyMs: number;
  ttftMs?: number | null;
  error: string | null;
  output?: string | null;
};

export type SweepCase = SweepCaseFields & { split?: SweepSplit };
export type SweepResult = SweepCaseFields & { split: SweepSplit };

type SweepPairLike<TCase extends SweepCase = SweepCase> = {
  model: string;
  variant: string | null;
  results: readonly TCase[];
};

/** Canonical sweep result error strings shared by producers, classifiers, and consumers. */
export const SWEEP_ERRORS = {
  budgetExhaustedBeforeRequest: 'Sweep budget exhausted before request',
  usageMissing: 'usage_missing',
  openRouterMissingAnswer: 'OpenRouter response is missing answer content',
  openRouterTransportFailed: 'OpenRouter transport or body read failed',
  containerMissingAnswer: 'Container response is missing answer content',
  containerTransportFailed: 'Container transport or body read failed',
  graderFailed: 'grader_failed',
} as const;

/** Same deterministic train/held-out split the offline sweep uses. */
export function caseSplitForId(caseId: string): SweepSplit {
  return createHash('sha256').update(caseId).digest().readUInt8(0) % 2 === 0 ? 'train' : 'heldOut';
}

export function normalizeSweepPairs<TCase extends SweepCase>(
  pairs: readonly SweepPairLike<TCase>[]
): { model: string; variant: string | null; results: (TCase & { split: SweepSplit })[] }[] {
  return pairs.map(pair => ({
    ...pair,
    results: pair.results.map(result => ({
      ...result,
      split: caseSplitForId(result.caseId),
    })),
  }));
}

export function normalizeSweep<TCase extends SweepCase>(sweep: {
  pairs: readonly SweepPairLike<TCase>[];
  summaries?: OfflineSweepSummary[];
}): {
  pairs: { model: string; variant: string | null; results: (TCase & { split: SweepSplit })[] }[];
  summaries: OfflineSweepSummary[];
} {
  const pairs = normalizeSweepPairs(sweep.pairs);
  const summaries = pairs.some(pair => pair.results.length > 0)
    ? summarizeSweep(pairs)
    : (sweep.summaries ?? []);
  return { pairs, summaries };
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 0 ? (values[middle - 1] + values[middle]) / 2 : values[middle];
}

export function isGradedSweepResult<TCase extends SweepCase>(
  result: TCase
): result is TCase & { score: number } {
  return (
    result.score !== null &&
    (result.error === null ||
      result.error === SWEEP_ERRORS.usageMissing ||
      result.error === SWEEP_ERRORS.openRouterMissingAnswer ||
      result.error === SWEEP_ERRORS.containerMissingAnswer)
  );
}

export function summarizeSweepResults(results: readonly SweepCase[]) {
  const graded = results.filter((result): result is SweepCase & { score: number } =>
    isGradedSweepResult(result)
  );
  const costs = graded.flatMap(result => (result.costUsd === null ? [] : [result.costUsd]));
  const latencies = graded.map(result => result.latencyMs);
  const ttfts = graded.flatMap(result => (result.ttftMs == null ? [] : [result.ttftMs]));
  return {
    cases: graded.length,
    pricedCases: costs.length,
    errors: results.length - graded.length,
    accuracy:
      graded.length > 0
        ? graded.reduce((sum, result) => sum + result.score, 0) / graded.length
        : null,
    avgCostUsd: costs.length > 0 ? costs.reduce((sum, cost) => sum + cost, 0) / costs.length : null,
    p50LatencyMs: median(latencies),
    p50TtftMs: median(ttfts),
  };
}

export function summarizeSweep(
  pairs: readonly SweepPairLike<SweepResult>[]
): OfflineSweepSummary[] {
  return pairs.flatMap(pair => {
    const groups = new Map<string, SweepResult[]>();
    for (const result of pair.results) {
      const key = JSON.stringify([result.routeKey, result.split]);
      const group = groups.get(key);
      if (group) group.push(result);
      else groups.set(key, [result]);
    }
    return [...groups.values()].map(results => {
      const metrics = summarizeSweepResults(results);
      return {
        model: pair.model,
        variant: pair.variant,
        routeKey: results[0].routeKey,
        split: results[0].split,
        accuracy: metrics.accuracy,
        cases: metrics.cases,
        errors: metrics.errors,
        avgCostUsd: metrics.avgCostUsd,
        p50LatencyMs: metrics.p50LatencyMs,
        p50TtftMs: metrics.p50TtftMs,
      };
    });
  });
}
