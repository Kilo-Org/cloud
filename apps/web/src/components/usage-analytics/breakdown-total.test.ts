import { breakdownShares, cappedTotalFor } from './breakdown-total';
import type { UsageBreakdown } from './types';

describe('cappedTotalFor', () => {
  const breakdown = (count: number): UsageBreakdown => ({
    breakdown: Array.from({ length: count }, (_, index) => ({
      key: `key-${index}`,
      label: `Item ${index}`,
      value: 1_000,
      percentage: 0,
    })),
    totalValue: 1_000 * count,
    effectiveGranularity: 'day',
  });

  it('returns undefined for missing data or when rows are below the limit', () => {
    expect(cappedTotalFor(undefined, 2, 5_000)).toBeUndefined();
    expect(cappedTotalFor(breakdown(2), 3, 5_000)).toBeUndefined();
  });

  it('returns the known total, including zero, when rows reach the limit', () => {
    expect(cappedTotalFor(breakdown(2), 2, 5_000)).toBe(5_000);
    expect(cappedTotalFor(breakdown(2), 2, 0)).toBe(0);
  });

  it('returns null when rows reach the limit without a known total', () => {
    expect(cappedTotalFor(breakdown(2), 2, undefined)).toBeNull();
  });
});

describe('breakdownShares', () => {
  it('returns the listed sum when uncapped', () => {
    expect(breakdownShares([1_000_000, 2_500_000], undefined)).toEqual({
      total: 3_500_000,
      remainder: 0,
    });
  });

  it('returns a null total when capped but the total is unknown', () => {
    expect(breakdownShares([1_000_000, 2_500_000], null)).toEqual({
      total: null,
      remainder: 0,
    });
  });

  it('suppresses a negative remainder when the total is below the listed sum', () => {
    expect(breakdownShares([3_000_000, 2_000_000], 4_000_000)).toEqual({
      total: 5_000_000,
      remainder: 0,
    });
  });

  it('suppresses a zero remainder', () => {
    expect(breakdownShares([3_000_000, 2_000_000], 5_000_000)).toEqual({
      total: 5_000_000,
      remainder: 0,
    });
  });

  it('suppresses positive sub-cent remainders below one cent', () => {
    expect(breakdownShares([1_000_000], 1_000_001)).toEqual({
      total: 1_000_000,
      remainder: 0,
    });
    expect(breakdownShares([1_000_000], 1_009_999)).toEqual({
      total: 1_000_000,
      remainder: 0,
    });
  });

  it('retains an exact one-cent remainder', () => {
    expect(breakdownShares([1_000_000], 1_010_000)).toEqual({
      total: 1_010_000,
      remainder: 10_000,
    });
  });

  it('retains larger positive remainders', () => {
    expect(breakdownShares([1_000_000], 1_250_000)).toEqual({
      total: 1_250_000,
      remainder: 250_000,
    });
  });
});
