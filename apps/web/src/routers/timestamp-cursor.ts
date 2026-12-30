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
const TIMESTAMP_CURSOR_PATTERN = new RegExp(`^${UTC_ISO_DATETIME_SOURCE}(?:\\|${UUID_SOURCE})?$`);

export const TimestampCursorSchema = z
  .string()
  .regex(TIMESTAMP_CURSOR_PATTERN, 'Invalid pagination cursor');

export type ParsedTimestampCursor =
  | { kind: 'timestamp'; timestamp: string }
  | { kind: 'composite'; timestamp: string; sessionId: string };

export function parseTimestampCursor(cursor: string): ParsedTimestampCursor | null {
  if (LEGACY_TIMESTAMP_CURSOR_PATTERN.test(cursor)) {
    return { kind: 'timestamp', timestamp: cursor };
  }
  if (!COMPOSITE_TIMESTAMP_CURSOR_PATTERN.test(cursor)) {
    return null;
  }
  const separator = cursor.indexOf('|');
  return {
    kind: 'composite',
    timestamp: cursor.slice(0, separator),
    sessionId: cursor.slice(separator + 1),
  };
}

/**
 * Normalize a PostgreSQL timestamptz value to UTC ISO 8601 without losing
 * sub-millisecond microseconds (`Date#toISOString` truncates to milliseconds).
 * Date inputs are formatted with `Date#toISOString`; string inputs preserve up
 * to six fractional-second digits, trimmed of trailing zeros and padded to
 * `minFractionDigits` (default 0).
 */
export function formatPgTimestampToUtcIso(
  value: string | Date,
  options: { minFractionDigits?: number } = {}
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
  const displayFraction = trimmedFraction.padEnd(options.minFractionDigits ?? 0, '0');
  return displayFraction ? `${wholeSecondUtc}.${displayFraction}Z` : `${wholeSecondUtc}Z`;
}
