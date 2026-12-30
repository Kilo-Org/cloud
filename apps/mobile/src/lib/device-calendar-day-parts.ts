import { dateTimeFormat } from '@/lib/intl-cache';

export const DAY_MS = 24 * 60 * 60 * 1000;

export const DAY_PART_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
};

export const DAY_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  ...DAY_PART_OPTIONS,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
};

export type ZonedDateTimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

export function zonedDateTimeParts(date: Date, timeZone: string): ZonedDateTimeParts | null {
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

export function timeZoneOffsetMs(instantMs: number, timeZone: string): number {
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
