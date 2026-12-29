// The date window behind the usage screen's period picker. Pure on purpose:
// the screen's hook imports the app runtime, while the window rule is
// arithmetic and is tested on its own.

import { COMPUTE_CHARGES_MAX_RANGE_MS } from '@kilocode/app-shared/cloud-agent';

/** The breakdown screen's 7/30/90-day picker options. */
export const USAGE_RANGE_OPTIONS = [
  { value: '7d', days: 7, labelKey: 'spendAlerts.window7d' },
  { value: '30d', days: 30, labelKey: 'spendAlerts.window30d' },
  { value: '90d', days: 90, labelKey: 'usage.range90d' },
] as const;

/** The usage dashboard's period picker options, matching web's periods. */
export const USAGE_PERIOD_OPTIONS = [
  { value: 'today', labelKey: 'chat.conversationList.today' },
  { value: 'yesterday', labelKey: 'chat.conversationList.yesterday' },
  { value: '7d', labelKey: 'spendAlerts.window7d' },
  { value: '30d', labelKey: 'spendAlerts.window30d' },
  { value: '1y', labelKey: 'usage.period1y' },
] as const;

export type UsageRange =
  | (typeof USAGE_PERIOD_OPTIONS)[number]['value']
  | (typeof USAGE_RANGE_OPTIONS)[number]['value'];

/** Every range value accepted by windows, routes and query parsing. */
const USAGE_RANGE_VALUES = [
  'today',
  'yesterday',
  '7d',
  '30d',
  '90d',
  '1y',
] as const satisfies readonly UsageRange[];

export type UsageGranularity = 'hour' | 'day' | 'week' | 'month';

export const DEFAULT_USAGE_RANGE: UsageRange = '30d';

/** A half-open window of UTC-day-aligned boundaries, as ISO strings. */
export type UsageWindow = { startDate: string; endDate: string };

/** Whether a route value names a supported usage range. */
export function isUsageRange(value: string | undefined): value is UsageRange {
  return value !== undefined && USAGE_RANGE_VALUES.some(range => range === value);
}

function utcDayStart(date: Date): Date {
  const start = new Date(date);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

/**
 * The window a range stands for: whole UTC days up to today, which is the day
 * bucketing the server uses. The last day stays partial, so a spend made a
 * minute ago is on the chart.
 *
 * Yesterday is the one closed window: its end is today's UTC midnight so it
 * contains only yesterday. A one-year window is clamped to the longest range
 * compute charges accepts, including across a leap day.
 */
export function usageRangeWindow(range: UsageRange, now: Date = new Date()): UsageWindow {
  if (range === 'yesterday') {
    const end = utcDayStart(now);
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - 1);
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  const end = new Date(now);
  if (range === 'today') {
    return { startDate: utcDayStart(now).toISOString(), endDate: end.toISOString() };
  }

  if (range === '1y') {
    const start = new Date(now);
    start.setUTCFullYear(start.getUTCFullYear() - 1);
    const earliest = new Date(end.getTime() - COMPUTE_CHARGES_MAX_RANGE_MS);
    if (start.getTime() < earliest.getTime()) {
      start.setTime(earliest.getTime());
    }
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  let days = 30;
  if (range === '7d') {
    days = 7;
  }
  if (range === '90d') {
    days = 90;
  }
  const start = utcDayStart(now);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}

/** Granularity choices the server accepts for a period. */
export function granularityOptionsForRange(range: UsageRange): readonly UsageGranularity[] {
  if (range === 'today' || range === 'yesterday' || range === '7d') {
    return ['hour', 'day'];
  }
  return ['day', 'week', 'month'];
}

/** The granularity a period starts on, matching web's defaults. */
export function defaultGranularityForRange(range: UsageRange): UsageGranularity {
  if (range === 'today' || range === 'yesterday' || range === '7d') {
    return 'hour';
  }
  if (range === '1y') {
    return 'month';
  }
  return 'day';
}

/** Keeps a requested granularity inside the period's concrete choices. */
export function clampGranularityToRange(
  range: UsageRange,
  granularity: UsageGranularity
): UsageGranularity {
  return granularityOptionsForRange(range).includes(granularity)
    ? granularity
    : defaultGranularityForRange(range);
}

/**
 * The part of a window the built history covers, or null when none of it does.
 * Days before the coverage start were never built, so they have no data to
 * show, not zero usage: the window's start moves up to the UTC day holding the
 * coverage start. A null coverage start means nothing is built at all.
 */
export function clampWindowToCoverage(
  window: UsageWindow,
  coverageStart: string | null
): UsageWindow | null {
  if (coverageStart === null) {
    return null;
  }
  const startDay = coverageStart.slice(0, 10);
  if (startDay > window.endDate.slice(0, 10)) {
    return null;
  }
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
