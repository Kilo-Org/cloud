// The date windows and bucket filling behind the usage screen. Pure on
// purpose: the screen's hook imports the app runtime, while these rules are
// arithmetic and are tested on their own.

import { COMPUTE_CHARGES_MAX_RANGE_MS } from '@kilocode/app-shared/cloud-agent';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The sole registry of usage date ranges: value and picker label key. */
export const USAGE_RANGE_OPTIONS = [
  { value: 'today', days: 1, labelKey: 'chat.conversationList.today' },
  { value: 'yesterday', days: 1, labelKey: 'chat.conversationList.yesterday' },
  { value: '7d', days: 7, labelKey: 'spendAlerts.window7d' },
  { value: '30d', days: 30, labelKey: 'spendAlerts.window30d' },
  { value: '90d', days: 90, labelKey: 'usage.range90d' },
  { value: '1y', days: 366, labelKey: 'usage.range1y' },
] as const;

export type UsageRange = (typeof USAGE_RANGE_OPTIONS)[number]['value'];

export const DEFAULT_USAGE_RANGE: UsageRange = '30d';

export type UsageGranularity = 'hour' | 'day' | 'week' | 'month';

const DEFAULT_GRANULARITY_BY_RANGE = {
  today: 'hour',
  yesterday: 'hour',
  '7d': 'hour',
  '30d': 'day',
  '90d': 'day',
  '1y': 'month',
} satisfies Record<UsageRange, UsageGranularity>;

/** The default bucket width for a range, matching the web usage dashboard. */
export function defaultGranularityForRange(range: UsageRange): UsageGranularity {
  return DEFAULT_GRANULARITY_BY_RANGE[range];
}

const GRANULARITY_OPTIONS_BY_RANGE = {
  today: ['hour', 'day'],
  yesterday: ['hour', 'day'],
  '7d': ['hour', 'day'],
  '30d': ['day', 'week', 'month'],
  '90d': ['day', 'week', 'month'],
  '1y': ['day', 'week', 'month'],
} satisfies Record<UsageRange, UsageGranularity[]>;

/** The bucket widths the granularity picker offers for a range. */
export function granularityOptionsForRange(range: UsageRange): UsageGranularity[] {
  return GRANULARITY_OPTIONS_BY_RANGE[range];
}

/** A half-open window of UTC-day-aligned boundaries, as ISO strings. */
export type UsageWindow = { startDate: string; endDate: string };

function startOfUtcDay(date: Date): Date {
  const start = new Date(date);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

// Parses the backend's UTC bucket strings ("YYYY-MM-DD HH:MM:SS", date-only
// "YYYY-MM-DD") and ISO instants. Hermes cannot parse those formats reliably
// with Date.parse, and date-only strings must stay in UTC rather than local time.
function parseUtcTimestamp(value: string): number {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      value
    );
  if (match === null) {
    return Number.NaN;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? '0');
  const minute = Number(match[5] ?? '0');
  const second = Number(match[6] ?? '0');
  const millisecond = Number((match[7] ?? '0').padEnd(3, '0').slice(0, 3));
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return Number.NaN;
  }
  let ms = check.getTime();
  const zone = match[8];
  if (zone !== undefined && zone !== 'Z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const offsetMs = (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60 * 1000;
    ms -= sign * offsetMs;
  }
  return ms;
}

/**
 * The window a range stands for. Rolling day ranges keep whole UTC days up to
 * today; today starts at UTC midnight, yesterday is half-open
 * `[yesterday UTC midnight, today UTC midnight)`, and the year window clamps
 * its start to the compute-charges span limit.
 */
export function usageRangeWindow(range: UsageRange, now: Date = new Date()): UsageWindow {
  const option =
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === range) ??
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === DEFAULT_USAGE_RANGE) ??
    USAGE_RANGE_OPTIONS[0];

  if (option.value === 'today') {
    const start = startOfUtcDay(now);
    const end = new Date(now);
    if (end.getTime() <= start.getTime()) {
      end.setTime(start.getTime() + HOUR_MS);
    }
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  if (option.value === 'yesterday') {
    const end = startOfUtcDay(now);
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - 1);
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  if (option.value === '1y') {
    const end = new Date(now);
    const start = startOfUtcDay(now);
    start.setUTCFullYear(start.getUTCFullYear() - 1);
    if (end.getTime() - start.getTime() > COMPUTE_CHARGES_MAX_RANGE_MS) {
      const latestStart =
        Math.ceil((end.getTime() - COMPUTE_CHARGES_MAX_RANGE_MS) / DAY_MS) * DAY_MS;
      start.setTime(latestStart);
    }
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - (option.days - 1));
  start.setUTCHours(0, 0, 0, 0);
  return { startDate: start.toISOString(), endDate: now.toISOString() };
}

