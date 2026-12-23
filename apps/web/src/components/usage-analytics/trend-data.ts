import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import utc from 'dayjs/plugin/utc';
import type { DateRange, UsageCoverage } from './hooks';
import type { MetricKey, UsageTimeseries } from './types';

dayjs.extend(utc);
dayjs.extend(isoWeek);

const TOP_SERIES = 10;
export const OTHER_KEY = '__other__';
const TOTAL_METRICS = new Set<MetricKey>([
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
]);

export function buildTrendData(
  data: UsageTimeseries | undefined,
  metric: MetricKey,
  dateRange: DateRange,
  coverage: UsageCoverage | null | undefined
) {
  if (!data || !data.timeseries.length) return { chartData: [], seriesKeys: [], otherCount: 0 };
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
  if (hasOther) seriesKeys.push(OTHER_KEY);

  const byDatetime = new Map<string, Map<string, number>>();
  for (const point of timeseries) {
    const key = keyFor(point);
    const listed = seriesKeys.includes(key);
    if (!listed && !hasOther) continue;
    const displayKey = listed ? key : OTHER_KEY;
    const row = byDatetime.get(point.datetime) ?? new Map<string, number>();
    row.set(displayKey, (row.get(displayKey) ?? 0) + point.value);
    byDatetime.set(point.datetime, row);
  }

  // The API returns ordered, sparse UTC buckets. Until coverage is known, fill
  // only between observed points. Never trim actual usage to stale coverage.
  let start = dayjs.utc(timeseries[0].datetime).valueOf();
  let end = dayjs.utc(timeseries[timeseries.length - 1].datetime).valueOf() + 1;
  if (coverage) {
    start = Math.min(
      start,
      Math.max(Date.parse(dateRange.startDate), Date.parse(coverage.startDate))
    );
    end = Math.max(end, Math.min(Date.parse(dateRange.endDate), Date.parse(coverage.endDate)));
  }

  // No requests means zero spend or volume, but no sample for averages and rates.
  const missing = TOTAL_METRICS.has(metric) ? 0 : null;
  const chartData = [];
  let bucket = dayjs.utc(start).startOf(granularity === 'week' ? 'isoWeek' : granularity);
  while (bucket.valueOf() < end) {
    const key = bucket.format(granularity === 'hour' ? 'YYYY-MM-DD HH:mm:ss' : 'YYYY-MM-DD');
    const row = byDatetime.get(key);
    chartData.push({
      datetime: granularity === 'hour' ? bucket.toISOString() : key,
      ...Object.fromEntries(seriesKeys.map(k => [k, row?.get(k) ?? missing])),
    });
    bucket = bucket.add(1, granularity);
  }
  return { chartData, seriesKeys, otherCount };
}
