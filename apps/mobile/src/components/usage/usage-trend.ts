/* eslint-disable max-lines -- the trend module owns bucket parsing, gap filling, ranking and metric formatting together. */
// Pure helpers for the usage trend chart: UTC bucket parsing, gap filling,
// series ranking and metric formatting. Kept free of React Native imports so
// the arithmetic and formatting are tested directly.

import { formatNumber } from '@/lib/format';
import { dateTimeFormat, numberFormat } from '@/lib/intl-cache';
import {
  type UsageCostSource,
  type UsageGranularity,
  type UsageMetric,
} from '@/lib/hooks/use-usage-analytics';
import { type UsagePeriod, type UsageWindow } from '@/lib/hooks/usage-window';

import { formatUsageCost, formatUsageCostPrecise } from './usage-format';

export const OTHER_SERIES_KEY = '__other__';
export const UNGROUPED_SERIES_KEY = 'value';

const TOP_SERIES_LIMIT = 10;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Summable measures: an absent bucket is zero, and remaining series may fold into Other. */
const TOTAL_USAGE_METRICS: ReadonlySet<UsageMetric> = new Set<UsageMetric>([
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
]);

/** All twelve trend metrics in display order, checked exhaustively against the procedure union. */
const METRIC_LABEL_KEYS = {
  cost: 'common.cost',
  requests: 'organization.usageStats.requests',
  tokens: 'codeReviewer.reviewDetail.tokens',
  inputTokens: 'organization.usageStats.inputTokens',
  outputTokens: 'organization.usageStats.outputTokens',
  errorRate: 'usage.metrics.errorRate',
  avgLatencyMs: 'usage.metrics.avgLatencyMs',
  avgGenerationTimeMs: 'usage.metrics.avgGenerationTimeMs',
  costPerRequest: 'usage.avgCostPerRequest',
  tokensPerRequest: 'usage.metrics.tokensPerRequest',
  cacheHitRatio: 'usage.metrics.cacheHitRatio',
  outputInputRatio: 'usage.metrics.outputInputRatio',
} as const satisfies Record<UsageMetric, string>;

export const USAGE_TREND_METRICS: readonly UsageMetric[] = Object.keys(
  METRIC_LABEL_KEYS
) as UsageMetric[];

/** The catalog key for a metric; market-estimate cost relabels both cost measures. */
export function usageMetricLabelKey(metric: UsageMetric, costSource: UsageCostSource): string {
  if (costSource === 'market') {
    if (metric === 'cost') {
      return 'usage.metrics.estimatedMarketCost';
    }
    if (metric === 'costPerRequest') {
      return 'usage.metrics.estimatedMarketCostPerRequest';
    }
  }
  return METRIC_LABEL_KEYS[metric];
}

type UsageTrendInputPoint = {
  datetime: string;
  value: number;
  label?: string;
};

type UsageTrendRow = {
  datetime: string;
  timestamp: number;
  values: Readonly<Record<string, number | null>>;
};

type UsageTrendData = {
  rows: readonly UsageTrendRow[];
  seriesKeys: readonly string[];
  otherCount: number;
  hasOther: boolean;
  isSplit: boolean;
};

const EMPTY_TREND: UsageTrendData = {
  rows: [],
  seriesKeys: [],
  otherCount: 0,
  hasOther: false,
  isSplit: false,
};

const BUCKET_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?$/;

/**
 * Parse a SQL/ISO UTC bucket without `new Date(string)`: Hermes does not
 * reliably accept PostgreSQL's `YYYY-MM-DD HH:mm:ss` form, so the components
 * are read explicitly and built through Date.UTC.
 */
function parseUsageBucket(value: string): number | null {
  const match = BUCKET_DATE_PATTERN.exec(value.trim());
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const millisecondGroup = match[7];
  const millisecond = millisecondGroup === undefined ? 0 : Number(millisecondGroup.padEnd(3, '0'));
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  let timestamp: number = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const check = new Date(timestamp);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const sign = match[8];
  if (sign !== undefined) {
    const offsetHours = Number(match[9]);
    const offsetMinutes = Number(match[10]);
    const offsetMs = (offsetHours * 60 + offsetMinutes) * 60 * 1000;
    timestamp += sign === '+' ? -offsetMs : offsetMs;
  }
  return timestamp;
}

