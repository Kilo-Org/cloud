import { COMPUTE_CHARGES_MAX_RANGE_MS } from '@kilocode/app-shared/cloud-agent';
import { describe, expect, test } from 'vitest';

import {
  clampGranularityToRange,
  clampWindowToCoverage,
  defaultGranularityForRange,
  endOfUtcDay,
  fillDailySeries,
  granularityOptionsForRange,
  isSameUtcDay,
  isUsageRange,
  USAGE_RANGE_OPTIONS,
  usageRangeWindow,
} from './usage-window';

// 2026-11-12T15:30:00Z: a mid-day moment, so a window that forgot to snap to
// UTC midnight would show up as a different start.
const NOW = new Date('2026-11-12T15:30:00.000Z');

describe('usageRangeWindow', () => {
  test('7 days is today plus the six before it, from UTC midnight', () => {
    const window = usageRangeWindow('7d', NOW);
    expect(window.startDate).toBe('2026-11-06T00:00:00.000Z');
    expect(window.endDate).toBe(NOW.toISOString());
  });

  test('30 days starts on the same weekday 29 days back', () => {
    const window = usageRangeWindow('30d', NOW);
    expect(window.startDate).toBe('2026-10-14T00:00:00.000Z');
  });

  test('every registered range maps to its declared day count', () => {
    for (const option of USAGE_RANGE_OPTIONS) {
      const window = usageRangeWindow(option.value, NOW);
      const days =
        Math.floor(
          (new Date(window.endDate).getTime() - new Date(window.startDate).getTime()) /
            (24 * 60 * 60 * 1000)
        ) + 1;
      expect(days).toBe(option.days);
    }
  });

  test('90 days spans a quarter of whole days', () => {
    const window = usageRangeWindow('90d', NOW);
    expect(window.startDate).toBe('2026-08-15T00:00:00.000Z');
    // The window covers 90 calendar days: 89 whole days back from today plus
    // today's partial one.
    const days =
      Math.floor(
        (new Date(window.endDate).getTime() - new Date(window.startDate).getTime()) /
          (24 * 60 * 60 * 1000)
      ) + 1;
    expect(days).toBe(90);
  });

  test('today starts at UTC midnight and ends at the measured moment', () => {
    expect(usageRangeWindow('today', NOW)).toEqual({
      startDate: '2026-11-12T00:00:00.000Z',
      endDate: NOW.toISOString(),
    });
  });

  test('yesterday is a half-open UTC day from yesterday to today midnight', () => {
    expect(usageRangeWindow('yesterday', NOW)).toEqual({
      startDate: '2026-11-11T00:00:00.000Z',
      endDate: '2026-11-12T00:00:00.000Z',
    });
  });

  test('one year stays within the compute charges range limit across a leap day', () => {
    const leap = new Date('2028-03-01T00:00:00.000Z');
    const window = usageRangeWindow('1y', leap);
    expect(
      new Date(window.endDate).getTime() - new Date(window.startDate).getTime()
    ).toBeLessThanOrEqual(COMPUTE_CHARGES_MAX_RANGE_MS);
    expect(window.startDate).toBe('2027-03-01T00:00:00.000Z');
  });

  test('recognizes every registered range and rejects unknown values', () => {
    for (const value of ['today', 'yesterday', '7d', '30d', '90d', '1y']) {
      expect(isUsageRange(value)).toBe(true);
    }
    expect(isUsageRange('2y')).toBe(false);
    expect(isUsageRange(undefined)).toBe(false);
  });
});

describe('usage granularity rules', () => {
  test('short periods offer hour and day with hour by default', () => {
    for (const range of ['today', 'yesterday', '7d'] as const) {
      expect(granularityOptionsForRange(range)).toEqual(['hour', 'day']);
      expect(defaultGranularityForRange(range)).toBe('hour');
    }
  });

  test('month and year periods offer day, week and month with matching defaults', () => {
    for (const range of ['30d', '90d'] as const) {
      expect(granularityOptionsForRange(range)).toEqual(['day', 'week', 'month']);
      expect(defaultGranularityForRange(range)).toBe('day');
    }
    expect(granularityOptionsForRange('1y')).toEqual(['day', 'week', 'month']);
    expect(defaultGranularityForRange('1y')).toBe('month');
  });

  test('clamps a granularity to the period default when it is not offered', () => {
    expect(clampGranularityToRange('today', 'month')).toBe('hour');
    expect(clampGranularityToRange('30d', 'hour')).toBe('day');
    expect(clampGranularityToRange('30d', 'week')).toBe('week');
    expect(clampGranularityToRange('1y', 'month')).toBe('month');
  });
});

