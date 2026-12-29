import { parseTimestamp } from '@kilocode/app-shared/utils';
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { formatCalendarDate, formatDate, formatNumber } from '@/lib/format';
import { type UsageGranularity, type UsageRange, type UsageWindow } from '@/lib/hooks/usage-window';

import { formatUsageCost, formatUsageCostPrecise } from './usage-format';

type UsageDashboardInput = inferRouterInputs<MobileRouter>['usageAnalytics']['getDashboard'];
type UsageMetric = NonNullable<UsageDashboardInput['metric']>;

/** The folded overflow series in a grouped additive chart. */
export const OTHER_SERIES_KEY = '__other__';

const TOP_SERIES = 10;
const TOTAL_METRICS: ReadonlySet<UsageMetric> = new Set([
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
]);

type UsageTrendRawPoint = Readonly<{
  datetime: string;
  value: number;
  label?: string;
}>;

export type UsageTimeseriesData = Readonly<{
  timeseries: readonly UsageTrendRawPoint[];
  effectiveGranularity?: UsageGranularity;
}>;

type UsageTrendRow = Readonly<{
  datetime: string;
  values: Readonly<Record<string, number | null>>;
}>;

export type UsageTrendData = Readonly<{
  rows: readonly UsageTrendRow[];
  seriesKeys: readonly string[];
  otherCount: number;
}>;

const EMPTY_TREND: UsageTrendData = { rows: [], seriesKeys: [], otherCount: 0 };

/** Additive measures fold overflow into Other; rates and averages cannot be summed. */
export function isTotalMetric(metric: UsageMetric): boolean {
  return TOTAL_METRICS.has(metric);
}

/**
 * Normalizes a zone-less warehouse UTC bucket (`YYYY-MM-DD HH:mm:ss` or
 * `YYYY-MM-DDTHH:mm:ss`) so Hermes parses it as UTC rather than local time.
 */
export function normalizeUsageBucketTimestamp(value: string): string {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    return `${trimmed.replace(' ', 'T')}Z`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    return `${trimmed}Z`;
  }
  return trimmed;
}

function bucketStart(date: Date, granularity: UsageGranularity): Date {
  const bucket = new Date(date);
  bucket.setUTCMinutes(0, 0, 0);
  if (granularity === 'hour') {
    return bucket;
  }
  bucket.setUTCHours(0, 0, 0, 0);
  if (granularity === 'day') {
    return bucket;
  }
  if (granularity === 'week') {
    const offset = (bucket.getUTCDay() + 6) % 7;
    bucket.setUTCDate(bucket.getUTCDate() - offset);
    return bucket;
  }
  bucket.setUTCDate(1);
  return bucket;
}

