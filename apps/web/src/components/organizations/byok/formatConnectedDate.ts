const CONNECTED_DATE_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
};

/**
 * Formats a connection timestamp the same way on the server and in the
 * browser. Connection status is hydrated from the server, so using the
 * runtime's locale or time zone would make React report a hydration mismatch
 * for users whose settings differ from the server's.
 */
export function formatConnectedDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', CONNECTED_DATE_FORMAT_OPTIONS);
}
