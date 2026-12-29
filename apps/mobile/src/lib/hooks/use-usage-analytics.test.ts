import { COMPUTE_CHARGES_MAX_RANGE_MS } from '@kilocode/app-shared/cloud-agent';
import { describe, expect, test } from 'vitest';

import {
  clampWindowToCoverage,
  DEFAULT_USAGE_PERIOD,
  defaultGranularityForPeriod,
  endOfUtcDay,
  fillDailySeries,
  granularityOptionsForPeriod,
  isSameUtcDay,
  resolveGranularityForPeriod,
  toUsageRange,
  USAGE_PERIOD_OPTIONS,
  USAGE_RANGE_OPTIONS,
  usagePeriodWindow,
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

  test('treats today midnight as outside a closed yesterday window', () => {
    const yesterday = usagePeriodWindow('yesterday', NOW);
    expect(clampWindowToCoverage(yesterday, '2026-11-12T00:00:00.000Z')).toBeNull();
    expect(clampWindowToCoverage(yesterday, '2026-11-11T23:59:59.999Z')).toEqual(yesterday);
  });
});

describe('usagePeriodWindow', () => {
  test('every period produces a valid ordered UTC-day-aligned window', () => {
    for (const option of USAGE_PERIOD_OPTIONS) {
      const window = usagePeriodWindow(option.value, NOW);
      const start = Date.parse(window.startDate);
      const end = Date.parse(window.endDate);
      expect(start).toBeLessThan(end);
      expect(window.startDate.endsWith('T00:00:00.000Z')).toBe(true);
    }
  });

  test('today starts at UTC midnight and keeps a non-empty window at exact midnight', () => {
    const midday = usagePeriodWindow('today', NOW);
    expect(midday.startDate).toBe('2026-11-12T00:00:00.000Z');
    expect(midday.endDate).toBe(NOW.toISOString());

    const midnight = usagePeriodWindow('today', new Date('2026-11-12T00:00:00.000Z'));
    expect(midnight.startDate).toBe('2026-11-12T00:00:00.000Z');
    expect(Date.parse(midnight.endDate)).toBeGreaterThan(Date.parse(midnight.startDate));
  });

  test('yesterday is the half-open UTC day before today', () => {
    expect(usagePeriodWindow('yesterday', NOW)).toEqual({
      startDate: '2026-11-11T00:00:00.000Z',
      endDate: '2026-11-12T00:00:00.000Z',
    });
  });

  test('1y spans 365 calendar days and stays under the compute range cap in leap years', () => {
    const window = usagePeriodWindow('1y', new Date('2028-03-01T10:00:00.000Z'));
    expect(window.startDate).toBe('2027-03-03T00:00:00.000Z');
    const days =
      Math.floor((Date.parse(window.endDate) - Date.parse(window.startDate)) / 86_400_000) + 1;
    expect(days).toBe(365);
    expect(Date.parse(window.endDate) - Date.parse(window.startDate)).toBeLessThan(
      COMPUTE_CHARGES_MAX_RANGE_MS
    );
  });

  test('defaults to the 30-day period', () => {
    expect(DEFAULT_USAGE_PERIOD).toBe('30d');
  });
});

describe('period granularity rules', () => {
  test('short periods allow hour/day and longer periods allow day/week/month', () => {
    expect(granularityOptionsForPeriod('today')).toEqual(['hour', 'day']);
    expect(granularityOptionsForPeriod('yesterday')).toEqual(['hour', 'day']);
    expect(granularityOptionsForPeriod('7d')).toEqual(['hour', 'day']);
    expect(granularityOptionsForPeriod('30d')).toEqual(['day', 'week', 'month']);
    expect(granularityOptionsForPeriod('90d')).toEqual(['day', 'week', 'month']);
    expect(granularityOptionsForPeriod('1y')).toEqual(['day', 'week', 'month']);
  });

  test('default granularity follows the period', () => {
    expect(defaultGranularityForPeriod('today')).toBe('hour');
    expect(defaultGranularityForPeriod('yesterday')).toBe('hour');
    expect(defaultGranularityForPeriod('7d')).toBe('hour');
    expect(defaultGranularityForPeriod('30d')).toBe('day');
    expect(defaultGranularityForPeriod('90d')).toBe('day');
    expect(defaultGranularityForPeriod('1y')).toBe('month');
  });

  test('resolve clamps a granularity the period does not allow', () => {
    expect(resolveGranularityForPeriod('7d', 'month')).toBe('hour');
    expect(resolveGranularityForPeriod('7d', 'day')).toBe('day');
    expect(resolveGranularityForPeriod('30d', 'hour')).toBe('day');
    expect(resolveGranularityForPeriod('1y', 'week')).toBe('week');
  });

  test('breaks hand off to the nearest supported breakdown range', () => {
    expect(toUsageRange('7d')).toBe('7d');
    expect(toUsageRange('30d')).toBe('30d');
    expect(toUsageRange('90d')).toBe('90d');
    expect(toUsageRange('today')).toBe('7d');
    expect(toUsageRange('yesterday')).toBe('7d');
    expect(toUsageRange('1y')).toBe('90d');
  });
});
