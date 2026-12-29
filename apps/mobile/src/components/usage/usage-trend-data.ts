import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type UsageGranularity } from '@/lib/hooks/usage-window';
import { parseTimestamp } from '@/lib/utils';

export type UsageTimeseries = inferRouterOutputs<MobileRouter>['usageAnalytics']['getTimeseries'];

/** Every metric the usage timeseries procedure can chart. */
const USAGE_METRICS = [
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
] as const;

export type UsageMetric = (typeof USAGE_METRICS)[number];

/** The slice of coverage the trend bucketing reads. */
export type UsageTrendCoverage = Readonly<{
  startDate: string | null;
  endDate: string | null;
}>;

export type UsageTrendRange = Readonly<{ startDate: string; endDate: string }>;

type UsageTrendPoint = {
  datetime: string;
  [key: string]: string | number | null;
};

type UsageTrendData = Readonly<{
  chartData: UsageTrendPoint[];
  seriesKeys: string[];
  otherCount: number;
}>;

const TOP_SERIES = 10;
export const OTHER_KEY = '__other__';
const TOTAL_METRICS = new Set<UsageMetric>([
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
]);

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ZONELESS_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/;

function parseUtcMs(value: string): number {
  const dateOnly = DATE_ONLY_PATTERN.exec(value);
  if (dateOnly !== null) {
    const date = new Date(0);
    date.setUTCFullYear(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    date.setUTCHours(0, 0, 0, 0);
    return date.getTime();
  }
  const zoneless = ZONELESS_DATETIME_PATTERN.exec(value);
  if (zoneless !== null) {
    const date = new Date(0);
    date.setUTCFullYear(Number(zoneless[1]), Number(zoneless[2]) - 1, Number(zoneless[3]));
    const fraction = (zoneless[7] ?? '0').padEnd(3, '0').slice(0, 3);
    date.setUTCHours(
      Number(zoneless[4]),
      Number(zoneless[5]),
      Number(zoneless[6] ?? '0'),
      Number(fraction)
    );
    return date.getTime();
  }
  return parseTimestamp(value).getTime();
}

function bucketStart(ms: number, granularity: UsageGranularity): Date {
  const date = new Date(ms);
  date.setUTCMinutes(0, 0, 0);
  if (granularity === 'hour') {
    return date;
  }
  date.setUTCHours(0, 0, 0, 0);
  if (granularity === 'week') {
    const offset = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - offset);
  } else if (granularity === 'month') {
    date.setUTCDate(1);
  }
  return date;
}

function addGranularity(date: Date, granularity: UsageGranularity): Date {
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

function bucketKey(date: Date, granularity: UsageGranularity): string {
  const iso = date.toISOString();
  return granularity === 'hour' ? `${iso.slice(0, 10)} ${iso.slice(11, 19)}` : iso.slice(0, 10);
}

function normalizedPointKey(value: string, granularity: UsageGranularity): string {
  const at = parseUtcMs(value);
  return Number.isFinite(at) ? bucketKey(bucketStart(at, granularity), granularity) : value;
}

/**
 * Builds the chart rows for a timeseries response: gap-fills empty buckets,
 * ranks series by their total and folds any overflow past the top ten into
 * `Other` for total metrics. Rates and averages have no meaningful sum across
 * series, so they keep a null gap and never roll into `Other`.
 */
// eslint-disable-next-line max-params -- the positional arguments preserve the existing call contract
export function buildTrendData(
  data: UsageTimeseries | undefined,
  metric: UsageMetric,
  dateRange: UsageTrendRange,
  coverage: UsageTrendCoverage | null | undefined
): UsageTrendData {
  if (data === undefined || data.timeseries.length === 0) {
    return { chartData: [], seriesKeys: [], otherCount: 0 };
  }
  const { timeseries, effectiveGranularity: granularity } = data;
  const split = timeseries.some(point => point.label);
  const keyFor = (point: UsageTimeseries['timeseries'][number]) =>
    split ? (point.label ?? '') : 'value';

  // Rank before filling gaps, so empty buckets never introduce a series.
  const totals = new Map<string, number>();
  for (const point of timeseries) {
    const key = keyFor(point);
    totals.set(key, (totals.get(key) ?? 0) + point.value);
  }
  const ranked = [...totals].sort((a, b) => b[1] - a[1]);
  const seriesKeys = ranked.slice(0, TOP_SERIES).map(([key]) => key);
  const otherCount = ranked.length - seriesKeys.length;
  // Averages and rates of several series cannot be added up, so they get no Other series.
  const hasOther = otherCount > 0 && TOTAL_METRICS.has(metric);
  if (hasOther) {
    seriesKeys.push(OTHER_KEY);
  }

  const byDatetime = new Map<string, Map<string, number>>();
  for (const point of timeseries) {
    const key = keyFor(point);
    const listed = seriesKeys.includes(key);
    if (listed || hasOther) {
      const displayKey = listed ? key : OTHER_KEY;
      const datetime = normalizedPointKey(point.datetime, granularity);
      const row = byDatetime.get(datetime) ?? new Map<string, number>();
      row.set(displayKey, (row.get(displayKey) ?? 0) + point.value);
      byDatetime.set(datetime, row);
    }
  }

  // The API returns ordered, sparse UTC buckets. Until coverage is known, fill
  // only between observed points. Never trim actual usage to stale coverage.
  const first = timeseries[0];
  const last = timeseries.at(-1);
  if (first === undefined || last === undefined) {
    return { chartData: [], seriesKeys: [], otherCount: 0 };
  }
  let start = parseUtcMs(first.datetime);
  let end = parseUtcMs(last.datetime) + 1;
  const coverageStartValue = coverage?.startDate;
  const coverageEndValue = coverage?.endDate;
  if (coverageStartValue != null && coverageEndValue != null) {
    const rangeStart = parseUtcMs(dateRange.startDate);
    const rangeEnd = parseUtcMs(dateRange.endDate);
    const coverageStart = parseUtcMs(coverageStartValue);
    const coverageEnd = parseUtcMs(coverageEndValue);
    start = Math.min(start, Math.max(rangeStart, coverageStart));
    end = Math.max(end, Math.min(rangeEnd, coverageEnd));
  }

  // No requests means zero spend or volume, but no sample for averages and rates.
  const missing = TOTAL_METRICS.has(metric) ? 0 : null;
  const chartData: UsageTrendPoint[] = [];
  let bucket = bucketStart(start, granularity);
  while (bucket.getTime() < end) {
    const key = bucketKey(bucket, granularity);
    const row = byDatetime.get(key);
    const point = { datetime: granularity === 'hour' ? bucket.toISOString() : key };
    for (const seriesKey of seriesKeys) {
      Object.assign(point, { [seriesKey]: row?.get(seriesKey) ?? missing });
    }
    chartData.push(point);
    bucket = addGranularity(bucket, granularity);
  }
  return { chartData, seriesKeys, otherCount };
}
