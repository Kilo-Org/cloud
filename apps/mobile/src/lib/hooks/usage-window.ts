// The date window behind the usage screen's 7/30/90 day picker. Pure on
// purpose: the screen's hook imports the app runtime, while the window rule is
// arithmetic and is tested on its own.

/** The sole registry of usage date ranges: value, day count and picker label key. */
export const USAGE_RANGE_OPTIONS = [
  { value: '7d', days: 7, labelKey: 'spendAlerts.window7d' },
  { value: '30d', days: 30, labelKey: 'spendAlerts.window30d' },
  { value: '90d', days: 90, labelKey: 'usage.range90d' },
] as const;

export type UsageRange = (typeof USAGE_RANGE_OPTIONS)[number]['value'];

export const DEFAULT_USAGE_RANGE: UsageRange = '30d';

/** A half-open window of UTC-day-aligned boundaries, as ISO strings. */
export type UsageWindow = { startDate: string; endDate: string };

/**
 * The window a range stands for: whole UTC days up to today, which is the day
 * bucketing the server uses. The last day stays partial, so a spend made a
 * minute ago is on the chart.
 */
export function usageRangeWindow(range: UsageRange, now: Date = new Date()): UsageWindow {
  const option =
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === range) ??
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === DEFAULT_USAGE_RANGE) ??
    USAGE_RANGE_OPTIONS[0];
  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - (option.days - 1));
  start.setUTCHours(0, 0, 0, 0);
  return { startDate: start.toISOString(), endDate: now.toISOString() };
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