/** The latest UTC boundary at or before `timestamp` for the bucket size. */
function floorUsageBucket(timestamp: number, granularity: UsageGranularity): number {
  const date = new Date(timestamp);
  if (granularity === 'hour') {
    return Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      date.getUTCHours()
    );
  }
  if (granularity === 'day') {
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  }
  if (granularity === 'week') {
    const dayOffset = (date.getUTCDay() + 6) % 7;
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - dayOffset);
  }
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function nextUsageBucket(timestamp: number, granularity: UsageGranularity): number {
  if (granularity === 'hour') {
    return timestamp + HOUR_MS;
  }
  if (granularity === 'day') {
    return timestamp + DAY_MS;
  }
  if (granularity === 'week') {
    return timestamp + 7 * DAY_MS;
  }
  const date = new Date(timestamp);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** The bucket key format the API uses: hour timestamps with time, coarser buckets date-only. */
function formatUsageBucketKey(timestamp: number, granularity: UsageGranularity): string {
  const date = new Date(timestamp);
  const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  if (granularity !== 'hour') {
    return day;
  }
  return `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

/** X-axis tick label for one bucket, in UTC so text matches the bucket key. */
// eslint-disable-next-line max-params -- UTC tick formatting takes the bucket, granularity, period and locale together
export function formatUsageBucketTick(
  datetime: string,
  granularity: UsageGranularity,
  period: UsagePeriod,
  locale: string
): string {
  const ms = parseUsageBucket(datetime);
  if (ms === null) {
    return datetime;
  }
  const date = new Date(ms);
  // Keep tick digits on the same numbering system as the chart's formatted
  // values, so a right-to-left locale never mixes numeral families.
  const numberingSystem = numberFormat(locale, {}).resolvedOptions().numberingSystem;
  const format = (options: Intl.DateTimeFormatOptions) =>
    dateTimeFormat(locale, {
      timeZone: 'UTC',
      numberingSystem,
      ...options,
    }).format(date);
  if (granularity === 'hour') {
    if (period === 'today' || period === 'yesterday') {
      return format({ hour: 'numeric', hour12: true });
    }
    return format({ month: 'short', day: 'numeric', hour: 'numeric', hour12: true });
  }
  return format({ month: 'short', day: 'numeric' });
}

/** Format a trend value in the metric's own unit, matching web's usage dashboard. */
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
    return formatNumber(
      value,
      locale,
      value >= 1_000_000 ? { notation: 'compact', maximumFractionDigits: 1 } : {}
    );
  }
  if (metric === 'errorRate' || metric === 'cacheHitRatio') {
    return `${formatNumber(value * 100, locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    })}%`;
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
  if (metric === 'tokensPerRequest') {
    return formatNumber(Math.round(value), locale);
  }
  return `${formatNumber(value, locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}x`;
}

function windowBoundary(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  return parseUsageBucket(value);
}

/**
 * Turn sparse API series into ordered buckets: rank split series by total
 * across observed points, keep the top ten, optionally fold the rest into
 * Other for summable measures, and fill absent buckets with 0 for totals or
 * null for rates/averages so the chart breaks rather than claiming zero.
 */
// eslint-disable-next-line max-params -- ranking, gap filling and window bounds are orthogonal inputs
export function buildUsageTrendSeries(
  points: readonly UsageTrendInputPoint[] | undefined,
  metric: UsageMetric,
  window: UsageWindow | null,
  granularity: UsageGranularity
): UsageTrendData {
  if (points === undefined || points.length === 0) {
    return EMPTY_TREND;
  }

  const parsedPoints: { bucket: number; value: number; key: string }[] = [];
  const isSplit = points.some(point => point.label !== undefined);
  for (const point of points) {
    const timestamp = parseUsageBucket(point.datetime);
    if (timestamp !== null) {
      parsedPoints.push({
        bucket: floorUsageBucket(timestamp, granularity),
        value: point.value,
        key: isSplit ? (point.label ?? '') : UNGROUPED_SERIES_KEY,
      });
    }
  }
  if (parsedPoints.length === 0) {
    return EMPTY_TREND;
  }

  // Rank before filling gaps, so empty buckets never introduce a series.
  const totals = new Map<string, number>();
  for (const point of parsedPoints) {
    totals.set(point.key, (totals.get(point.key) ?? 0) + point.value);
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const topKeys = ranked.slice(0, TOP_SERIES_LIMIT).map(([key]) => key);
  const topKeySet = new Set(topKeys);
  const otherCount = ranked.length - topKeys.length;
  const hasOther = otherCount > 0 && TOTAL_USAGE_METRICS.has(metric);
  const seriesKeys = hasOther ? [...topKeys, OTHER_SERIES_KEY] : topKeys;

  const byBucket = new Map<number, Map<string, number>>();
  let firstBucket = parsedPoints[0]?.bucket ?? 0;
  let lastBucket = firstBucket;
  for (const point of parsedPoints) {
    firstBucket = Math.min(firstBucket, point.bucket);
    lastBucket = Math.max(lastBucket, point.bucket);
    const listed = topKeySet.has(point.key);
    if (listed || hasOther) {
      const displayKey = listed ? point.key : OTHER_SERIES_KEY;
      const row = byBucket.get(point.bucket) ?? new Map<string, number>();
      row.set(displayKey, (row.get(displayKey) ?? 0) + point.value);
      byBucket.set(point.bucket, row);
    }
  }

  const requestedStart = windowBoundary(window?.startDate);
  const requestedEnd = windowBoundary(window?.endDate);
  const start =
    requestedStart === null
      ? firstBucket
      : Math.min(firstBucket, floorUsageBucket(requestedStart, granularity));
  // The window end is exclusive: a bucket starting before it is shown, while a
  // bucket at the boundary itself is not.
  const endExclusive =
    requestedEnd === null ? lastBucket + 1 : Math.max(lastBucket + 1, requestedEnd);
  const missing = TOTAL_USAGE_METRICS.has(metric) ? 0 : null;

  const rows: UsageTrendRow[] = [];
  let cursor = start;
  for (;;) {
    if (cursor >= endExclusive) {
      break;
    }
    const rowValues = byBucket.get(cursor);
    const values: Record<string, number | null> = {};
    for (const key of seriesKeys) {
      values[key] = rowValues?.get(key) ?? missing;
    }
    rows.push({
      datetime: formatUsageBucketKey(cursor, granularity),
      timestamp: cursor,
      values,
    });
    const next = nextUsageBucket(cursor, granularity);
    if (next <= cursor) {
      break;
    }
    cursor = next;
  }

  return { rows, seriesKeys, otherCount, hasOther, isSplit };
}
