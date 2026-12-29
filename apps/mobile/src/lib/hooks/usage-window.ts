// The date window behind the usage screen's period picker. Pure on purpose:
// the screen's hook imports the app runtime, while the window rule is
// arithmetic and is tested on its own.

import { timestampMs } from '@kilocode/app-shared/utils';

import { type UsageGranularity } from './use-usage-analytics';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The sole registry of usage date ranges: value, day count and picker label key. */
export const USAGE_RANGE_OPTIONS = [
  { value: '7d', days: 7, labelKey: 'spendAlerts.window7d' },
  { value: '30d', days: 30, labelKey: 'spendAlerts.window30d' },
  { value: '90d', days: 90, labelKey: 'usage.range90d' },
] as const;

export type UsageRange = (typeof USAGE_RANGE_OPTIONS)[number]['value'];

export const DEFAULT_USAGE_RANGE: UsageRange = '30d';

/**
 * The period picker's options: the same 7/30-day entries as the detailed
 * breakdown ranges, plus today, yesterday and a year. Labels reuse the
 * existing catalog keys so period copy stays consistent with the rest of the
 * app.
 */
export const USAGE_PERIOD_OPTIONS = [
  { value: 'today', labelKey: 'chat.conversationList.today' },
  { value: 'yesterday', labelKey: 'chat.conversationList.yesterday' },
  { value: '7d', labelKey: 'spendAlerts.window7d' },
  { value: '30d', labelKey: 'spendAlerts.window30d' },
  { value: '1y', labelKey: 'usage.period1y' },
] as const;

export type UsagePeriod = (typeof USAGE_PERIOD_OPTIONS)[number]['value'];

export type UsagePeriodOrRange = UsagePeriod | UsageRange;

export const DEFAULT_USAGE_PERIOD: UsagePeriod = '30d';

/** A half-open window of UTC-day-aligned boundaries, as ISO strings. */
export type UsageWindow = { startDate: string; endDate: string };

/**
 * The window a range or period stands for. Whole UTC days up to today, which
 * is the day bucketing the server uses. The last day stays partial, so a spend
 * made a minute ago is on the chart. Yesterday is the one closed period: it
 * covers its whole UTC day and ends at today's midnight (exclusive).
 */
export function usageRangeWindow(range: UsagePeriodOrRange, now: Date = new Date()): UsageWindow {
  const todayStart = new Date(now);
  todayStart.setUTCHours(0, 0, 0, 0);

  if (range === 'yesterday') {
    const start = new Date(todayStart);
    start.setUTCDate(start.getUTCDate() - 1);
    return { startDate: start.toISOString(), endDate: todayStart.toISOString() };
  }
  if (range === 'today') {
    const end =
      now.getTime() > todayStart.getTime() ? now : new Date(todayStart.getTime() + DAY_MS);
    return { startDate: todayStart.toISOString(), endDate: end.toISOString() };
  }
  if (range === '1y') {
    // 365 calendar days including today: the same inclusive convention as the
    // registered 7/30/90-day ranges. Elapsed time stays strictly under 365
    // days, so it fits COMPUTE_CHARGES_MAX_RANGE_MS (366 days) even across a
    // leap year. The explicit day arithmetic avoids setUTCFullYear treating a
    // leap day as an extra calendar day.
    const start = new Date(todayStart);
    start.setUTCDate(start.getUTCDate() - 364);
    const end = now.getTime() > start.getTime() ? now : new Date(start.getTime() + DAY_MS);
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  const option =
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === range) ??
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === DEFAULT_USAGE_RANGE) ??
    USAGE_RANGE_OPTIONS[0];
  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - (option.days - 1));
  start.setUTCHours(0, 0, 0, 0);
  const end = now.getTime() > start.getTime() ? now : new Date(start.getTime() + DAY_MS);
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}

/** The window for one picker period; same rule as {@link usageRangeWindow}. */
export function usagePeriodWindow(period: UsagePeriodOrRange, now: Date = new Date()): UsageWindow {
  return usageRangeWindow(period, now);
}

