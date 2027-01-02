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

type DateTimeField = 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second';

export type ZonedDateParts = Pick<ZonedDateTimeParts, 'year' | 'month' | 'day'>;

export type ZonedDateTimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

type DateTimeFields = Partial<Record<DateTimeField, number>>;

function toDateTimeField(type: Intl.DateTimeFormatPartTypes): DateTimeField | undefined {
  if (
    type === 'year' ||
    type === 'month' ||
    type === 'day' ||
    type === 'hour' ||
    type === 'minute' ||
    type === 'second'
  ) {
    return type;
  }
  return undefined;
}

function readDateTimeFields(parts: Intl.DateTimeFormatPart[]) {
  const fields: DateTimeFields = {};
  for (const part of parts) {
    const field = toDateTimeField(part.type);
    if (field !== undefined) {
      fields[field] = Number(part.value);
    }
  }
  return fields;
}

function formatZonedFields(
  date: Date,
  timeZone: string,
  options: Intl.DateTimeFormatOptions
): DateTimeFields | null {
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return readDateTimeFields(dateTimeFormat('en-US', { ...options, timeZone }).formatToParts(date));
}

export function localDateAsUtcMs(parts: ZonedDateParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

export function localDateTimeAsUtcMs(parts: ZonedDateTimeParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

export function zonedOffsetMs(parts: ZonedDateTimeParts, instantMs: number): number {
  return localDateTimeAsUtcMs(parts) - Math.floor(instantMs / 1000) * 1000;
}

export function zonedDateParts(date: Date, timeZone: string): ZonedDateParts | null {
  const fields = formatZonedFields(date, timeZone, DAY_PART_OPTIONS);
  if (fields === null) {
    return null;
  }
  const parsed: ZonedDateParts = {
    year: fields.year ?? Number.NaN,
    month: fields.month ?? Number.NaN,
    day: fields.day ?? Number.NaN,
  };
  return Object.values(parsed).every(value => Number.isFinite(value)) ? parsed : null;
}

export function zonedDateTimeParts(date: Date, timeZone: string): ZonedDateTimeParts | null {
  const fields = formatZonedFields(date, timeZone, DAY_TIME_OPTIONS);
  if (fields === null) {
    return null;
  }
  const parsed: ZonedDateTimeParts = {
    year: fields.year ?? Number.NaN,
    month: fields.month ?? Number.NaN,
    day: fields.day ?? Number.NaN,
    hour: fields.hour ?? Number.NaN,
    minute: fields.minute ?? Number.NaN,
    second: fields.second ?? Number.NaN,
  };
  return Object.values(parsed).every(value => Number.isFinite(value)) ? parsed : null;
}

export function timeZoneOffsetMs(instantMs: number, timeZone: string): number {
  const parts = zonedDateTimeParts(new Date(instantMs), timeZone);
  if (parts === null) {
    return Number.NaN;
  }
  return zonedOffsetMs(parts, instantMs);
}