describe('endOfUtcDay', () => {
  test('snaps a moment to the last millisecond of its UTC day', () => {
    expect(endOfUtcDay(NOW).toISOString()).toBe('2026-11-12T23:59:59.999Z');
  });

  test('does not mutate the input moment', () => {
    const original = new Date(NOW);
    endOfUtcDay(original);
    expect(original.toISOString()).toBe(NOW.toISOString());
  });

  test('keeps moments on the same UTC day identical', () => {
    expect(endOfUtcDay(new Date('2026-11-12T00:00:00.000Z')).toISOString()).toBe(
      endOfUtcDay(new Date('2026-11-12T23:59:59.999Z')).toISOString()
    );
  });

  test('moves to the next UTC day after midnight', () => {
    expect(endOfUtcDay(new Date('2026-11-13T00:00:00.000Z')).toISOString()).toBe(
      '2026-11-13T23:59:59.999Z'
    );
  });
});

describe('isSameUtcDay', () => {
  test('is true for two moments on the same UTC day', () => {
    expect(isSameUtcDay(NOW, new Date('2026-11-12T23:59:59.999Z'))).toBe(true);
  });

  test('is false across UTC midnight, however close the moments are', () => {
    expect(
      isSameUtcDay(new Date('2026-11-12T23:59:59.999Z'), new Date('2026-11-13T00:00:00.000Z'))
    ).toBe(false);
  });
});

describe('fillDailySeries', () => {
  const window = {
    startDate: '2026-11-06T00:00:00.000Z',
    endDate: '2026-11-12T15:30:00.000Z',
  };

  test('keeps one bucket per day of the window and zeros the quiet days', () => {
    const series = fillDailySeries(window, [
      { datetime: '2026-11-06', value: 3 },
      { datetime: '2026-11-12', value: 7 },
    ]);

    expect(series).toHaveLength(7);
    expect(series[0]).toEqual({ datetime: '2026-11-06', value: 3 });
    expect(series.at(-1)).toEqual({ datetime: '2026-11-12', value: 7 });
    expect(series.slice(1, -1).every(point => point.value === 0)).toBe(true);
  });

  test('adds buckets the warehouse never returned', () => {
    const series = fillDailySeries(window, [{ datetime: '2026-11-09', value: 2 }]);
    expect(series.map(point => point.datetime)).toEqual([
      '2026-11-06',
      '2026-11-07',
      '2026-11-08',
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
    ]);
    expect(series[3]?.value).toBe(2);
    expect(series.filter(point => point.value === 0)).toHaveLength(6);
  });
});

describe('clampWindowToCoverage', () => {
  const window = {
    startDate: '2026-11-06T00:00:00.000Z',
    endDate: '2026-11-12T15:30:00.000Z',
  };

  test('keeps the window when coverage starts before it', () => {
    expect(clampWindowToCoverage(window, '2026-10-01T05:00:00.000Z')).toBe(window);
  });

  test('keeps the window when coverage starts during its first day', () => {
    expect(clampWindowToCoverage(window, '2026-11-06T09:00:00.000Z')).toBe(window);
  });

  test('moves the start to the UTC day holding the coverage start', () => {
    expect(clampWindowToCoverage(window, '2026-11-09T14:00:00.000Z')).toEqual({
      startDate: '2026-11-09T00:00:00.000Z',
      endDate: window.endDate,
    });
  });

  test('is null when nothing is built', () => {
    expect(clampWindowToCoverage(window, null)).toBeNull();
  });

  test('is null when coverage starts after the window ends', () => {
    expect(clampWindowToCoverage(window, '2026-11-13T00:00:00.000Z')).toBeNull();
  });

  test('fills only the covered days of a clamped window', () => {
    const covered = clampWindowToCoverage(window, '2026-11-10T14:00:00.000Z');
    expect(covered).not.toBeNull();
    if (covered === null) {
      return;
    }
    const series = fillDailySeries(covered, [{ datetime: '2026-11-11', value: 4 }]);
    expect(series).toEqual([
      { datetime: '2026-11-10', value: 0 },
      { datetime: '2026-11-11', value: 4 },
      { datetime: '2026-11-12', value: 0 },
    ]);
  });
});
