import { formatNumber } from '@/lib/format';
import { type UsageRange } from '@/lib/hooks/usage-window';

import { type UsageDimension } from './usage-filters';
import { formatUsageCost, formatUsageCostPrecise } from './usage-format';

export const METRIC_OPTIONS = [
  { value: 'cost', labelKey: 'common.cost' },
  { value: 'requests', labelKey: 'organization.usageStats.requests' },
  { value: 'tokens', labelKey: 'codeReviewer.reviewDetail.tokens' },
  { value: 'inputTokens', labelKey: 'organization.usageStats.inputTokens' },
  { value: 'outputTokens', labelKey: 'organization.usageStats.outputTokens' },
  { value: 'costPerRequest', labelKey: 'usage.report.metrics.costPerRequest' },
  { value: 'tokensPerRequest', labelKey: 'usage.report.metrics.tokensPerRequest' },
  { value: 'errorRate', labelKey: 'usage.report.metrics.errorRate' },
  { value: 'avgLatencyMs', labelKey: 'usage.report.metrics.avgLatencyMs' },
  { value: 'avgGenerationTimeMs', labelKey: 'usage.report.metrics.avgGenerationTimeMs' },
  { value: 'cacheHitRatio', labelKey: 'usage.report.metrics.cacheHitRatio' },
  { value: 'outputInputRatio', labelKey: 'usage.report.metrics.outputInputRatio' },
] as const;

export type UsageMetric = (typeof METRIC_OPTIONS)[number]['value'];

export type UsageGranularity = 'hour' | 'day' | 'week' | 'month';
export type UsageSplitBy = UsageDimension | 'none';

export const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.report.day',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const satisfies Record<UsageGranularity, string>;

const SEVEN_DAY_GRANULARITIES: readonly UsageGranularity[] = ['hour', 'day'];
const LONG_RANGE_GRANULARITIES: readonly UsageGranularity[] = ['day', 'week', 'month'];

export function granularityOptionsForRange(range: UsageRange): readonly UsageGranularity[] {
  return range === '7d' ? SEVEN_DAY_GRANULARITIES : LONG_RANGE_GRANULARITIES;
}

export function clampGranularityForRange(
  range: UsageRange,
  granularity: UsageGranularity
): UsageGranularity {
  return granularityOptionsForRange(range).includes(granularity) ? granularity : 'day';
}

const GROUP_BY_BASE_OPTIONS: readonly UsageSplitBy[] = [
  'none',
  'feature',
  'model',
  'mode',
  'inferenceProvider',
  'project',
];
const GROUP_BY_OPTIONS_WITH_USER: readonly UsageSplitBy[] = [...GROUP_BY_BASE_OPTIONS, 'user'];

export function groupByOptionsFor(canGroupByUser: boolean): readonly UsageSplitBy[] {
  return canGroupByUser ? GROUP_BY_OPTIONS_WITH_USER : GROUP_BY_BASE_OPTIONS;
}

const DASHBOARD_METRICS: ReadonlySet<UsageMetric> = new Set(['cost', 'requests', 'tokens']);
const ADDITIVE_METRICS: ReadonlySet<UsageMetric> = new Set([
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
]);

export function shouldUseUsageTimeseries(
  metric: UsageMetric,
  granularity: UsageGranularity,
  splitBy: UsageSplitBy
): boolean {
  return !DASHBOARD_METRICS.has(metric) || granularity !== 'day' || splitBy !== 'none';
}

export function usageMetricLabelKey(metric: UsageMetric): string {
  return METRIC_OPTIONS.find(option => option.value === metric)?.labelKey ?? 'common.cost';
}

export type UsageSeriesPoint = {
  datetime: string;
  value: number;
};

export type UsageTimeseriesPoint = UsageSeriesPoint & {
  label?: string;
};

export type UsageChartSeries = {
  key: string;
  label: string;
  points: readonly UsageSeriesPoint[];
  /** Sum across buckets for additive metrics; null for rates, averages and ratios. */
  total: number | null;
};

/**
 * Aggregate a split timeseries into aligned per-series buckets. Every series
 * covers the same datetimes so a stacked bar compares like with like. Additive
 * metrics carry a summed total and sort largest total first; rates, averages
 * and ratios omit totals (`null`) and sort alphabetically by series key.
 */
export function buildUsageChartSeries(
  points: readonly UsageTimeseriesPoint[],
  metric: UsageMetric = 'cost'
): UsageChartSeries[] {
  if (points.length === 0) {
    return [];
  }
  const additive = ADDITIVE_METRICS.has(metric);
  const datetimes = [...new Set(points.map(point => point.datetime))].sort();
  const bucketsByKey = new Map<string, Map<string, { sum: number; count: number }>>();
  for (const point of points) {
    const key = point.label ?? '';
    let buckets = bucketsByKey.get(key);
    if (buckets === undefined) {
      buckets = new Map();
      bucketsByKey.set(key, buckets);
    }
    const existing = buckets.get(point.datetime);
    if (existing === undefined) {
      buckets.set(point.datetime, { sum: point.value, count: 1 });
    } else {
      existing.sum += point.value;
      existing.count += 1;
    }
  }
  return [...bucketsByKey.entries()]
    .map(([key, buckets]) => {
      let total: number | null = null;
      if (additive) {
        total = 0;
        for (const bucket of buckets.values()) {
          total += bucket.sum;
        }
      }
      return {
        key,
        label: key,
        total,
        points: datetimes.map(datetime => {
          const bucket = buckets.get(datetime);
          if (bucket === undefined) {
            return { datetime, value: 0 };
          }
          return { datetime, value: additive ? bucket.sum : bucket.sum / bucket.count };
        }),
      };
    })
    .sort((a, b) => {
      if (a.total !== null && b.total !== null && b.total !== a.total) {
        return b.total - a.total;
      }
      if (a.key < b.key) {
        return -1;
      }
      if (a.key > b.key) {
        return 1;
      }
      return 0;
    });
}

function formatCount(value: number, locale: string): string {
  return formatNumber(
    value,
    locale,
    value >= 1_000_000 ? { notation: 'compact', maximumFractionDigits: 1 } : {}
  );
}

export function formatUsageMetric(metric: UsageMetric, value: number, locale: string): string {
  if (metric === 'cost') {
    return formatUsageCost(value, locale);
  }
  if (metric === 'costPerRequest') {
    return formatUsageCostPrecise(value, locale);
  }
  if (
    metric === 'requests' ||
    metric === 'tokens' ||
    metric === 'inputTokens' ||
    metric === 'outputTokens'
  ) {
    return formatCount(value, locale);
  }
  if (metric === 'tokensPerRequest') {
    return formatNumber(Math.round(value), locale);
  }
  if (metric === 'errorRate' || metric === 'cacheHitRatio') {
    return formatNumber(value, locale, {
      style: 'percent',
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  }
  if (metric === 'avgLatencyMs' || metric === 'avgGenerationTimeMs') {
    if (value >= 1000) {
      return `${formatNumber(value / 1000, locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}s`;
    }
    return `${formatNumber(Math.round(value), locale)}ms`;
  }
  return `${formatNumber(value, locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}x`;
}