/** Granularities the period allows: fine buckets for short periods, coarse for long ones. */
export function granularityOptionsForPeriod(
  period: UsagePeriodOrRange
): readonly UsageGranularity[] {
  if (period === 'today' || period === 'yesterday' || period === '7d') {
    return ['hour', 'day'];
  }
  return ['day', 'week', 'month'];
}

/** The granularity selected when a period is chosen. */
export function defaultGranularityForPeriod(period: UsagePeriodOrRange): UsageGranularity {
  if (period === 'today' || period === 'yesterday' || period === '7d') {
    return 'hour';
  }
  if (period === '30d' || period === '90d') {
    return 'day';
  }
  return 'month';
}

/** Clamps a granularity choice to one the current period supports. */
export function resolveGranularityForPeriod(
  period: UsagePeriodOrRange,
  granularity: UsageGranularity
): UsageGranularity {
  return granularityOptionsForPeriod(period).includes(granularity)
    ? granularity
    : defaultGranularityForPeriod(period);
}

/**
 * The detailed breakdown only understands the 7/30/90-day ranges. A period
 * handoff maps today/yesterday onto the week and a year onto the quarter, so
 * the shared breakdown URL stays unchanged.
 */
export function toUsageRange(period: UsagePeriodOrRange): UsageRange {
  if (period === '7d' || period === '30d' || period === '90d') {
    return period;
  }
  return period === '1y' ? '90d' : '7d';
}

/**
 * The part of a window the built history covers, or null when none of it does.
 * Days before the coverage start were never built, so they have no data to
 * show, not zero usage: the window's start moves up to the UTC day holding the
 * coverage start. A null coverage start means nothing is built at all. A
 * coverage start at or after the window's exclusive end covers none of it, so
 * a closed window like yesterday never reads today's midnight as covered.
 */
export function clampWindowToCoverage(
  window: UsageWindow,
  coverageStart: string | null
): UsageWindow | null {
  if (coverageStart === null) {
    return null;
  }
  const coverageStartMs = timestampMs(coverageStart);
  const windowEndMs = timestampMs(window.endDate);
  if (coverageStartMs === null || windowEndMs === null || coverageStartMs >= windowEndMs) {
    return null;
  }
  const startDay = coverageStart.slice(0, 10);
  if (startDay <= window.startDate.slice(0, 10)) {
    return window;
  }
  return { startDate: `${startDay}T00:00:00.000Z`, endDate: window.endDate };
}

/**
 * Whether two moments fall on the same UTC bucketing day, the granularity the
 * window is asked for.
 */
export function isSameUtcDay(a: Date, b: Date): boolean {
  return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
}

/**
 * The end of the UTC day holding `now`. Usage query keys include the window's
 * end date, so snapping to the day boundary lets remounts and sibling hooks on
 * the same UTC day share one cached query instead of fragmenting on the
 * millisecond they mounted.
 */
export function endOfUtcDay(now: Date): Date {
  const end = new Date(now);
  end.setUTCHours(23, 59, 59, 999);
  return end;
}

/**
 * The served series widened to the window: the warehouse returns a bucket only
 * for a day that held usage, so placing bars by array index would compress the
 * quiet days and read a 30-day range as a short contiguous run. Every whole UTC
 * day the window covers is present, with zero for a day that reported nothing.
 */
export function fillDailySeries(
  window: UsageWindow,
  points: readonly { datetime: string; value: number }[]
): { datetime: string; value: number }[] {
  const values = new Map<string, number>();
  for (const point of points) {
    const day = point.datetime.slice(0, 10);
    values.set(day, (values.get(day) ?? 0) + point.value);
  }

  const end = window.endDate.slice(0, 10);
  const series: { datetime: string; value: number }[] = [];
  const cursor = new Date(`${window.startDate.slice(0, 10)}T00:00:00.000Z`);
  for (;;) {
    const day = cursor.toISOString().slice(0, 10);
    series.push({ datetime: day, value: values.get(day) ?? 0 });
    if (day >= end) {
      return series;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
}
