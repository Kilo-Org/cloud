import type { RankedCandidate } from '@kilocode/auto-routing-contracts';
import type { ModelSpend } from './eligible-model-spend';
import type { HourWindow } from './query';

const DAY_MS = 24 * 60 * 60 * 1000;
export const BASELINE_LOOKBACK_DAYS = 30;

/** Failure codes a savings baseline read can report; the sole canonical list. */
export const SAVINGS_BASELINE_ERROR_CODES = ['spend', 'coverage'] as const;
export type SavingsBaselineErrorCode = (typeof SAVINGS_BASELINE_ERROR_CODES)[number];

/** The previous 30 complete UTC days; the end is exclusive. An invalid date throws. */
export function baselineWindow(reportEnd: Date): HourWindow {
  const reportEndMs = reportEnd.getTime();
  if (!Number.isFinite(reportEndMs)) throw new RangeError('reportEnd must be a valid date');
  const end = Math.floor(reportEndMs / DAY_MS) * DAY_MS;
  return {
    start: new Date(end - BASELINE_LOOKBACK_DAYS * DAY_MS).toISOString(),
    end: new Date(end).toISOString(),
  };
}

/**
 * The model with the highest positive billed spend; null on a first-place tie or no positive
 * spend. Benchmark coverage must not filter the spend: an unmatched winner cannot be replaced by a
 * runner-up.
 */
export function selectBaselineWinner(spend: ModelSpend): string | null {
  let winner: string | null = null;
  let highest = BigInt(0);
  let tied = false;
  for (const [model, total] of spend) {
    if (total > highest) {
      highest = total;
      winner = model;
      tied = false;
    } else if (total === highest && total > BigInt(0)) {
      tied = true;
    }
  }
  return tied ? null : winner;
}

type BenchmarkIdentity = Pick<RankedCandidate, 'model' | 'variant' | 'reasoningEffort'>;

/** Match the default pair using the routing reader's legacy variant precedence. */
export function matchBaselineBenchmark<T extends BenchmarkIdentity>(
  baselineModel: string,
  candidates: readonly T[]
): T | null {
  const matches = candidates.filter(
    candidate =>
      candidate.model === baselineModel &&
      (candidate.variant ?? candidate.reasoningEffort ?? null) === null
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}
