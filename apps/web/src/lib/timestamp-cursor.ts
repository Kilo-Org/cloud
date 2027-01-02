import * as z from 'zod';

// Portable flag-free patterns shared verbatim by Zod and the generated MCP JSON Schema:
// valid Gregorian UTC ISO 8601 datetime excluding year 0000 (which PostgreSQL rejects on
// timestamptz cast), paired with the same RFC 9562 / nil / max UUID grammar as `z.uuid()`.
const NON_ZERO_YEAR_SOURCE = '(?:[1-9]\\d{3}|0[1-9]\\d{2}|00[1-9]\\d|000[1-9])';
const NON_ZERO_LEAP_YEAR_SOURCE =
  '(?:\\d\\d(?:[2468][048]|[13579][26]|0[48])|(?:[2468][048]|[13579][26]|0[48])00)';
const UTC_ISO_DATETIME_SOURCE = `(?:${NON_ZERO_LEAP_YEAR_SOURCE}-02-29|${NON_ZERO_YEAR_SOURCE}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|02-(?:0[1-9]|1\\d|2[0-8])))T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?Z`;
const UUID_SOURCE =
  '(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)';

export const LEGACY_TIMESTAMP_CURSOR_PATTERN = new RegExp(`^${UTC_ISO_DATETIME_SOURCE}$`);
export const COMPOSITE_TIMESTAMP_CURSOR_PATTERN = new RegExp(
  `^${UTC_ISO_DATETIME_SOURCE}\\|${UUID_SOURCE}$`
);

export const timestampCursorSchema = z.union([
  z.string().regex(LEGACY_TIMESTAMP_CURSOR_PATTERN, 'Invalid pagination cursor'),
  z.string().regex(COMPOSITE_TIMESTAMP_CURSOR_PATTERN, 'Invalid pagination cursor'),
]);

const TIMESTAMPTZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)?)?$/;

/**
 * Whether `value` is a PostgreSQL timestamptz text rendering accepted by the
 * server (raw `+00` offset or `Z`) without a date/time range error on cast.
 */
export function isValidTimestamptz(value: string): boolean {
  const match = TIMESTAMPTZ_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const tzHour = match[9] === undefined ? 0 : Number(match[9]);
  const tzMinute = match[10] === undefined ? 0 : Number(match[10]);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 15 ||
    tzMinute > 59
  ) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

const FULL_TIMESTAMPTZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;
const TIMESTAMP_ID_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface TimestampIdCursor {
  createdAt: string;
  id: string;
}

export function encodeTimestampIdCursor(cursor: TimestampIdCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeTimestampIdCursor(
  raw: string,
  options: { maxLength: number }
): TimestampIdCursor | null {
  if (raw.length === 0 || raw.length > options.maxLength || !BASE64URL_PATTERN.test(raw)) {
    return null;
  }
  const decoded = Buffer.from(raw, 'base64url');
  if (decoded.toString('base64url') !== raw) return null;
  try {
    const parsed: unknown = JSON.parse(decoded.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed);
    if (entries.length !== 2) return null;
    const record = parsed as Record<string, unknown>;
    if (
      !Object.prototype.hasOwnProperty.call(record, 'createdAt') ||
      !Object.prototype.hasOwnProperty.call(record, 'id')
    ) {
      return null;
    }
    const { createdAt, id } = record;
    if (typeof createdAt !== 'string' || typeof id !== 'string') return null;
    if (!FULL_TIMESTAMPTZ_PATTERN.test(createdAt) || !isValidTimestamptz(createdAt)) return null;
    if (!TIMESTAMP_ID_UUID_PATTERN.test(id)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

/**
 * Whether a cursor timestamp's trailing `±HH:MM` / `±HHMM` / `±HH` offset is
 * within the range PostgreSQL accepts when casting to `timestamptz`.
 */
export function isPostgresSupportedOffset(value: string): boolean {
  const match = /([+-])(\d{2}):?(\d{2})?$/.exec(value);
  if (!match) return true;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? '0');
  return hours < 15 || (hours === 15 && minutes <= 59);
}

export interface FormatPgTimestampOptions {
  minFractionDigits?: number;
}

/**
 * Normalize a PostgreSQL timestamptz value to UTC ISO 8601 without losing
 * sub-millisecond microseconds (`Date#toISOString` truncates to milliseconds).
 * Trailing fractional zeros are omitted unless `minFractionDigits` is provided.
 */
export function formatPgTimestampToUtcIso(
  value: string | Date,
  options?: FormatPgTimestampOptions
): string {
  if (value instanceof Date) return value.toISOString();
  const match =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(
      value.trim()
    );
  if (!match) return new Date(value).toISOString();
  const [, datePart, timePart, fractionalPart, rawOffset] = match;
  let offset = rawOffset;
  if (/^[+-]\d{2}$/.test(offset)) {
    offset = `${offset}:00`;
  } else if (/^[+-]\d{4}$/.test(offset)) {
    offset = `${offset.slice(0, 3)}:${offset.slice(3)}`;
  }
  const wholeSecondUtc = new Date(`${datePart}T${timePart}${offset}`).toISOString().slice(0, 19);
  const trimmedFraction = fractionalPart ? fractionalPart.slice(0, 6).replace(/0+$/, '') : '';
  if (options?.minFractionDigits) {
    return `${wholeSecondUtc}.${trimmedFraction.padEnd(options.minFractionDigits, '0')}Z`;
  }
  return trimmedFraction ? `${wholeSecondUtc}.${trimmedFraction}Z` : `${wholeSecondUtc}Z`;
}
