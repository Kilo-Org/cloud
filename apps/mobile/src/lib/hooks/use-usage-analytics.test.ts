import { describe, expect, test } from 'vitest';

import {
  clampWindowToCoverage,
  defaultGranularityForPeriod,
  endOfUtcDay,
  fillDailySeries,
  granularityOptionsForPeriod,
  isSameUtcDay,
  USAGE_RANGE_OPTIONS,
  usageRangeWindow,
} from './usage-window';

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date('2026-12-07T10:25:42.123Z');

describe('USAGE_RANGE_OPTIONS', () => {
  test('registers the five web-parity periods in order', () => {
    expect(USAGE_RANGE_OPTIONS.map(option => option.value)).toEqual([
      'today',
      'yesterday',
      '7d',
      '30d',
      '1y',
    ]);
  });
});

describe('usageRangeWindow', () => {
  test('ends rolling windows at the next whole UTC hour and starts an hour earlier', () => {
    expect(usageRangeWindow('7d', NOW)).toEqual({
      startDate: '2026-11-30T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
    expect(usageRangeWindow('30d', NOW)).toEqual({
      startDate: '2026-11-07T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
    expect(usageRangeWindow('1y', NOW)).toEqual({
      startDate: '2025-12-07T10:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
  });

  test('always covers the period back from now', () => {
    for (const iso of [
      '2026-12-07T23:30:00.000Z',
      '2026-12-31T23:30:00.000Z',
      '2028-02-29T23:59:00.000Z',
      '2029-02-28T23:30:00.000Z',
    ]) {
      const now = new Date(iso);
      for (const [period, days] of [
        ['7d', 7],
        ['30d', 30],
      ] as const) {
        const range = usageRangeWindow(period, now);
        expect(Date.parse(range.startDate)).toBeLessThanOrEqual(
          now.getTime() - days * 24 * HOUR_MS
        );
        expect(Date.parse(range.endDate)).toBeGreaterThanOrEqual(now.getTime());
      }
      const yearAgo = new Date(now);
      yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
      const year = usageRangeWindow('1y', now);
      const yearStart = Date.parse(year.startDate);
      // Across a leap day the compute charges limit wins over the extra hour.
      if (Date.parse(year.endDate) - yearStart < 366 * 24 * HOUR_MS) {
        expect(yearStart).toBeLessThanOrEqual(yearAgo.getTime());
      }
    }
  });

  test('keeps an end that is exactly on an hour boundary', () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    expect(usageRangeWindow('7d', now).endDate).toBe('2026-12-07T10:00:00.000Z');
  });

  test('returns the same range for every moment within an hour', () => {
    const first = usageRangeWindow('30d', new Date('2026-12-07T10:00:00.001Z'));
    const last = usageRangeWindow('30d', new Date('2026-12-07T11:00:00.000Z'));
    expect(last).toEqual(first);
  });

  test('starts today at UTC midnight and ends at the next whole hour', () => {
    expect(usageRangeWindow('today', new Date('2026-12-07T10:25:00.000Z'))).toEqual({
      startDate: '2026-12-07T00:00:00.000Z',
      endDate: '2026-12-07T11:00:00.000Z',
    });
  });

  test('keeps today anchored to the current day in its last hour', () => {
    expect(usageRangeWindow('today', new Date('2026-12-07T23:30:00.000Z'))).toEqual({
      startDate: '2026-12-07T00:00:00.000Z',
      endDate: '2026-12-08T00:00:00.000Z',
    });
  });

  test('never returns an empty window for today at UTC midnight', () => {
    const range = usageRangeWindow('today', new Date('2026-12-07T00:00:00.000Z'));
    expect(Date.parse(range.endDate) - Date.parse(range.startDate)).toBe(HOUR_MS);
  });

  test('leaves yesterday on whole UTC days', () => {
    expect(usageRangeWindow('yesterday', NOW)).toEqual({
      startDate: '2026-12-06T00:00:00.000Z',
      endDate: '2026-12-07T00:00:00.000Z',
    });
  });

  test('keeps a year within the compute charges one-year limit across a leap day', () => {
    const range = usageRangeWindow('1y', new Date('2028-12-07T10:25:00.000Z'));
    expect(Date.parse(range.endDate) - Date.parse(range.startDate)).toBeLessThanOrEqual(
      366 * 24 * HOUR_MS
    );
  });
});

describe('granularity options', () => {
  test('allows hourly or daily for short periods and daily, weekly or monthly for long ones', () => {
    for (const period of ['today', 'yesterday', '7d'] as const) {
      expect(granularityOptionsForPeriod(period)).toEqual(['hour', 'day']);
      expect(defaultGranularityForPeriod(period)).toBe('hour');
    }
    expect(granularityOptionsForPeriod('30d')).toEqual(['day', 'week', 'month']);
    expect(defaultGranularityForPeriod('30d')).toBe('day');
    expect(granularityOptionsForPeriod('1y')).toEqual(['day', 'week', 'month']);
    expect(defaultGranularityForPeriod('1y')).toBe('month');
  });
});

describe('endOfUtcDay', () => {
  test('snaps a moment to the last millisecond of its UTC day', () => {
    expect(endOfUtcDay(NOW).toISOString()).toBe('2026-12-07T23:59:59.999Z');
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
    expect(isSameUtcDay(NOW, new Date('2026-12-07T23:59:59.999Z'))).toBe(true);
  });

  test('is false across UTC midnight, however close the moments are', () => {
    expect(
      isSameUtcDay(new Date('2026-12-07T23:59:59.999Z'), new Date('2026-12-08T00:00:00.000Z'))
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
