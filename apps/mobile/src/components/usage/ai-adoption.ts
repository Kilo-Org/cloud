import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { parseTimestamp } from '@/lib/utils';

export type AIAdoptionTimeseries =
  inferRouterOutputs<MobileRouter>['organizations']['usageDetails']['getAIAdoptionTimeseries'];

type AIAdoptionTimeseriesPoint = AIAdoptionTimeseries['timeseries'][number];
type AIAdoptionUserScore = AIAdoptionTimeseries['userScores'][number];
type AIAdoptionDateRange = Readonly<{ startDate: string; endDate: string }>;

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_RANGE_DAYS = 30;
const HISTOGRAM_BUCKET_COUNT = 20;
const HISTOGRAM_BUCKET_SIZE = 5;

/**
 * Snaps an AI-adoption date range to UTC hour boundaries: the start down, the
 * end up so the current hour's activity stays inside the range. The server
 * applies the same snap, so mounts within one hour share query and cache keys.
 */
export function roundAIAdoptionDateRange(range: AIAdoptionDateRange): AIAdoptionDateRange {
  const start = parseTimestamp(range.startDate).getTime();
  const end = parseTimestamp(range.endDate).getTime();
  return {
    startDate: new Date(Math.floor(start / HOUR_MS) * HOUR_MS).toISOString(),
    endDate: new Date(Math.ceil(end / HOUR_MS) * HOUR_MS).toISOString(),
  };
}

/** The default rolling 30-day window for the organization AI adoption report. */
export function aiAdoptionDateRange(now: Date = new Date()): AIAdoptionDateRange {
  const end = new Date(Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - DEFAULT_RANGE_DAYS);
  return roundAIAdoptionDateRange({ startDate: start.toISOString(), endDate: end.toISOString() });
}

export type AIAdoptionChartPoint = Readonly<{
  datetime: string;
  date: string;
  timestamp: number;
  frequency: number | null;
  depth: number | null;
  coverage: number | null;
  total: number | null;
}>;

/**
 * Normalizes the daily series for the stacked chart. A day with no member
 * activity keeps null component and total scores, so it renders as a gap
 * instead of a zero-score day and never replaces the latest active score.
 */
export function normalizeAIAdoptionPoints(
  timeseries: readonly AIAdoptionTimeseriesPoint[]
): AIAdoptionChartPoint[] {
  return timeseries.map(point => {
    const { frequency, depth, coverage } = point;
    const base = {
      datetime: point.datetime,
      date: point.datetime.slice(0, 10),
      timestamp: parseTimestamp(point.datetime).getTime(),
    };
    if (frequency === null || depth === null || coverage === null) {
      return { ...base, frequency: null, depth: null, coverage: null, total: null };
    }
    return {
      ...base,
      frequency: Math.round(frequency),
      depth: Math.round(depth),
      coverage: Math.round(coverage),
      total: Math.round(frequency + depth + coverage),
    };
  });
}

/** The latest day with member activity, or null when the window holds none. */
export function latestAIAdoptionScore(points: readonly AIAdoptionChartPoint[]): number | null {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const total = points[index]?.total ?? null;
    if (total !== null) {
      return total;
    }
  }
  return null;
}

type AIAdoptionHistogramTone = 'danger' | 'warn' | 'info' | 'good' | 'success';

export type AIAdoptionHistogramBucket = Readonly<{
  range: string;
  min: number;
  max: number;
  count: number;
  tone: AIAdoptionHistogramTone;
}>;

function histogramTone(min: number): AIAdoptionHistogramTone {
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
  return 'success';
}

/** Builds the 20 five-point histogram buckets for the anonymized member scores. */
export function buildAIAdoptionHistogram(
  userScores: readonly AIAdoptionUserScore[]
): AIAdoptionHistogramBucket[] {
  const counts: number[] = [];
  for (let index = 0; index < HISTOGRAM_BUCKET_COUNT; index += 1) {
    counts.push(0);
  }
  for (const user of userScores) {
    const bucketIndex = Math.min(
      Math.max(Math.floor(user.total / HISTOGRAM_BUCKET_SIZE), 0),
      HISTOGRAM_BUCKET_COUNT - 1
    );
    counts[bucketIndex] = (counts[bucketIndex] ?? 0) + 1;
  }

  const buckets: AIAdoptionHistogramBucket[] = [];
  for (let index = 0; index < HISTOGRAM_BUCKET_COUNT; index += 1) {
    const min = index * HISTOGRAM_BUCKET_SIZE;
    buckets.push({
      range: `${min}-${min + HISTOGRAM_BUCKET_SIZE}`,
      min,
      max: min + HISTOGRAM_BUCKET_SIZE,
      count: counts[index] ?? 0,
      tone: histogramTone(min),
    });
  }
  return buckets;
}

/** Copies the scores in descending order without mutating the query result. */
export function sortAIAdoptionUserScores(
  userScores: readonly AIAdoptionUserScore[]
): AIAdoptionUserScore[] {
  return [...userScores].sort((a, b) => b.total - a.total);
}
