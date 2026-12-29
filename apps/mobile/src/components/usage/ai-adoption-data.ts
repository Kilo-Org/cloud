import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { parseTimestamp } from '@/lib/utils';

/** The server's AI adoption payload, derived from the mounted mobile router. */
export type AIAdoptionTimeseries =
  inferRouterOutputs<MobileRouter>['organizations']['usageDetails']['getAIAdoptionTimeseries'];
type AIAdoptionTimeseriesPoint = AIAdoptionTimeseries['timeseries'][number];
type AIAdoptionUserScore = AIAdoptionTimeseries['userScores'][number];
export type AIAdoptionTrend = NonNullable<AIAdoptionTimeseries['weeklyTrends']>['total'];

export type AIAdoptionMetric = 'frequency' | 'depth' | 'coverage';
export type AIAdoptionBucketTone = 'danger' | 'warn' | 'info' | 'good' | 'positive';

/** One charted day. Null metric values mark a gap, never a zero score. */
export type AIAdoptionDay = Readonly<{
  datetime: string;
  day: string;
  timestamp: number;
  frequency: number | null;
  depth: number | null;
  coverage: number | null;
  total: number | null;
}>;

export type AIAdoptionHistogramBucket = Readonly<{
  min: number;
  max: number;
  count: number;
  tone: AIAdoptionBucketTone;
}>;

function bucketTone(min: number): AIAdoptionBucketTone {
  if (min < 20) {
    return 'danger';
  }
  if (min < 40) {
    return 'warn';
  }
  if (min < 60) {
    return 'info';
  }
  if (min < 80) {
    return 'good';
  }
  return 'positive';
}

/**
 * Transform the daily UTC series into chart days. A day is scored only when
 * frequency, depth and coverage are all present; a partial or empty day stays
 * a gap so it neither paints a bar nor reads as a zero.
 */
export function buildAIAdoptionChartData(
  timeseries: readonly AIAdoptionTimeseriesPoint[]
): AIAdoptionDay[] {
  return timeseries.map(point => {
    const timestamp = parseTimestamp(point.datetime).getTime();
    const day = point.datetime.slice(0, 10);
    if (point.frequency === null || point.depth === null || point.coverage === null) {
      return {
        datetime: point.datetime,
        day,
        timestamp,
        frequency: null,
        depth: null,
        coverage: null,
        total: null,
      };
    }
    return {
      datetime: point.datetime,
      day,
      timestamp,
      frequency: Math.round(point.frequency),
      depth: Math.round(point.depth),
      coverage: Math.round(point.coverage),
      total: Math.round(point.frequency + point.depth + point.coverage),
    };
  });
}

/**
 * The score of the latest day that actually had activity. Trailing days with no
 * activity are gaps and are skipped; null means the period has no scored day.
 */
export function latestAIAdoptionScore(days: readonly AIAdoptionDay[]): number | null {
  for (let index = days.length - 1; index >= 0; index -= 1) {
    const day = days[index];
    if (day !== undefined && day.total !== null) {
      return day.total;
    }
  }
  return null;
}

/** Twenty five-percent histogram buckets from 0 to 100, inclusive at the top. */
export function buildAIAdoptionHistogram(
  userScores: readonly AIAdoptionUserScore[]
): AIAdoptionHistogramBucket[] {
  const buckets: AIAdoptionHistogramBucket[] = [];
  for (let min = 0; min < 100; min += 5) {
    buckets.push({ min, max: min + 5, count: 0, tone: bucketTone(min) });
  }
  for (const score of userScores) {
    const index = Math.min(Math.max(Math.floor(score.total / 5), 0), buckets.length - 1);
    const bucket = buckets[index];
    if (bucket !== undefined) {
      buckets[index] = { ...bucket, count: bucket.count + 1 };
    }
  }
  return buckets;
}

/** User scores in descending order without mutating the query-cached array. */
export function sortAIAdoptionUserScores(
  userScores: readonly AIAdoptionUserScore[]
): AIAdoptionUserScore[] {
  return [...userScores].sort((left, right) => right.total - left.total);
}
