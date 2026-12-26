// The date window and granularity rules behind the usage screen's period
// picker. Pure on purpose: the screen's hook imports the app runtime, while the
// window rule is arithmetic and is tested on its own.

import { COMPUTE_CHARGES_MAX_RANGE_MS } from '@kilocode/app-shared/cloud-agent';

/** The sole registry of usage date ranges and their picker label keys. */
export const USAGE_RANGE_OPTIONS = [
  { value: 'today', labelKey: 'chat.conversationList.today' },
  { value: 'yesterday', labelKey: 'chat.conversationList.yesterday' },
  { value: '7d', labelKey: 'usage.range7d' },
  { value: '30d', labelKey: 'usage.range30d' },
  { value: '1y', labelKey: 'usage.range1y' },
] as const;

export type UsageRange = (typeof USAGE_RANGE_OPTIONS)[number]['value'];

export const DEFAULT_USAGE_RANGE: UsageRange = '30d';

export type UsageGranularity = 'hour' | 'day' | 'week' | 'month';

export type UsageCostSource = 'cost' | 'market';

const HOUR_MS = 60 * 60 * 1000;

/** A half-open window of UTC-aligned boundaries, as ISO strings. */
export type UsageWindow = { startDate: string; endDate: string };

/**
 * The window a range stands for, matching web's `periodToDateRange`: day
 * buckets align to UTC midnights, rolling windows end at the next whole UTC
 * hour and start an hour before the period would from that end, and the one
 * year range stays inside the compute charges bound across a leap day.
 */
export function usageRangeWindow(range: UsageRange, now: Date = new Date()): UsageWindow {
  const option =
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === range) ??
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === DEFAULT_USAGE_RANGE) ??
    USAGE_RANGE_OPTIONS[0];
  if (option.value === 'yesterday') {
    const start = new Date(now);
    start.setUTCDate(start.getUTCDate() - 1);
    start.setUTCHours(0, 0, 0, 0);
    const end = new Date(now);
    end.setUTCHours(0, 0, 0, 0);
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  const end = new Date(Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS);
  const start = new Date(end.getTime() - HOUR_MS);
  switch (option.value) {
    case 'today': {
      // Anchored on `now`: the rounded end is tomorrow's midnight in the last hour of the day.
      start.setTime(now.getTime());
      start.setUTCHours(0, 0, 0, 0);
      // Exactly at UTC midnight the end stays put, which would leave today empty.
      if (end.getTime() <= start.getTime()) {
        end.setTime(start.getTime() + HOUR_MS);
      }
      break;
    }
    case '7d': {
      start.setUTCDate(start.getUTCDate() - 7);
      break;
    }
    case '30d': {
      start.setUTCDate(start.getUTCDate() - 30);
      break;
    }
    case '1y': {
      start.setUTCFullYear(start.getUTCFullYear() - 1);
      // Compute charges accept at most 366 days, which the extra hour exceeds across a leap day.
      start.setTime(Math.max(start.getTime(), end.getTime() - COMPUTE_CHARGES_MAX_RANGE_MS));
      break;
    }
    default: {
      break;
    }
  }
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}

/** The granularities the trend chart offers for a period, finest first. */
export function granularityOptionsForPeriod(period: UsageRange): readonly UsageGranularity[] {
  switch (period) {
    case 'today':
    case 'yesterday':
    case '7d': {
      return ['hour', 'day'];
    }
    case '30d':
    case '1y': {
      return ['day', 'week', 'month'];
    }
    default: {
      return ['day', 'week', 'month'];
    }
  }
}

/** The granularity a period opens on; changing period resets to this one. */
export function defaultGranularityForPeriod(period: UsageRange): UsageGranularity {
  switch (period) {
    case 'today':
    case 'yesterday':
    case '7d': {
      return 'hour';
    }
    case '30d': {
      return 'day';
    }
    case '1y': {
      return 'month';
    }
    default: {
      return 'month';
    }
  }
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
 * Whether two moments fall on the same UTC bucketing day.
 */
export function isSameUtcDay(a: Date, b: Date): boolean {
  return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
}

/**
 * The end of the UTC day holding `now`.
 */
export function endOfUtcDay(now: Date): Date {
  const end = new Date(now);
  end.setUTCHours(23, 59, 59, 999);
  return end;
}

/**
 * The served daily series widened to the window: the warehouse returns a bucket
 * only for a day that held usage, so placing bars by array index would compress
 * the quiet days and read a 30-day range as a short contiguous run. Every whole
 * UTC day the window covers is present, with zero for a day that reported nothing.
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