function inclusiveEndMs(window: UsageWindow): number {
  const startMs = parseUtcTimestamp(window.startDate);
  const endMs = parseUtcTimestamp(window.endDate);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return Number.NaN;
  }
  // A window that ends exactly on UTC midnight excludes that instant, so
  // yesterday's half-open end fills yesterday only.
  if (endMs > startMs && endMs % DAY_MS === 0) {
    return endMs - 1;
  }
  return endMs;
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
  const lastIncluded = inclusiveEndMs(window);
  if (!Number.isFinite(lastIncluded)) {
    return null;
  }
  const startDay = coverageStart.slice(0, 10);
  const endDay = new Date(lastIncluded).toISOString().slice(0, 10);
  if (startDay > endDay) {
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

function normalizeBucket(datetime: string, granularity: UsageGranularity): string {
  const ms = parseUtcTimestamp(datetime);
  if (!Number.isFinite(ms)) {
    return '';
  }
  const date = new Date(ms);
  if (granularity === 'hour') {
    date.setUTCMinutes(0, 0, 0);
    return date.toISOString();
  }
  date.setUTCHours(0, 0, 0, 0);
  if (granularity === 'week') {
    const offset = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - offset);
  } else if (granularity === 'month') {
    date.setUTCDate(1);
  }
  return date.toISOString().slice(0, 10);
}

function bucketCursor(date: Date, granularity: UsageGranularity): Date {
  const cursor = startOfUtcDay(date);
  if (granularity === 'hour') {
    cursor.setUTCMinutes(0, 0, 0);
  } else if (granularity === 'week') {
    const offset = (cursor.getUTCDay() + 6) % 7;
    cursor.setUTCDate(cursor.getUTCDate() - offset);
  } else if (granularity === 'month') {
    cursor.setUTCDate(1);
  }
  return cursor;
}

function advanceBucket(cursor: Date, granularity: UsageGranularity): void {
  switch (granularity) {
    case 'hour': {
      cursor.setTime(cursor.getTime() + HOUR_MS);
      break;
    }
    case 'day': {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      break;
    }
    case 'week': {
      cursor.setUTCDate(cursor.getUTCDate() + 7);
      break;
    }
    case 'month': {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      break;
    }
    default: {
      break;
    }
  }
}

/**
 * The served series widened to the window: the warehouse returns a bucket only
 * for a bucket that held usage, so placing bars by array index would compress
 * quiet buckets. Every UTC bucket the window covers is present, with zero for a
 * bucket that reported nothing. Hourly buckets use UTC ISO hour strings; day,
 * week (UTC Monday) and month (first of month) buckets use `YYYY-MM-DD`.
 */
export function fillUsageSeries(
  window: UsageWindow,
  points: readonly { datetime: string; value: number }[],
  granularity: UsageGranularity = 'day'
): { datetime: string; value: number }[] {
  const values = new Map<string, number>();
  for (const point of points) {
    const bucket = normalizeBucket(point.datetime, granularity);
    if (bucket !== '') {
      values.set(bucket, (values.get(bucket) ?? 0) + point.value);
    }
  }

  const startMs = parseUtcTimestamp(window.startDate);
  const endMs = inclusiveEndMs(window);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
    return [];
  }

  const cursor = bucketCursor(new Date(startMs), granularity);
  const series: { datetime: string; value: number }[] = [];
  for (;;) {
    const datetime =
      granularity === 'hour' ? cursor.toISOString() : cursor.toISOString().slice(0, 10);
    if (cursor.getTime() > endMs) {
      return series;
    }
    series.push({ datetime, value: values.get(datetime) ?? 0 });
    advanceBucket(cursor, granularity);
  }
}

/**
 * The served day series widened to the window, keeping the original day-key
 * shape for rolling day windows.
 */
export function fillDailySeries(
  window: UsageWindow,
  points: readonly { datetime: string; value: number }[]
): { datetime: string; value: number }[] {
  return fillUsageSeries(window, points, 'day');
}
