import { dateTimeFormat } from '@/lib/intl-cache';

const DAY_MS = 24 * 60 * 60 * 1000;

const DAY_PART_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
};

const DAY_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  ...DAY_PART_OPTIONS,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
};

type ZonedDateTimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function zonedDateTimeParts(date: Date, timeZone: string): ZonedDateTimeParts | null {
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const parts = dateTimeFormat('en-US', { ...DAY_TIME_OPTIONS, timeZone }).formatToParts(date);
  const field = (type: 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second') =>
    Number(parts.find(part => part.type === type)?.value);
  const parsed = {
    year: field('year'),
    month: field('month'),
    day: field('day'),
    hour: field('hour'),
    minute: field('minute'),
    second: field('second'),
  };
  return Object.values(parsed).every(value => Number.isFinite(value)) ? parsed : null;
}

function timeZoneOffsetMs(instantMs: number, timeZone: string): number {
  const parts = zonedDateTimeParts(new Date(instantMs), timeZone);
  if (parts === null) {
    return Number.NaN;
  }
  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  return localAsUtc - Math.floor(instantMs / 1000) * 1000;
}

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
 * Whole calendar days from `from`'s local date to `to`'s local date in
 * `timeZone`, positive when `to` is later, `NaN` when either date is unreadable.
 */
export function calendarDaysBetween(from: Date, to: Date, timeZone: string): number {
  return calendarDayIndex(to, timeZone) - calendarDayIndex(from, timeZone);
}

type DayStartBounds = {
  dayStartMs: number;
  nextDayStartMs: number;
};

type DayStartCacheEntry = DayStartBounds & {
  timeZone: string;
  expiresAtMs: number;
};

/** Enough local days for every device and test locale without growing unbounded. */
const DAY_START_CACHE_MAX_ENTRIES = 64;
/** Safety net for zone-rule changes; a local day still invalidates on its own. */
const DAY_START_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const dayStartCache = new Map<string, DayStartCacheEntry>();

function dayStartCacheKey(timeZone: string, dayStartMs: number): string {
  return `${timeZone}\u0000${dayStartMs}`;
}

/**
 * Resolve `midnightAsUtc` (a local calendar date at 00:00 expressed as if it
 * were UTC) to the first instant of that local day in `timeZone`.
 *
 * The offset can change at or near midnight itself, so both sides of any
 * transition around the date are sampled instead of iterating one guess to a
 * fixpoint, which can oscillate when local midnight does not exist (for
 * example a zone that springs forward from 00:00 to 01:00). If midnight exists
 * (including twice during a fall-back), the earliest matching instant wins;
 * if it is skipped, the earliest instant that has crossed into the new local
 * day wins.
 */
function localMidnightMs(midnightAsUtc: number, offsetMs: number, timeZone: string): number {
  const offsets = new Set<number>();
  if (Number.isFinite(offsetMs)) {
    offsets.add(offsetMs);
  }
  for (const delta of [-DAY_MS, DAY_MS]) {
    const sampleOffset = timeZoneOffsetMs(midnightAsUtc + delta, timeZone);
    if (Number.isFinite(sampleOffset)) {
      offsets.add(sampleOffset);
    }
  }
  if (offsets.size === 0) {
    return Number.NaN;
  }
  let earliestExactMs: number | undefined = undefined;
  let earliestAfterMs: number | undefined = undefined;
  for (const candidateOffset of offsets) {
    const candidateMs = midnightAsUtc - candidateOffset;
    const parts = zonedDateTimeParts(new Date(candidateMs), timeZone);
    if (parts !== null) {
      const localAsUtcMs = Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second
      );
      if (localAsUtcMs === midnightAsUtc) {
        if (earliestExactMs === undefined || candidateMs < earliestExactMs) {
          earliestExactMs = candidateMs;
        }
      } else if (
        localAsUtcMs > midnightAsUtc &&
        (earliestAfterMs === undefined || candidateMs < earliestAfterMs)
      ) {
        earliestAfterMs = candidateMs;
      }
    }
  }
  if (earliestExactMs !== undefined) {
    return earliestExactMs;
  }
  if (earliestAfterMs !== undefined) {
    return earliestAfterMs;
  }
  return Number.isFinite(offsetMs) ? midnightAsUtc - offsetMs : Number.NaN;
}

function computeDayStartBounds(instantMs: number, timeZone: string): DayStartBounds | null {
  const parts = zonedDateTimeParts(new Date(instantMs), timeZone);
  if (parts === null) {
    return null;
  }
  const offsetAtInstant =
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    Math.floor(instantMs / 1000) * 1000;
  const dayStartMs = localMidnightMs(
    Date.UTC(parts.year, parts.month - 1, parts.day),
    offsetAtInstant,
    timeZone
  );
  const nextDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
  const nextDayStartMs = localMidnightMs(
    Date.UTC(nextDay.getUTCFullYear(), nextDay.getUTCMonth(), nextDay.getUTCDate()),
    offsetAtInstant,
    timeZone
  );
  return { dayStartMs, nextDayStartMs };
}

/**
 * The instant `date`'s local calendar day starts in `timeZone`, or `NaN` when
 * the date or the formatter cannot answer.
 *
 * The zone's offsets on both sides of the date are sampled, so a day on which
 * the zone changed its offset still starts at its own local midnight rather
 * than an hour into or before the date; a skipped local midnight resolves to
 * the first instant of the new day.
 *
 * The day bounds are cached per zone and local day so repeated calls inside
 * the same local day (one per ticker tick per row, including rows showing
 * different dates in the same zone) compare timestamps instead of formatting
 * with `Intl` again. Entries are evicted on TTL expiry or when the bounded
 * cache is full.
 */
export function calendarDayStartMs(date: Date, timeZone: string): number {
  const instantMs = date.getTime();
  if (Number.isNaN(instantMs)) {
    return Number.NaN;
  }
  const nowMs = Date.now();
  for (const [key, cached] of dayStartCache) {
    if (nowMs >= cached.expiresAtMs) {
      dayStartCache.delete(key);
    } else if (
      cached.timeZone === timeZone &&
      instantMs >= cached.dayStartMs &&
      instantMs < cached.nextDayStartMs
    ) {
      // Touch for LRU eviction order.
      dayStartCache.delete(key);
      dayStartCache.set(key, cached);
      return cached.dayStartMs;
    }
  }
  const bounds = computeDayStartBounds(instantMs, timeZone);
  if (bounds === null) {
    return Number.NaN;
  }
  if (dayStartCache.size >= DAY_START_CACHE_MAX_ENTRIES) {
    const oldest = dayStartCache.keys().next().value;
    if (oldest !== undefined) {
      dayStartCache.delete(oldest);
    }
  }
  dayStartCache.set(dayStartCacheKey(timeZone, bounds.dayStartMs), {
    ...bounds,
    timeZone,
    expiresAtMs: nowMs + DAY_START_CACHE_TTL_MS,
  });
  return bounds.dayStartMs;
}
