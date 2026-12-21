/**
 * Formats a stored timestamp as a US date in UTC so the server prefetch and the
 * browser hydration render the same digits whatever locale and time zone each
 * runtime carries.
 */
const BYOK_DATE_FORMATTER = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  timeZone: 'UTC',
});

/**
 * Postgres `timestamptz` text is `2026-04-29 01:16:12.945+00`, which not every
 * browser engine parses the same way as Node. Normalize that shape, compact
 * offsets (`+0000`), and hour-only offsets (`+05`) to ISO-8601 first.
 */
const POSTGRES_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(?::?(\d{2}))?$/;

export function normalizeTimestamp(value: string): string {
  const match = POSTGRES_TIMESTAMP.exec(value);
  if (!match) return value;
  const [, date, time, offsetHours, offsetMinutes = '00'] = match;
  return `${date}T${time}${offsetHours}:${offsetMinutes}`;
}

export function formatByokDate(value: string): string {
  const date = new Date(normalizeTimestamp(value));
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : BYOK_DATE_FORMATTER.format(date);
}
