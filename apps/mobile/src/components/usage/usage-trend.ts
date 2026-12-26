import { timestampMs } from '@kilocode/app-shared/utils';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type UsageWindow } from '@/lib/hooks/usage-window';

import { type UsageMetric } from './usage-format';

/** The server's trend response for one metric and optional grouping. */
export type UsageTimeseries = inferRouterOutputs<MobileRouter>['usageAnalytics']['getTimeseries'];

export type UsageTrendDatum = { datetime: string; [key: string]: number | null | string };

export type UsageTrendSeries = Readonly<{
  chartData: readonly UsageTrendDatum[];
  seriesKeys: readonly string[];
  otherCount: number;
}>;

const TOP_SERIES = 10;
export const OTHER_KEY = '__other__';

const ADDITIVE_METRICS: ReadonlySet<UsageMetric> = new Set<UsageMetric>([
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
]);

/** Whether buckets of this metric add up, so missing buckets are zero and overflow folds into Other. */
export function isAdditiveUsageMetric(metric: UsageMetric): boolean {
  return ADDITIVE_METRICS.has(metric);
}

function parseUtc(value: string): number {
  const trimmed = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly !== null) {
    return Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
  }
  const hour = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (hour !== null) {
    return Date.UTC(
      Number(hour[1]),
      Number(hour[2]) - 1,
      Number(hour[3]),
      Number(hour[4]),
      Number(hour[5]),
      Number(hour[6])
    );
  }
  return timestampMs(trimmed) ?? Number.NaN;
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

function dateKey(date: Date): string {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function hourKey(date: Date): string {
  return `${dateKey(date)} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(
    date.getUTCSeconds()
  )}`;
}

function startOfBucket(milliseconds: number, granularity: UsageTimeseries['effectiveGranularity']) {
  const bucket = new Date(milliseconds);
  if (granularity === 'hour') {
    bucket.setUTCMinutes(0, 0, 0);
    return bucket;
  }
  bucket.setUTCHours(0, 0, 0, 0);
  if (granularity === 'week') {
    const offset = (bucket.getUTCDay() + 6) % 7;
    bucket.setUTCDate(bucket.getUTCDate() - offset);
  } else if (granularity === 'month') {
    bucket.setUTCDate(1);
  }
  return bucket;
}

function nextBucket(date: Date, granularity: UsageTimeseries['effectiveGranularity']): Date {
  const next = new Date(date);
  switch (granularity) {
    case 'hour': {
      next.setUTCHours(next.getUTCHours() + 1);
      break;
    }
    case 'day': {
      next.setUTCDate(next.getUTCDate() + 1);
      break;
    }
    case 'week': {
      next.setUTCDate(next.getUTCDate() + 7);
      break;
    }
    case 'month': {
      next.setUTCMonth(next.getUTCMonth() + 1);
      break;
    }
    default: {
      break;
    }
  }
  return next;
}

/**
 * Turns the sparse server trend into ordered UTC buckets with one entry per
 * series. Series are ranked before gaps are filled so empty buckets never
 * introduce a series; the top ten stay distinct, overflow folds into Other for
 * additive metrics, and rates/averages/ratios drop overflow and leave missing
 * buckets null because neither can be added across series.
 */
// eslint-disable-next-line max-params -- the server payload, metric, selected range and coverage are independent inputs
export function buildUsageTrendSeries(
  data: UsageTimeseries | undefined,
  metric: UsageMetric,
  dateRange: UsageWindow,
  coverage: UsageWindow | null | undefined
): UsageTrendSeries {
  if (data === undefined) {
    return { chartData: [], seriesKeys: [], otherCount: 0 };
  }
  const { timeseries, effectiveGranularity: granularity } = data;
  const first = timeseries[0];
  const last = timeseries.at(-1);
  if (first === undefined || last === undefined) {
    return { chartData: [], seriesKeys: [], otherCount: 0 };
  }
  const split = timeseries.some(point => point.label !== undefined && point.label !== '');
  const keyFor = (point: UsageTimeseries['timeseries'][number]) =>
    split ? (point.label ?? '') : 'value';

  const totals = new Map<string, number>();
  for (const point of timeseries) {
    const key = keyFor(point);
    totals.set(key, (totals.get(key) ?? 0) + point.value);
  }
  const ranked = [...totals].sort((a, b) => b[1] - a[1]);
  const seriesKeys = ranked.slice(0, TOP_SERIES).map(([key]) => key);
  const otherCount = ranked.length - seriesKeys.length;
  const additive = isAdditiveUsageMetric(metric);
  const hasOther = otherCount > 0 && additive;
  if (hasOther) {
    seriesKeys.push(OTHER_KEY);
  }

  const byDatetime = new Map<string, Map<string, number>>();
  for (const point of timeseries) {
    const key = keyFor(point);
    const listed = seriesKeys.includes(key);
    if (listed || hasOther) {
      const displayKey = listed ? key : OTHER_KEY;
      const row = byDatetime.get(point.datetime) ?? new Map<string, number>();
      row.set(displayKey, (row.get(displayKey) ?? 0) + point.value);
      byDatetime.set(point.datetime, row);
    }
  }

  // Until coverage is known, fill only between observed points. Never trim
  // actual usage to stale coverage.
  let start = parseUtc(first.datetime);
  let end = parseUtc(last.datetime) + 1;
  if (coverage !== undefined && coverage !== null) {
    start = Math.min(start, Math.max(parseUtc(dateRange.startDate), parseUtc(coverage.startDate)));
    end = Math.max(end, Math.min(parseUtc(dateRange.endDate), parseUtc(coverage.endDate)));
  }

  const missing = additive ? 0 : null;
  const chartData: UsageTrendDatum[] = [];
  let bucket = startOfBucket(start, granularity);
  while (bucket.valueOf() < end) {
    const lookupKey = granularity === 'hour' ? hourKey(bucket) : dateKey(bucket);
    const datetimes = granularity === 'hour' ? bucket.toISOString() : lookupKey;
    const row = byDatetime.get(lookupKey);
    const entry = {
      datetime: datetimes,
      ...Object.fromEntries(
        seriesKeys.map(seriesKey => [seriesKey, row?.get(seriesKey) ?? missing] as const)
      ),
    } satisfies UsageTrendDatum;
    chartData.push(entry);
    bucket = nextBucket(bucket, granularity);
  }
  return { chartData, seriesKeys, otherCount };
}
