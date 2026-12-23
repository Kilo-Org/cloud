import type { UsageBreakdown } from './types';

const ONE_CENT_MICRODOLLARS = 10_000;

/**
 * The scope's total cost when a breakdown reached its row limit, so its own rows
 * may not add up to it. `undefined` when the breakdown lists everything, and
 * `null` when it may not but the total is not known.
 */
export type CappedTotal = number | null | undefined;

export function cappedTotalFor(
  data: UsageBreakdown | undefined,
  limit: number,
  totalCost: number | undefined
): CappedTotal {
  if (!data || data.breakdown.length < limit) return undefined;
  return totalCost ?? null;
}

/**
 * The denominator for shares, and the cost of the values a capped breakdown
 * leaves out. The total comes from a separate query, so a remainder too small
 * to show as a cent is dropped.
 */
export function breakdownShares(values: readonly number[], cappedTotal: CappedTotal) {
  const listed = values.reduce((sum, value) => sum + value, 0);
  if (cappedTotal === undefined) return { total: listed, remainder: 0 };
  if (cappedTotal === null) return { total: null, remainder: 0 };
  const remainder = cappedTotal - listed;
  return remainder < ONE_CENT_MICRODOLLARS
    ? { total: listed, remainder: 0 }
    : { total: cappedTotal, remainder };
}
