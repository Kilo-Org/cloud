import { dateTimeFormat } from '@/lib/intl-cache';

const DAY_MS = 24 * 60 * 60 * 1000;

const DAY_PART_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
};

const DAY_GUARD_PART_OPTIONS: Intl.DateTimeFormatOptions = {
  ...DAY_PART_OPTIONS,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
};

export type CalendarDayCandidate = Readonly<{ index: number; startMs: number }>;

/** How long a computed calendar-day index stays reusable. */
const CALENDAR_DAY_CACHE_TTL_MS = 5 * 60 * 1000;
/** Maximum cached calendar-day indices before the oldest entry is evicted. */
const CALENDAR_DAY_CACHE_MAX_ENTRIES = 256;

type CalendarDayEntry = Readonly<{ index: number; createdAt: number }>;

const calendarDayCache = new Map<string, CalendarDayEntry>();
let activeCalendarTimeZone: string | undefined = undefined;

function cachedCalendarDayIndex(timeZone: string, time: number, now: number): number | undefined {
  if (activeCalendarTimeZone !== timeZone) {
    calendarDayCache.clear();
    activeCalendarTimeZone = timeZone;
  }
  const entry = calendarDayCache.get(`${timeZone}\u0000${time}`);
  if (
    entry === undefined ||
    now < entry.createdAt ||
    now - entry.createdAt >= CALENDAR_DAY_CACHE_TTL_MS
  ) {
    return undefined;
  }
  return entry.index;
}

function cacheCalendarDayIndex(timeZone: string, time: number, entry: CalendarDayEntry): void {
  const key = `${timeZone}\u0000${time}`;
  if (calendarDayCache.has(key)) {
    calendarDayCache.delete(key);
  } else if (calendarDayCache.size >= CALENDAR_DAY_CACHE_MAX_ENTRIES) {
    const oldest = calendarDayCache.keys().next().value;
    if (oldest !== undefined) {
      calendarDayCache.delete(oldest);
    }
  }
  calendarDayCache.set(key, entry);
}

/**
 * The calendar date of `date` in `timeZone`, as a whole number of days from the
 * epoch, so two dates on the same local day compare equal and one local day
 * apart differs by exactly one. Built from the formatted year, month and day, so
 * a day that lost or gained an hour still counts as one day. `NaN` when the date
 * or the formatter cannot answer, which keeps one unreadable row from throwing
 * inside a list.
 */
export function calendarDayIndex(date: Date, timeZone: string): number {
  const time = date.getTime();
  if (Number.isNaN(time)) {
    return Number.NaN;
  }
  const now = Date.now();
  const cached = cachedCalendarDayIndex(timeZone, time, now);
  if (cached !== undefined) {
    return cached;
  }
  const parts = dateTimeFormat('en-US', { ...DAY_PART_OPTIONS, timeZone }).formatToParts(date);
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  for (const part of parts) {
    if (part.type === 'year') {
      year = Number(part.value);
    } else if (part.type === 'month') {
      month = Number(part.value);
    } else if (part.type === 'day') {
      day = Number(part.value);
    }
  }
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return Number.NaN;
  }
  const index = Date.UTC(year, month - 1, day) / DAY_MS;
  cacheCalendarDayIndex(timeZone, time, { index, createdAt: now });
  return index;
}

/**
 * Resolve the local calendar day of `date` together with a candidate UTC start
 * of that day, in a single formatted-parts pass. The candidate is derived from
 * the local wall clock at `date`, so on a day whose offset changed at midnight
 * it can belong to an adjacent local day and must be checked with
 * `isCalendarDayStartInDay` before reusing it as a lower bound.
 */
export function calendarDayCandidate(
  date: Date,
  timeZone: string
): CalendarDayCandidate | undefined {
  const time = date.getTime();
  if (Number.isNaN(time)) {
    return undefined;
  }
  const parts = dateTimeFormat('en-US', { ...DAY_GUARD_PART_OPTIONS, timeZone }).formatToParts(
    date
  );
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  let hour = Number.NaN;
  let minute = Number.NaN;
  let second = Number.NaN;
  for (const part of parts) {
    if (part.type === 'year') {
      year = Number(part.value);
    } else if (part.type === 'month') {
      month = Number(part.value);
    } else if (part.type === 'day') {
      day = Number(part.value);
    } else if (part.type === 'hour') {
      hour = Number(part.value);
    } else if (part.type === 'minute') {
      minute = Number(part.value);
    } else if (part.type === 'second') {
      second = Number(part.value);
    }
  }
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    !Number.isFinite(hour) ||
    !Number.isFinite(minute) ||
    !Number.isFinite(second)
  ) {
    return undefined;
  }
  const dayStartUtc = Date.UTC(year, month - 1, day);
  const offsetMs =
    Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(time / 1000) * 1000;
  const startMs = dayStartUtc - offsetMs;
  if (!Number.isFinite(startMs)) {
    return undefined;
  }
  return { index: dayStartUtc / DAY_MS, startMs };
}

/**
 * Whether `candidate.startMs` really falls on `candidate.index`'s local
 * calendar day in `timeZone`. A candidate that fails this check cannot safely
 * bound the day: a transition at or near midnight moved the offset between the
 * candidate wall clock and the sampled row.
 */
export function isCalendarDayStartInDay(
  candidate: CalendarDayCandidate,
  timeZone: string
): boolean {
  const parts = dateTimeFormat('en-US', { ...DAY_PART_OPTIONS, timeZone }).formatToParts(
    new Date(candidate.startMs)
  );
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  for (const part of parts) {
    if (part.type === 'year') {
      year = Number(part.value);
    } else if (part.type === 'month') {
      month = Number(part.value);
    } else if (part.type === 'day') {
      day = Number(part.value);
    }
  }
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return false;
  }
  return Date.UTC(year, month - 1, day) / DAY_MS === candidate.index;
}

/**
 * Whole calendar days from `from`'s local date to `to`'s local date in
 * `timeZone`, positive when `to` is later, `NaN` when either date is unreadable.
 */
export function calendarDaysBetween(from: Date, to: Date, timeZone: string): number {
  return calendarDayIndex(to, timeZone) - calendarDayIndex(from, timeZone);
}
