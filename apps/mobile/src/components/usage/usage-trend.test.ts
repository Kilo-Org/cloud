import { describe, expect, test } from 'vitest';

import {
  buildUsageTrendSeries,
  formatUsageBucketTick,
  formatUsageMetric,
  OTHER_SERIES_KEY,
  USAGE_TREND_METRICS,
  usageMetricLabelKey,
} from './usage-trend';

const DAY_WINDOW = {
  startDate: '2026-12-01T00:00:00.000Z',
  endDate: '2026-12-03T00:00:00.000Z',
};

describe('usage trend metrics', () => {
  test('covers all twelve metrics in display order', () => {
    expect(USAGE_TREND_METRICS).toEqual([
      'cost',
      'requests',
      'tokens',
      'inputTokens',
      'outputTokens',
      'errorRate',
      'avgLatencyMs',
      'avgGenerationTimeMs',
      'costPerRequest',
      'tokensPerRequest',
      'cacheHitRatio',
      'outputInputRatio',
    ]);
  });

  test('market cost basis relabels cost and cost per request only', () => {
    expect(usageMetricLabelKey('cost', 'market')).toBe('usage.metrics.estimatedMarketCost');
    expect(usageMetricLabelKey('costPerRequest', 'market')).toBe(
      'usage.metrics.estimatedMarketCostPerRequest'
    );
    expect(usageMetricLabelKey('tokens', 'market')).toBe('codeReviewer.reviewDetail.tokens');
    expect(usageMetricLabelKey('cost', 'cost')).toBe('common.cost');
  });
});

describe('buildUsageTrendSeries', () => {
  test('parses SQL datetime and date-only buckets as UTC without Date string parsing', () => {
    const hourly = buildUsageTrendSeries(
      [
        { datetime: '2026-12-01 09:00:00', value: 1 },
        { datetime: '2026-12-01 10:00:00', value: 2 },
      ],
      'requests',
      null,
      'hour'
    );
    expect(hourly.rows.map(row => row.datetime)).toEqual([
      '2026-12-01 09:00:00',
      '2026-12-01 10:00:00',
    ]);
    expect(hourly.rows.map(row => row.values.value)).toEqual([1, 2]);

    const daily = buildUsageTrendSeries(
      [
        { datetime: '2026-12-01', value: 3 },
        { datetime: '2026-12-03', value: 4 },
      ],
      'requests',
      DAY_WINDOW,
      'day'
    );
    expect(daily.rows.map(row => row.datetime)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
  });

  test('fills missing total buckets with 0 and rate buckets with null', () => {
    const totals = buildUsageTrendSeries(
      [
        { datetime: '2026-12-01', value: 3 },
        { datetime: '2026-12-03', value: 7 },
      ],
      'cost',
      null,
      'day'
    );
    expect(totals.rows.map(row => row.values.value)).toEqual([3, 0, 7]);

    const rate = buildUsageTrendSeries(
      [
        { datetime: '2026-12-01', value: 300 },
        { datetime: '2026-12-03', value: 700 },
      ],
      'avgLatencyMs',
      null,
      'day'
    );
    expect(rate.rows.map(row => row.values.value)).toEqual([300, null, 700]);
  });

  test('keeps only buckets before the exclusive window end', () => {
    const data = buildUsageTrendSeries(
      [{ datetime: '2026-12-01', value: 5 }],
      'cost',
      DAY_WINDOW,
      'day'
    );
    expect(data.rows.map(row => row.datetime)).toEqual(['2026-12-01', '2026-12-02']);
  });

  test('ranks split series by observed total and folds remaining totals into Other', () => {
    const labels = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'];
    const points = labels.map((label, index) => ({
      datetime: '2026-12-01',
      value: index + 1,
      label,
    }));
    const data = buildUsageTrendSeries(points, 'requests', null, 'day');
    expect(data.isSplit).toBe(true);
    expect(data.seriesKeys).toHaveLength(11);
    expect(data.seriesKeys.slice(0, 3)).toEqual(['l', 'k', 'j']);
    expect(data.seriesKeys.at(-1)).toBe(OTHER_SERIES_KEY);
    expect(data.otherCount).toBe(2);
    expect(data.hasOther).toBe(true);
    expect(data.rows[0]?.values[OTHER_SERIES_KEY]).toBe(3);
  });

  test('does not add an Other series for averages and rates', () => {
    const points = Array.from({ length: 12 }, (_, index) => ({
      datetime: '2026-12-01',
      value: index + 1,
      label: `series-${index}`,
    }));
    const data = buildUsageTrendSeries(points, 'avgLatencyMs', null, 'day');
    expect(data.seriesKeys).toHaveLength(10);
    expect(data.seriesKeys).not.toContain(OTHER_SERIES_KEY);
    expect(data.otherCount).toBe(2);
    expect(data.hasOther).toBe(false);
  });

  test('keeps an empty unattributed split key and uses a single key when ungrouped', () => {
    const split = buildUsageTrendSeries(
      [
        { datetime: '2026-12-01', value: 2, label: 'code-review' },
        { datetime: '2026-12-01', value: 1, label: '' },
      ],
      'cost',
      null,
      'day'
    );
    expect(split.isSplit).toBe(true);
    expect(split.seriesKeys).toEqual(['code-review', '']);

    const ungrouped = buildUsageTrendSeries(
      [{ datetime: '2026-12-01', value: 2 }],
      'cost',
      null,
      'day'
    );
    expect(ungrouped.isSplit).toBe(false);
    expect(ungrouped.seriesKeys).toEqual(['value']);
  });

  test('returns an empty trend when there is no data', () => {
    expect(buildUsageTrendSeries([], 'cost', DAY_WINDOW, 'day')).toEqual({
      rows: [],
      seriesKeys: [],
      otherCount: 0,
      hasOther: false,
      isSplit: false,
    });
  });
});

describe('usage trend formatting', () => {
  test('formats each metric in its own unit', () => {
    expect(formatUsageMetric('cost', 1_500_000, 'en')).toBe('$1.50');
    expect(formatUsageMetric('costPerRequest', 4_300, 'en')).toBe('$0.0043');
    expect(formatUsageMetric('errorRate', 0.1234, 'en')).toBe('12.3%');
    expect(formatUsageMetric('avgLatencyMs', 450, 'en')).toBe('450ms');
    expect(formatUsageMetric('avgLatencyMs', 1500, 'en')).toBe('1.50s');
    expect(formatUsageMetric('outputInputRatio', 2, 'en')).toBe('2.00x');
    expect(formatUsageMetric('tokensPerRequest', 1234.6, 'en')).toBe('1,235');
  });

  test('formats hour ticks with time and day ticks with a date', () => {
    expect(formatUsageBucketTick('2026-12-01 09:00:00', 'hour', 'today', 'en')).toContain('9');
    expect(formatUsageBucketTick('2026-12-01', 'day', '30d', 'en')).toContain('Dec');
  });
});