function nextBucket(bucket: Date, granularity: UsageGranularity): Date {
  const next = new Date(bucket);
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

function bucketDate(value: string, granularity: UsageGranularity): Date {
  if (granularity === 'hour') {
    return parseTimestamp(normalizeUsageBucketTimestamp(value));
  }
  const day = value.slice(0, 10);
  return parseTimestamp(`${day}T00:00:00.000Z`);
}

function bucketKey(date: Date, granularity: UsageGranularity): string {
  return granularity === 'hour' ? date.toISOString() : date.toISOString().slice(0, 10);
}

function displayBucket(value: string, granularity: UsageGranularity): string {
  return granularity === 'hour' ? value : value.slice(0, 10);
}

type BucketBounds = Readonly<{ start: Date; endExclusive: Date }>;

function bucketBounds(
  points: readonly UsageTrendRawPoint[],
  window: UsageWindow,
  granularity: UsageGranularity
): BucketBounds | null {
  const windowStart = bucketStart(bucketDate(window.startDate, granularity), granularity);
  const windowEnd = parseTimestamp(window.endDate);
  let start: Date | null = null;
  let lastObserved: Date | null = null;
  for (const point of points) {
    const raw = bucketDate(point.datetime, granularity);
    if (Number.isFinite(raw.getTime())) {
      const bucket = bucketStart(raw, granularity);
      if (start === null || bucket.getTime() < start.getTime()) {
        start = bucket;
      }
      if (lastObserved === null || bucket.getTime() > lastObserved.getTime()) {
        lastObserved = bucket;
      }
    }
  }
  if (start === null || lastObserved === null || !Number.isFinite(windowEnd.getTime())) {
    return null;
  }
  // Never trim observed buckets to a stale window, but still fill the window's
  // own empty buckets on either side of observed usage.
  const boundedStart = windowStart.getTime() < start.getTime() ? windowStart : start;
  const observedEnd = new Date(lastObserved.getTime() + 1);
  const boundedEnd = windowEnd.getTime() > observedEnd.getTime() ? windowEnd : observedEnd;
  return { start: boundedStart, endExclusive: boundedEnd };
}

/**
 * Ranks sparse warehouse series, folds additive overflow into Other, and fills
 * every UTC hour/day/week/month bucket in the window. Total metrics fill gaps
 * with zero; rates and averages keep null gaps so no fabricated zero appears.
 */
// eslint-disable-next-line max-params -- the positional data, metric, window and optional granularity keep the caller contract
export function buildUsageTrendData(
  data: UsageTimeseriesData | undefined,
  metric: UsageMetric,
  window: UsageWindow | null,
  granularityOption?: UsageGranularity
): UsageTrendData {
  if (data === undefined || data.timeseries.length === 0 || window === null) {
    return EMPTY_TREND;
  }
  const granularity = granularityOption ?? data.effectiveGranularity ?? 'day';
  const points = data.timeseries;
  const split = points.some(point => point.label !== undefined && point.label !== '');
  const keyFor = (point: UsageTrendRawPoint) => (split ? (point.label ?? '') : 'value');

  const totals = new Map<string, number>();
  for (const point of points) {
    const key = keyFor(point);
    totals.set(key, (totals.get(key) ?? 0) + point.value);
  }
  const ranked = [...totals].sort((left, right) => right[1] - left[1]);
  const seriesKeys = ranked.slice(0, TOP_SERIES).map(([key]) => key);
  const otherCount = ranked.length - seriesKeys.length;
  const hasOther = otherCount > 0 && isTotalMetric(metric);
  if (hasOther) {
    seriesKeys.push(OTHER_SERIES_KEY);
  }

  const byBucket = new Map<string, Map<string, number>>();
  for (const point of points) {
    const raw = bucketDate(point.datetime, granularity);
    if (Number.isFinite(raw.getTime())) {
      const key = bucketKey(bucketStart(raw, granularity), granularity);
      const seriesKey = keyFor(point);
      const listed = seriesKeys.includes(seriesKey);
      if (listed || hasOther) {
        const displayKey = listed ? seriesKey : OTHER_SERIES_KEY;
        const values = byBucket.get(key) ?? new Map<string, number>();
        values.set(displayKey, (values.get(displayKey) ?? 0) + point.value);
        byBucket.set(key, values);
      }
    }
  }

  const bounds = bucketBounds(points, window, granularity);
  if (bounds === null) {
    return EMPTY_TREND;
  }
  const missing = isTotalMetric(metric) ? 0 : null;
  const rows: UsageTrendRow[] = [];
  let cursor = bounds.start;
  while (cursor.getTime() < bounds.endExclusive.getTime()) {
    const key = bucketKey(cursor, granularity);
    const observed = byBucket.get(key);
    const values: Record<string, number | null> = {};
    for (const seriesKey of seriesKeys) {
      values[seriesKey] = observed?.get(seriesKey) ?? missing;
    }
    rows.push({ datetime: displayBucket(key, granularity), values });
    cursor = nextBucket(cursor, granularity);
  }

  return { rows, seriesKeys, otherCount };
}

/** Locale-aware formatting for each trend metric's own unit. */
export function formatUsageMetric(metric: UsageMetric, value: number, locale: string): string {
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
    case 'outputTokens': {
      return formatNumber(value, locale, { notation: 'compact', maximumFractionDigits: 1 });
    }
    case 'errorRate':
    case 'cacheHitRatio': {
      return formatNumber(value, locale, { style: 'percent', maximumFractionDigits: 1 });
    }
    case 'avgLatencyMs':
    case 'avgGenerationTimeMs': {
      if (value >= 1000) {
        return `${formatNumber(value / 1000, locale, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}s`;
      }
      return `${formatNumber(Math.round(value), locale)}ms`;
    }
    case 'tokensPerRequest': {
      return formatNumber(Math.round(value), locale);
    }
    case 'outputInputRatio': {
      return `${formatNumber(value, locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}x`;
    }
    default: {
      return String(value);
    }
  }
}

/** Axis label for a chart bucket: time for hourly buckets, date for date-only. */
// eslint-disable-next-line max-params -- the bucket, granularity, range and locale are independent presentation inputs
export function formatUsageBucketLabel(
  datetime: string,
  granularity: UsageGranularity,
  range: UsageRange | undefined,
  locale: string
): string {
  if (granularity === 'hour') {
    const date = parseTimestamp(normalizeUsageBucketTimestamp(datetime));
    if (range === 'today' || range === 'yesterday') {
      return formatDate(date, locale, { hour: 'numeric' });
    }
    return formatDate(date, locale, { month: 'short', day: 'numeric', hour: 'numeric' });
  }
  return formatCalendarDate(datetime.slice(0, 10), locale);
}
