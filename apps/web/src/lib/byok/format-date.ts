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

export function formatByokDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : BYOK_DATE_FORMATTER.format(date);
}
