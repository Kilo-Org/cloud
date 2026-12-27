import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';

import {
  dimensionsForScope,
  type UsageDimension,
  usageDimensionLabelKey,
} from '@/components/usage/usage-filters';
import { scopeIncludesUserDimension, type UsageScope } from '@/components/usage/usage-scope';
import { formatCalendarDate, formatDate, formatNumber } from '@/lib/format';
import { type UsageRange, type UsageWindow } from '@/lib/hooks/usage-window';

import { formatUsageCost, formatUsageCostPrecise } from './usage-format';

export type UsageMetric =
  inferRouterInputs<MobileRouter>['usageAnalytics']['getTimeseries']['metric'];
export type UsageGranularity =
  inferRouterInputs<MobileRouter>['usageAnalytics']['getTimeseries']['granularity'];
export type UsageSplitBy = UsageDimension | 'none';

export const USAGE_METRICS: readonly UsageMetric[] = [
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
];

const METRIC_LABEL_KEYS = {
  cost: 'common.cost',
  requests: 'organization.usageStats.requests',
  tokens: 'codeReviewer.reviewDetail.tokens',
  inputTokens: 'organization.usageStats.inputTokens',
  outputTokens: 'organization.usageStats.outputTokens',
  costPerRequest: 'usage.avgCostPerRequest',
  tokensPerRequest: 'usage.report.metrics.tokensPerRequest',
  errorRate: 'usage.report.metrics.errorRate',
  avgLatencyMs: 'usage.report.metrics.avgLatencyMs',
  avgGenerationTimeMs: 'usage.report.metrics.avgGenerationTimeMs',
  cacheHitRatio: 'usage.report.metrics.cacheHitRatio',
  outputInputRatio: 'usage.report.metrics.outputInputRatio',
} as const satisfies Record<UsageMetric, string>;

export function usageMetricLabelKey(metric: UsageMetric): string {
  return METRIC_LABEL_KEYS[metric];
}

const HOUR_DAY_GRANULARITIES: readonly UsageGranularity[] = ['hour', 'day'];
const DAY_WEEK_MONTH_GRANULARITIES: readonly UsageGranularity[] = ['day', 'week', 'month'];

export function granularityOptionsForRange(range: UsageRange): readonly UsageGranularity[] {
  return range === '7d' ? HOUR_DAY_GRANULARITIES : DAY_WEEK_MONTH_GRANULARITIES;
}

export function clampGranularityToRange(
  granularity: UsageGranularity,
  range: UsageRange
): UsageGranularity {
  return granularityOptionsForRange(range).includes(granularity) ? granularity : 'day';
}

const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.report.granularityDay',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} as const satisfies Record<UsageGranularity, string>;

export function usageGranularityLabelKey(granularity: UsageGranularity): string {
  return GRANULARITY_LABEL_KEYS[granularity];
}

/**
 * Split-by choices in the same order the filters list uses, with the
 * organization-wide User dimension last, matching the web report controls.
 */
export function splitByOptionsForScope(scope: UsageScope): readonly UsageSplitBy[] {
  const options: UsageSplitBy[] = ['none'];
  for (const dimension of dimensionsForScope(scope)) {
    if (dimension !== 'user') {
      options.push(dimension);
    }
  }
  if (scopeIncludesUserDimension(scope)) {
    options.push('user');
  }
  return options;
}

export function clampSplitByToScope(splitBy: UsageSplitBy, scope: UsageScope): UsageSplitBy {
  return splitByOptionsForScope(scope).includes(splitBy) ? splitBy : 'none';
}

export function usageSplitByLabelKey(splitBy: UsageSplitBy): string {
  return splitBy === 'none' ? 'usage.breakdown.groupByNone' : usageDimensionLabelKey(splitBy);
}

type UsageTimeseriesPoint = { datetime: string; value: number; label?: string };

export type UsageTrendSeries = {
  key: string;
  label: string;
  values: readonly (number | null)[];
};

type UsageTrendChart = {
  buckets: readonly string[];
  series: readonly UsageTrendSeries[];
  otherCount: number;
};

export const OTHER_SERIES_KEY = '__other__';
const SINGLE_SERIES_KEY = 'value';
const TOP_SERIES_LIMIT = 10;
const MAX_BUCKETS = 2_000;
const ADDITIVE_METRICS: ReadonlySet<UsageMetric> = new Set<UsageMetric>([
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
]);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function parseBucketDate(datetime: string): Date {
  const [datePart = '', timePart = '00:00:00'] = datetime.split(/[T ]/);
  const [year = 1970, month = 1, day = 1] = datePart.split('-').map(Number);
  const [hour = 0, minute = 0, second = 0] = timePart.replace('Z', '').split(':').map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
}

function formatBucketKey(date: Date, granularity: UsageGranularity): string {
  const day = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  return granularity === 'hour' ? `${day} ${pad2(date.getUTCHours())}:00:00` : day;
}

function floorToBucket(date: Date, granularity: UsageGranularity): Date {
  const floored = new Date(date);
  floored.setUTCMinutes(0, 0, 0);
  if (granularity !== 'hour') {
    floored.setUTCHours(0, 0, 0);
  }
  if (granularity === 'week') {
    const offset = (floored.getUTCDay() + 6) % 7;
    floored.setUTCDate(floored.getUTCDate() - offset);
  }
  if (granularity === 'month') {
    floored.setUTCDate(1);
  }
  return floored;
}

function advanceBucket(date: Date, granularity: UsageGranularity): Date {
  const next = new Date(date);
  if (granularity === 'hour') {
    next.setUTCHours(next.getUTCHours() + 1);
  } else if (granularity === 'day') {
    next.setUTCDate(next.getUTCDate() + 1);
  } else if (granularity === 'week') {
    next.setUTCDate(next.getUTCDate() + 7);
  } else {
    next.setUTCMonth(next.getUTCMonth() + 1);
  }
  return next;
}

