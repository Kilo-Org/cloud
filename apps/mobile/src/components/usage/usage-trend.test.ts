import { describe, expect, it } from 'vitest';

import {
  buildUsageTrendData,
  formatUsageBucketLabel,
  formatUsageMetric,
  isTotalMetric,
  normalizeUsageBucketTimestamp,
  OTHER_SERIES_KEY,
  type UsageTimeseriesData,
} from './usage-trend';

const DAY_WINDOW = {
  startDate: '2026-11-10T00:00:00.000Z',
  endDate: '2026-11-12T23:59:59.999Z',
};

function manySeries(count: number): UsageTimeseriesData {
  const timeseries: { datetime: string; value: number; label: string }[] = [];
  for (let index = count; index >= 1; index -= 1) {
    timeseries.push({ datetime: '2026-11-10', value: index, label: `series-${index}` });
  }
  timeseries.push({ datetime: '2026-11-11', value: 5, label: `series-${count}` });
  return { timeseries, effectiveGranularity: 'day' };
}

describe('normalizeUsageBucketTimestamp', () => {
  it('adds a UTC marker to zone-less warehouse hour buckets', () => {
    expect(normalizeUsageBucketTimestamp('2026-11-12 13:00:00')).toBe('2026-11-12T13:00:00Z');
    expect(normalizeUsageBucketTimestamp('2026-11-12T13:00:00')).toBe('2026-11-12T13:00:00Z');
  });

  it('leaves timestamp values that already carry a zone intact', () => {
    expect(normalizeUsageBucketTimestamp('2026-11-12T13:00:00.000Z')).toBe(
      '2026-11-12T13:00:00.000Z'
    );
  });
});

describe('isTotalMetric', () => {
  it('marks additive measures as total and rates or averages as non-additive', () => {
    for (const metric of ['cost', 'requests', 'tokens', 'inputTokens', 'outputTokens'] as const) {
      expect(isTotalMetric(metric)).toBe(true);
    }
    for (const metric of [
      'errorRate',
      'avgLatencyMs',
      'avgGenerationTimeMs',
      'costPerRequest',
      'tokensPerRequest',
      'cacheHitRatio',
      'outputInputRatio',
    ] as const) {
      expect(isTotalMetric(metric)).toBe(false);
    }
  });
});

describe('buildUsageTrendData sparse buckets', () => {
  it('normalizes zone-less hourly buckets and fills every UTC hour in the window', () => {
    const trend = buildUsageTrendData(
      {
        timeseries: [{ datetime: '2026-11-12 13:00:00', value: 4 }],
        effectiveGranularity: 'hour',
      },
      'requests',
      { startDate: '2026-11-12T12:00:00.000Z', endDate: '2026-11-12T15:30:00.000Z' },
      'hour'
    );
    expect(trend.seriesKeys).toEqual(['value']);
    expect(trend.rows.map(row => row.datetime)).toEqual([
      '2026-11-12T12:00:00.000Z',
      '2026-11-12T13:00:00.000Z',
      '2026-11-12T14:00:00.000Z',
      '2026-11-12T15:00:00.000Z',
    ]);
    expect(trend.rows.map(row => row.values.value)).toEqual([0, 4, 0, 0]);
  });

  it('fills total metric gaps with zero and rate metric gaps with null', () => {
    const data: UsageTimeseriesData = {
      timeseries: [{ datetime: '2026-11-11', value: 0.25 }],
      effectiveGranularity: 'day',
    };
    expect(buildUsageTrendData(data, 'requests', DAY_WINDOW).rows).toEqual([
      { datetime: '2026-11-10', values: { value: 0 } },
      { datetime: '2026-11-11', values: { value: 0.25 } },
      { datetime: '2026-11-12', values: { value: 0 } },
    ]);
    expect(buildUsageTrendData(data, 'errorRate', DAY_WINDOW).rows).toEqual([
      { datetime: '2026-11-10', values: { value: null } },
      { datetime: '2026-11-11', values: { value: 0.25 } },
      { datetime: '2026-11-12', values: { value: null } },
    ]);
  });

  it('keeps observed buckets outside the requested window when filling', () => {
    const trend = buildUsageTrendData(
      {
        timeseries: [{ datetime: '2026-11-14', value: 3 }],
        effectiveGranularity: 'day',
      },
      'requests',
      { startDate: '2026-11-10T00:00:00.000Z', endDate: '2026-11-12T23:59:59.999Z' }
    );
    expect(trend.rows.map(row => row.datetime)).toEqual([
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
      '2026-11-14',
    ]);
  });
});

describe('buildUsageTrendData grouping', () => {
  it('folds overflow additive series into Other with zero gaps', () => {
    const trend = buildUsageTrendData(manySeries(12), 'cost', DAY_WINDOW);
    expect(trend.otherCount).toBe(2);
    expect(trend.seriesKeys).toHaveLength(11);
    expect(trend.seriesKeys.at(-1)).toBe(OTHER_SERIES_KEY);
    expect(trend.rows[0]?.values[OTHER_SERIES_KEY]).toBe(3);
    expect(trend.rows[2]?.values['series-12']).toBe(0);
    expect(trend.rows[2]?.values[OTHER_SERIES_KEY]).toBe(0);
  });

  it('keeps ratio and average series unsummed with null gaps and no Other', () => {
    const trend = buildUsageTrendData(manySeries(12), 'errorRate', DAY_WINDOW);
    expect(trend.otherCount).toBe(2);
    expect(trend.seriesKeys).toHaveLength(10);
    expect(trend.seriesKeys).not.toContain(OTHER_SERIES_KEY);
    expect(trend.rows[1]?.values['series-12']).toBe(5);
    expect(trend.rows[0]?.values['series-3']).toBe(3);
    expect(trend.rows[0]?.values['series-1']).toBeUndefined();
    expect(trend.rows[2]?.values['series-12']).toBeNull();
  });

  it('returns an empty trend without data or a covered window', () => {
    expect(
      buildUsageTrendData({ timeseries: [{ datetime: '2026-11-11', value: 1 }] }, 'cost', null)
    ).toEqual({ rows: [], seriesKeys: [], otherCount: 0 });
    expect(buildUsageTrendData(undefined, 'cost', DAY_WINDOW)).toEqual({
      rows: [],
      seriesKeys: [],
      otherCount: 0,
    });
  });
});

describe('formatUsageMetric', () => {
  it('formats each unit with its own locale-aware shape', () => {
    expect(formatUsageMetric('cost', 1_500_000, 'en')).toBe('$1.50');
    expect(formatUsageMetric('costPerRequest', 2_500, 'en')).toBe('$0.0025');
    expect(formatUsageMetric('errorRate', 0.1234, 'en')).toBe('12.3%');
    expect(formatUsageMetric('avgLatencyMs', 250, 'en')).toBe('250ms');
    expect(formatUsageMetric('avgLatencyMs', 1500, 'en')).toBe('1.50s');
    expect(formatUsageMetric('tokensPerRequest', 12.6, 'en')).toBe('13');
    expect(formatUsageMetric('outputInputRatio', 1.5, 'en')).toBe('1.50x');
  });
});

describe('formatUsageBucketLabel', () => {
  it('uses a date label for date-only buckets', () => {
    expect(formatUsageBucketLabel('2026-11-12', 'day', '30d', 'en')).toContain('12');
  });

  it('uses a time label for hourly buckets', () => {
    const label = formatUsageBucketLabel('2026-11-12 13:00:00', 'hour', 'today', 'en');
    expect(label).toContain('1');
    expect(label).not.toContain('2026');
  });
});
