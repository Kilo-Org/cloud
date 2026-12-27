import { describe, expect, test } from 'vitest';

import { formatCalendarDate } from '@/lib/format';

import {
  buildUsageTrendChart,
  clampGranularityToRange,
  clampSplitByToScope,
  formatUsageAxisLabel,
  formatUsageMetricValue,
  granularityOptionsForRange,
  OTHER_SERIES_KEY,
  splitByOptionsForScope,
  USAGE_METRICS,
  usageGranularityLabelKey,
  usageMetricLabelKey,
  usageSplitByLabelKey,
  usageTrendSeriesLabel,
} from './usage-report-controls.ts';

const DAY_WINDOW = {
  startDate: '2026-12-20T00:00:00.000Z',
  endDate: '2026-12-22T23:59:59.999Z',
};

describe('usage report metric options', () => {
  test('exposes every analytics metric in the web order', () => {
    expect(USAGE_METRICS).toEqual([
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

  test('reuses existing metric and granularity keys where available', () => {
    expect(usageMetricLabelKey('cost')).toBe('common.cost');
    expect(usageMetricLabelKey('inputTokens')).toBe('organization.usageStats.inputTokens');
    expect(usageMetricLabelKey('errorRate')).toBe('usage.report.metrics.errorRate');
    expect(usageGranularityLabelKey('hour')).toBe('usage.breakdown.columnHour');
    expect(usageGranularityLabelKey('day')).toBe('usage.report.granularityDay');
    expect(usageSplitByLabelKey('none')).toBe('usage.breakdown.groupByNone');
  });
});

describe('granularity options per range', () => {
  test('7d offers hour and day', () => {
    expect(granularityOptionsForRange('7d')).toEqual(['hour', 'day']);
  });

  test('30d and 90d offer day, week and month', () => {
    expect(granularityOptionsForRange('30d')).toEqual(['day', 'week', 'month']);
    expect(granularityOptionsForRange('90d')).toEqual(['day', 'week', 'month']);
  });

  test('clamps a selection the new range does not allow back to day', () => {
    expect(clampGranularityToRange('hour', '7d')).toBe('hour');
    expect(clampGranularityToRange('hour', '30d')).toBe('day');
    expect(clampGranularityToRange('week', '7d')).toBe('day');
    expect(clampGranularityToRange('month', '90d')).toBe('month');
  });
});

describe('split-by options per scope', () => {
  const personal = { kind: 'personal' as const };
  const orgWide = {
    kind: 'organization' as const,
    organizationId: 'org-1',
    orgWide: true,
  };
  const orgSelf = {
    kind: 'organization' as const,
    organizationId: 'org-1',
    orgWide: false,
  };
  const allOrganizations = {
    kind: 'all-organizations' as const,
    organizationIds: ['org-1', 'org-2'],
  };

  test('offers none plus the scope dimensions, with user last only for org-wide', () => {
    expect(splitByOptionsForScope(personal)).toEqual([
      'none',
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
    ]);
    expect(splitByOptionsForScope(orgWide)).toEqual([
      'none',
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
      'user',
    ]);
    expect(splitByOptionsForScope(orgSelf)).not.toContain('user');
    expect(splitByOptionsForScope(allOrganizations)).not.toContain('user');
  });

  test('clamps user to none outside a single org-wide scope and keeps valid choices', () => {
    expect(clampSplitByToScope('user', personal)).toBe('none');
    expect(clampSplitByToScope('user', orgWide)).toBe('user');
    expect(clampSplitByToScope('model', personal)).toBe('model');
  });
});

describe('buildUsageTrendChart', () => {
  test('fills an inactive day between two observed days', () => {
    const chart = buildUsageTrendChart({
      points: [
        { datetime: '2026-12-20', value: 10 },
        { datetime: '2026-12-22', value: 30 },
      ],
      metric: 'requests',
      granularity: 'day',
      splitBy: 'none',
      window: DAY_WINDOW,
    });

    expect(chart.buckets).toEqual(['2026-12-20', '2026-12-21', '2026-12-22']);
    expect(chart.series).toEqual([{ key: 'value', label: '', values: [10, 0, 30] }]);
  });

  test('orders split series by total and aligns each value to its bucket', () => {
    const chart = buildUsageTrendChart({
      points: [
        { datetime: '2026-12-20', label: 'slow', value: 2 },
        { datetime: '2026-12-20', label: 'fast', value: 5 },
        { datetime: '2026-12-22', label: 'fast', value: 1 },
      ],
      metric: 'requests',
      granularity: 'day',
      splitBy: 'model',
      window: DAY_WINDOW,
    });

    expect(chart.series.map(series => series.key)).toEqual(['fast', 'slow']);
    expect(chart.series[0]?.values).toEqual([5, 0, 1]);
    expect(chart.series[1]?.values).toEqual([2, 0, 0]);
  });

  test('folds overflow series into Other for additive metrics only', () => {
    const points = Array.from({ length: 12 }, (_, index) => ({
      datetime: '2026-12-20',
      label: `model-${String(index).padStart(2, '0')}`,
      value: index + 1,
    }));
    const additive = buildUsageTrendChart({
      points,
      metric: 'tokens',
      granularity: 'day',
      splitBy: 'model',
      window: DAY_WINDOW,
    });
    expect(additive.series).toHaveLength(11);
    expect(additive.series.at(-1)).toEqual({
      key: OTHER_SERIES_KEY,
      label: '',
      values: [3, 0, 0],
    });

    const average = buildUsageTrendChart({
      points,
      metric: 'errorRate',
      granularity: 'day',
      splitBy: 'model',
      window: DAY_WINDOW,
    });
    expect(average.series).toHaveLength(10);
    expect(average.series.some(series => series.key === OTHER_SERIES_KEY)).toBe(false);
    expect(average.series[0]?.values).toEqual([12, null, null]);
  });

  test('aligns UTC hour buckets across midnight', () => {
    const chart = buildUsageTrendChart({
      points: [{ datetime: '2026-12-21 00:00:00', value: 2 }],
      metric: 'requests',
      granularity: 'hour',
      splitBy: 'none',
      window: {
        startDate: '2026-12-20T23:30:00.000Z',
        endDate: '2026-12-21T01:15:00.000Z',
      },
    });

    expect(chart.buckets).toEqual([
      '2026-12-20 23:00:00',
      '2026-12-21 00:00:00',
      '2026-12-21 01:00:00',
    ]);
    expect(chart.series[0]?.values).toEqual([0, 2, 0]);
  });

  test('keeps an empty chart for no points or uncovered history', () => {
    expect(
      buildUsageTrendChart({
        points: [],
        metric: 'cost',
        granularity: 'day',
        splitBy: 'none',
        window: DAY_WINDOW,
      })
    ).toMatchObject({ buckets: [], series: [] });
    expect(
      buildUsageTrendChart({
        points: [{ datetime: '2026-12-20', value: 5 }],
        metric: 'cost',
        granularity: 'day',
        splitBy: 'none',
        window: null,
      })
    ).toMatchObject({ buckets: [], series: [] });
  });
});

describe('usage trend labels and values', () => {
  const translate = (key: string): string => {
    if (key === 'usage.report.otherSeries') {
      return 'Other series';
    }
    if (key === 'usage.unattributed') {
      return 'Unattributed';
    }
    return key;
  };

  test('names a single metric, an Other bucket and an unattributed split', () => {
    expect(usageTrendSeriesLabel({ key: 'value', label: '' }, 'Cost', translate)).toBe('Cost');
    expect(usageTrendSeriesLabel({ key: OTHER_SERIES_KEY, label: '' }, 'Cost', translate)).toBe(
      'Other series'
    );
    expect(usageTrendSeriesLabel({ key: '', label: '' }, 'Cost', translate)).toBe('Unattributed');
    expect(usageTrendSeriesLabel({ key: 'model-a', label: 'Model A' }, 'Cost', translate)).toBe(
      'Model A'
    );
  });

  test('formats each metric in its own unit', () => {
    expect(formatUsageMetricValue('cost', 2_000_000, 'en')).toBe('$2.00');
    expect(formatUsageMetricValue('costPerRequest', 2_500, 'en')).toBe('$0.0025');
    expect(formatUsageMetricValue('errorRate', 0.1234, 'en')).toBe('12.3%');
    expect(formatUsageMetricValue('avgLatencyMs', 1_500, 'en')).toBe('1.50s');
    expect(formatUsageMetricValue('avgLatencyMs', 250, 'en')).toBe('250ms');
    expect(formatUsageMetricValue('outputInputRatio', 1.5, 'en')).toBe('1.50x');
    expect(formatUsageMetricValue('requests', 12, 'en')).toBe('12');
  });

  test('formats day and hour axis labels differently', () => {
    expect(formatUsageAxisLabel('2026-12-24', 'day', 'en')).toBe(
      formatCalendarDate('2026-12-24', 'en')
    );
    const hour = formatUsageAxisLabel('2026-12-24 14:00:00', 'hour', 'en');
    expect(hour).toContain('24');
    expect(hour).not.toBe(formatCalendarDate('2026-12-24', 'en'));
  });
});
