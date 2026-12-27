import { describe, expect, test } from 'vitest';

import {
  buildUsageChartSeries,
  clampGranularityForRange,
  formatUsageMetric,
  granularityOptionsForRange,
  groupByOptionsFor,
  METRIC_OPTIONS,
  shouldUseUsageTimeseries,
} from './usage-report-controls.ts';

describe('usage report metric options', () => {
  test('offers every web metrics selector value in display order', () => {
    expect(METRIC_OPTIONS.map(option => option.value)).toEqual([
      'cost',
      'requests',
      'tokens',
      'inputTokens',
      'outputTokens',
      'costPerRequest',
      'tokensPerRequest',
      'errorRate',
      'avgLatencyMs',
      'avgGenerationTimeMs',
      'cacheHitRatio',
      'outputInputRatio',
    ]);
  });
});

describe('range-aware granularity', () => {
  test('offers hourly and daily buckets for the 7-day range', () => {
    expect(granularityOptionsForRange('7d')).toEqual(['hour', 'day']);
  });

  test('offers daily, weekly and monthly buckets for 30 and 90 days', () => {
    expect(granularityOptionsForRange('30d')).toEqual(['day', 'week', 'month']);
    expect(granularityOptionsForRange('90d')).toEqual(['day', 'week', 'month']);
  });

  test('clamps a granularity the next range does not support back to day', () => {
    expect(clampGranularityForRange('7d', 'hour')).toBe('hour');
    expect(clampGranularityForRange('30d', 'hour')).toBe('day');
    expect(clampGranularityForRange('30d', 'week')).toBe('week');
    expect(clampGranularityForRange('7d', 'month')).toBe('day');
  });
});

describe('split-by options', () => {
  test('offers the web grouping options without user outside org-wide scopes', () => {
    expect(groupByOptionsFor(false)).toEqual([
      'none',
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
    ]);
  });

  test('adds the user grouping only when the scope includes other users', () => {
    expect(groupByOptionsFor(true)).toEqual([
      'none',
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
      'user',
    ]);
  });
});

describe('timeseries query selection', () => {
  test('keeps the default dashboard series for basic daily unsplit charts', () => {
    expect(shouldUseUsageTimeseries('cost', 'day', 'none')).toBe(false);
    expect(shouldUseUsageTimeseries('requests', 'day', 'none')).toBe(false);
    expect(shouldUseUsageTimeseries('tokens', 'day', 'none')).toBe(false);
  });

  test('uses the full timeseries procedure for extended metrics, non-daily buckets and splits', () => {
    expect(shouldUseUsageTimeseries('errorRate', 'day', 'none')).toBe(true);
    expect(shouldUseUsageTimeseries('cost', 'week', 'none')).toBe(true);
    expect(shouldUseUsageTimeseries('cost', 'day', 'model')).toBe(true);
  });
});

describe('formatUsageMetric', () => {
  test('formats money metrics at their own precision', () => {
    expect(formatUsageMetric('cost', 5_000_000, 'en')).toBe('$5.00');
    expect(formatUsageMetric('costPerRequest', 2_500, 'en')).toBe('$0.0025');
  });

  test('formats counts, ratios and latencies in the metric unit', () => {
    expect(formatUsageMetric('requests', 2400, 'en')).toBe('2,400');
    expect(formatUsageMetric('tokensPerRequest', 1234.6, 'en')).toBe('1,235');
    expect(formatUsageMetric('errorRate', 0.1234, 'en')).toBe('12.3%');
    expect(formatUsageMetric('cacheHitRatio', 0.5, 'en')).toBe('50.0%');
    expect(formatUsageMetric('avgLatencyMs', 250, 'en')).toBe('250ms');
    expect(formatUsageMetric('avgGenerationTimeMs', 1500, 'en')).toBe('1.50s');
    expect(formatUsageMetric('outputInputRatio', 1.5, 'en')).toBe('1.50x');
  });
});

describe('buildUsageChartSeries', () => {
  test('aggregates labels into one aligned series per label with totals', () => {
    const series = buildUsageChartSeries([
      { datetime: '2026-12-21', value: 1, label: 'model-a' },
      { datetime: '2026-12-21', value: 2, label: 'model-b' },
      { datetime: '2026-12-22', value: 4, label: 'model-a' },
      { datetime: '2026-12-23', value: 3, label: 'model-b' },
    ]);

    expect(series).toEqual([
      {
        key: 'model-a',
        label: 'model-a',
        total: 5,
        points: [
          { datetime: '2026-12-21', value: 1 },
          { datetime: '2026-12-22', value: 4 },
          { datetime: '2026-12-23', value: 0 },
        ],
      },
      {
        key: 'model-b',
        label: 'model-b',
        total: 5,
        points: [
          { datetime: '2026-12-21', value: 2 },
          { datetime: '2026-12-22', value: 0 },
          { datetime: '2026-12-23', value: 3 },
        ],
      },
    ]);
  });

  test('sums bucket values and sorts largest total first for additive metrics', () => {
    const additiveMetrics = ['cost', 'requests', 'tokens', 'inputTokens', 'outputTokens'] as const;
    for (const metric of additiveMetrics) {
      const series = buildUsageChartSeries(
        [
          { datetime: '2026-12-21', value: 2, label: 'model-a' },
          { datetime: '2026-12-21', value: 5, label: 'model-b' },
          { datetime: '2026-12-22', value: 1, label: 'model-a' },
        ],
        metric
      );

      expect(series.map(entry => ({ key: entry.key, total: entry.total }))).toEqual([
        { key: 'model-b', total: 5 },
        { key: 'model-a', total: 3 },
      ]);
    }
  });

  test('omits totals, averages duplicate buckets and sorts by key for non-additive metrics', () => {
    const nonAdditiveMetrics = [
      'costPerRequest',
      'tokensPerRequest',
      'errorRate',
      'avgLatencyMs',
      'avgGenerationTimeMs',
      'cacheHitRatio',
      'outputInputRatio',
    ] as const;

    for (const metric of nonAdditiveMetrics) {
      const series = buildUsageChartSeries(
        [
          { datetime: '2026-12-21', value: 0.4, label: 'model-b' },
          { datetime: '2026-12-22', value: 0.6, label: 'model-b' },
          { datetime: '2026-12-21', value: 0.1, label: 'model-a' },
          { datetime: '2026-12-21', value: 0.3, label: 'model-a' },
        ],
        metric
      );

      expect(series).toEqual([
        {
          key: 'model-a',
          label: 'model-a',
          total: null,
          points: [
            { datetime: '2026-12-21', value: 0.2 },
            { datetime: '2026-12-22', value: 0 },
          ],
        },
        {
          key: 'model-b',
          label: 'model-b',
          total: null,
          points: [
            { datetime: '2026-12-21', value: 0.4 },
            { datetime: '2026-12-22', value: 0.6 },
          ],
        },
      ]);
    }
  });

  test('returns no series for an empty split response', () => {
    expect(buildUsageChartSeries([])).toEqual([]);
  });
});
