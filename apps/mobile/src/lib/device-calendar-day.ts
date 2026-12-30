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

/**
 * The calendar date of `date` in `timeZone`, as a whole number of days from the
 * epoch, so two dates on the same local day compare equal and one local day
 * apart differs by exactly one. Built from the formatted year, month and day, so
 * a day that lost or gained an hour still counts as one day. `NaN` when the date
 * or the formatter cannot answer, which keeps one unreadable row from throwing
 * inside a list.
 */
export function calendarDayIndex(date: Date, timeZone: string): number {
  if (Number.isNaN(date.getTime())) {
    return Number.NaN;
  }
  const parts = dateTimeFormat('en-US', { ...DAY_PART_OPTIONS, timeZone }).formatToParts(date);
  const year = Number(parts.find(part => part.type === 'year')?.value);
  const month = Number(parts.find(part => part.type === 'month')?.value);
  const day = Number(parts.find(part => part.type === 'day')?.value);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return Number.NaN;
  }
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

/**
 * Whole calendar days from `from`'s local date to `to`'s local date in
 * `timeZone`, positive when `to` is later, `NaN` when either date is unreadable.
 */
export function calendarDaysBetween(from: Date, to: Date, timeZone: string): number {
  return calendarDayIndex(to, timeZone) - calendarDayIndex(from, timeZone);
}

/**
 * The instant `date`'s local calendar day starts in `timeZone`, or `NaN` when
 * the date or the formatter cannot answer.
 *
 * The zone's offset is read at the candidate midnight as well as at `date`, so
 * a day on which the zone changed its offset still starts at its own local
 * midnight rather than an hour into or before the date.
 */
export function calendarDayStartMs(date: Date, timeZone: string): number {
  const instantMs = date.getTime();
  const parts = zonedDateTimeParts(date, timeZone);
  if (parts === null) {
    return Number.NaN;
  }
  const midnightAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day);
  const offsetAtInstant =
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    Math.floor(instantMs / 1000) * 1000;
  const guess = midnightAsUtc - offsetAtInstant;
  const offsetAtGuess = timeZoneOffsetMs(guess, timeZone);
  return Number.isFinite(offsetAtGuess) ? midnightAsUtc - offsetAtGuess : guess;
}