function buildBuckets(
  observed: readonly string[],
  granularity: UsageGranularity,
  window: UsageWindow
): string[] {
  const first = observed[0];
  const last = observed.at(-1);
  if (first === undefined || last === undefined) {
    return [];
  }
  const windowStart = floorToBucket(parseBucketDate(window.startDate), granularity);
  const windowEnd = floorToBucket(parseBucketDate(window.endDate), granularity);
  const observedStart = parseBucketDate(first);
  const observedEnd = parseBucketDate(last);
  let cursor = new Date(Math.min(windowStart.getTime(), observedStart.getTime()));
  const limit = Math.max(windowEnd.getTime(), observedEnd.getTime());
  const buckets: string[] = [];
  while (cursor.getTime() <= limit && buckets.length < MAX_BUCKETS) {
    buckets.push(formatBucketKey(cursor, granularity));
    cursor = advanceBucket(cursor, granularity);
  }
  return buckets;
}

/**
 * Buckets the sparse timeseries response into chart-ready form, preserving
 * series order by total and folding overflow into an Other series for
 * additive metrics.
 */
export function buildUsageTrendChart({
  points,
  metric,
  granularity,
  splitBy,
  window,
}: {
  points: readonly UsageTimeseriesPoint[];
  metric: UsageMetric;
  granularity: UsageGranularity;
  splitBy: UsageSplitBy;
  window?: UsageWindow | null;
}): UsageTrendChart {
  if (points.length === 0 || window === null) {
    return { buckets: [], series: [], otherCount: 0 };
  }
  const split = splitBy !== 'none';
  const totals = new Map<string, number>();
  const normalized = points.map(point => {
    const bucket = formatBucketKey(parseBucketDate(point.datetime), granularity);
    const key = split ? (point.label ?? '') : SINGLE_SERIES_KEY;
    totals.set(key, (totals.get(key) ?? 0) + point.value);
    return { bucket, key, value: point.value };
  });
  const ranked = [...totals.entries()].sort((left, right) => {
    const byTotal = right[1] - left[1];
    if (byTotal !== 0) {
      return byTotal;
    }
    if (left[0] !== right[0]) {
      return left[0] < right[0] ? -1 : 1;
    }
    return 0;
  });
  const topKeys = ranked.slice(0, TOP_SERIES_LIMIT).map(([key]) => key);
  const otherCount = Math.max(ranked.length - topKeys.length, 0);
  const includeOther = otherCount > 0 && ADDITIVE_METRICS.has(metric);
  const listed = new Set(topKeys);
  const seriesKeys = includeOther ? [...topKeys, OTHER_SERIES_KEY] : topKeys;
  const observedBuckets = [...new Set(normalized.map(entry => entry.bucket))].sort();
  const buckets =
    window === undefined ? observedBuckets : buildBuckets(observedBuckets, granularity, window);
  const byBucket = new Map<string, Map<string, number>>();
  for (const entry of normalized) {
    const unmappedKey = includeOther ? OTHER_SERIES_KEY : null;
    const listedKey = listed.has(entry.key) ? entry.key : unmappedKey;
    if (listedKey !== null) {
      const row = byBucket.get(entry.bucket) ?? new Map<string, number>();
      row.set(listedKey, (row.get(listedKey) ?? 0) + entry.value);
      byBucket.set(entry.bucket, row);
    }
  }
  const missing = ADDITIVE_METRICS.has(metric) ? 0 : null;
  const series = seriesKeys.map(key => ({
    key,
    label: key === SINGLE_SERIES_KEY || key === OTHER_SERIES_KEY ? '' : key,
    values: buckets.map(bucket => byBucket.get(bucket)?.get(key) ?? missing),
  }));
  return { buckets, series, otherCount };
}

export function usageTrendSeriesLabel(
  series: Pick<UsageTrendSeries, 'key' | 'label'>,
  metricLabel: string,
  translate: (key: string) => string
): string {
  if (series.key === OTHER_SERIES_KEY) {
    return translate('usage.report.otherSeries');
  }
  if (series.key === SINGLE_SERIES_KEY) {
    return metricLabel;
  }
  return series.label === '' ? translate('usage.unattributed') : series.label;
}

export function formatUsageAxisLabel(
  datetime: string,
  granularity: UsageGranularity,
  locale: string
): string {
  if (granularity === 'hour') {
    return formatDate(parseBucketDate(datetime), locale, {
      timeZone: 'UTC',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }
  return formatCalendarDate(datetime.slice(0, 10), locale);
}

export function formatUsageMetricValue(metric: UsageMetric, value: number, locale: string): string {
  switch (metric) {
    case 'cost': {
      return formatUsageCost(value, locale);
    }
    case 'costPerRequest': {
      return formatUsageCostPrecise(value, locale);
    }
    case 'requests':
    case 'tokens':
    case 'inputTokens':
    case 'outputTokens':
    case 'tokensPerRequest': {
      return formatNumber(value, locale, { notation: 'compact', maximumFractionDigits: 1 });
    }
    case 'errorRate':
    case 'cacheHitRatio': {
      return formatNumber(value, locale, { style: 'percent', maximumFractionDigits: 1 });
    }
    case 'avgLatencyMs':
    case 'avgGenerationTimeMs': {
      return value >= 1000
        ? `${formatNumber(value / 1000, locale, {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}s`
        : `${formatNumber(Math.round(value), locale)}ms`;
    }
    case 'outputInputRatio': {
      return `${formatNumber(value, locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}x`;
    }
    default: {
      return formatNumber(value, locale);
    }
  }
}
