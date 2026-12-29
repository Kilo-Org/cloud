import { COMPUTE_CHARGES_MAX_RANGE_MS } from '@kilocode/app-shared/cloud-agent';
import { describe, expect, test } from 'vitest';

import {
  clampWindowToCoverage,
  DEFAULT_USAGE_RANGE,
  defaultGranularityForRange,
  endOfUtcDay,
  fillDailySeries,
  fillUsageSeries,
  granularityOptionsForRange,
  isSameUtcDay,
  USAGE_RANGE_OPTIONS,
  usageRangeWindow,
} from './usage-window';

// 2026-11-12T15:30:00Z: a mid-day moment, so a window that forgot to snap to
// UTC midnight would show up as a different start.
const NOW = new Date('2026-11-12T15:30:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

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

  test('keeps the 90-day range and the 30-day default', () => {
    expect(DEFAULT_USAGE_RANGE).toBe('30d');
    expect(USAGE_RANGE_OPTIONS.map(option => option.value)).toEqual([
      'today',
      'yesterday',
      '7d',
      '30d',
      '90d',
      '1y',
    ]);
  });

  test('90 days spans a quarter of whole days', () => {
    const window = usageRangeWindow('90d', NOW);
    expect(window.startDate).toBe('2026-08-15T00:00:00.000Z');
    // The window covers 90 calendar days: 89 whole days back from today plus
    // today's partial one.
    const days =
      Math.floor(
        (new Date(window.endDate).getTime() - new Date(window.startDate).getTime()) / DAY_MS
      ) + 1;
    expect(days).toBe(90);
  });

  test('today starts at UTC midnight and ends now', () => {
    expect(usageRangeWindow('today', NOW)).toEqual({
      startDate: '2026-11-12T00:00:00.000Z',
      endDate: NOW.toISOString(),
    });
  });

  test('today stays non-empty at UTC midnight', () => {
    const window = usageRangeWindow('today', new Date('2026-11-12T00:00:00.000Z'));
    expect(window.startDate).toBe('2026-11-12T00:00:00.000Z');
    expect(new Date(window.endDate).getTime() - new Date(window.startDate).getTime()).toBe(HOUR_MS);
  });

  test('yesterday is half-open between UTC midnights', () => {
    expect(usageRangeWindow('yesterday', NOW)).toEqual({
      startDate: '2026-11-11T00:00:00.000Z',
      endDate: '2026-11-12T00:00:00.000Z',
    });
  });

  test('1y starts one UTC year back at midnight', () => {
    const window = usageRangeWindow('1y', NOW);
    expect(window.startDate).toBe('2025-11-12T00:00:00.000Z');
    expect(window.endDate).toBe(NOW.toISOString());
  });

  test('1y clamps across a leap day to fit the compute charges limit', () => {
    const now = new Date('2028-12-07T10:25:00.000Z');
    const window = usageRangeWindow('1y', now);
    const span = new Date(window.endDate).getTime() - new Date(window.startDate).getTime();
    expect(span).toBeLessThanOrEqual(COMPUTE_CHARGES_MAX_RANGE_MS);
    expect(window.startDate).toBe('2027-12-08T00:00:00.000Z');
  });
});

describe('granularity mapping', () => {
  test('maps each period to its default bucket width', () => {
    expect(defaultGranularityForRange('today')).toBe('hour');
    expect(defaultGranularityForRange('yesterday')).toBe('hour');
    expect(defaultGranularityForRange('7d')).toBe('hour');
    expect(defaultGranularityForRange('30d')).toBe('day');
    expect(defaultGranularityForRange('90d')).toBe('day');
    expect(defaultGranularityForRange('1y')).toBe('month');
  });

  test('offers the valid bucket widths for each period', () => {
    for (const range of ['today', 'yesterday', '7d'] as const) {
      expect(granularityOptionsForRange(range)).toEqual(['hour', 'day']);
    }
    for (const range of ['30d', '90d', '1y'] as const) {
      expect(granularityOptionsForRange(range)).toEqual(['day', 'week', 'month']);
    }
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

  test('treats a midnight endDate as exclusive and fills one day for yesterday', () => {
    const yesterday = {
      startDate: '2026-11-11T00:00:00.000Z',
      endDate: '2026-11-12T00:00:00.000Z',
    };
    expect(fillDailySeries(yesterday, [{ datetime: '2026-11-11', value: 5 }])).toEqual([
      { datetime: '2026-11-11', value: 5 },
    ]);
  });
});

describe('fillUsageSeries', () => {
  test('fills yesterday with 24 hourly buckets and normalizes backend hour keys', () => {
    const yesterday = {
      startDate: '2026-11-11T00:00:00.000Z',
      endDate: '2026-11-12T00:00:00.000Z',
    };
    const series = fillUsageSeries(
      yesterday,
      [{ datetime: '2026-11-11 05:00:00', value: 8 }],
      'hour'
    );

    expect(series).toHaveLength(24);
    expect(series[0]?.datetime).toBe('2026-11-11T00:00:00.000Z');
    expect(series[5]).toEqual({ datetime: '2026-11-11T05:00:00.000Z', value: 8 });
    expect(series.at(-1)?.datetime).toBe('2026-11-11T23:00:00.000Z');
  });

  test('aligns week buckets to UTC Monday and accepts weekend points', () => {
    const window = {
      startDate: '2026-11-04T00:00:00.000Z',
      endDate: '2026-11-12T15:30:00.000Z',
    };
    const series = fillUsageSeries(window, [{ datetime: '2026-11-08', value: 6 }], 'week');

    expect(series).toEqual([
      { datetime: '2026-11-02', value: 6 },
      { datetime: '2026-11-09', value: 0 },
    ]);
  });

  test('aligns month buckets to the first of the UTC month', () => {
    const window = {
      startDate: '2026-11-04T00:00:00.000Z',
      endDate: '2026-11-12T15:30:00.000Z',
    };
    expect(fillUsageSeries(window, [{ datetime: '2026-11-12', value: 9 }], 'month')).toEqual([
      { datetime: '2026-11-01', value: 9 },
    ]);
  });

  test('excludes a next-month midnight end boundary', () => {
    const window = {
      startDate: '2026-11-01T00:00:00.000Z',
      endDate: '2026-12-01T00:00:00.000Z',
    };
    expect(fillUsageSeries(window, [], 'month').map(point => point.datetime)).toEqual([
      '2026-11-01',
    ]);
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

  test('treats a midnight endDate as exclusive when checking coverage', () => {
    const yesterday = {
      startDate: '2026-11-11T00:00:00.000Z',
      endDate: '2026-11-12T00:00:00.000Z',
    };
    expect(clampWindowToCoverage(yesterday, '2026-11-12T00:00:00.000Z')).toBeNull();
    expect(clampWindowToCoverage(yesterday, '2026-11-12T14:00:00.000Z')).toBeNull();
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
