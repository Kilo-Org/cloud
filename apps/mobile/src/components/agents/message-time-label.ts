import { i18n } from '@/i18n';
import { dateTimeFormat } from '@/lib/intl-cache';

// Read at call time, not at import: the active language can change after this
// module loads, and `undefined` would pin the device locale instead.
const timeOnly = () => dateTimeFormat(i18n.language, { timeStyle: 'short' });

const dateTime = () =>
  dateTimeFormat(i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

// The maximum time value a Date can represent (±8,640,000,000,000,000 ms).
const MAX_DATE_MS = 8_640_000_000_000_000;

// Scratch Dates reused by isSameLocalDay so day comparisons allocate nothing.
// Local calendar fields are read synchronously before the next call overwrites them.
const scratchA = new Date(0);
const scratchB = new Date(0);

/** The Date for a transcript timestamp, or null when it is absent or unusable. */
function toTranscriptDate(created: number | undefined | null): Date | null {
  if (created === undefined || created === null || !isValidTranscriptTime(created)) {
    return null;
  }
  return new Date(created);
}

/** Whether a timestamp can be rendered at all. The builder and the marker share this rule. */
export function isValidTranscriptTime(created: number | undefined | null): boolean {
  if (created === undefined || created === null || !Number.isFinite(created)) {
    return false;
  }
  // A finite but out-of-range epoch (e.g. Number.MAX_VALUE) yields an Invalid Date,
  // and Intl.DateTimeFormat.format throws on one. Check the range numerically instead
  // of constructing a Date on every transcript rebuild.
  return created > 0 && created <= MAX_DATE_MS;
}

/** Format an epoch-ms timestamp as an absolute medium date and short time. */
export function formatAbsoluteDateTime(created: number | undefined | null): string | null {
  const date = toTranscriptDate(created);
  if (date === null) {
    return null;
  }
  return dateTime().format(date);
}

/** Whether two epoch-ms instants fall on the same local calendar day. */
export function isSameLocalDay(aMs: number, bMs: number): boolean {
  scratchA.setTime(aMs);
  scratchB.setTime(bMs);
  return (
    scratchA.getFullYear() === scratchB.getFullYear() &&
    scratchA.getMonth() === scratchB.getMonth() &&
    scratchA.getDate() === scratchB.getDate()
  );
}

/**
 * Format an epoch-ms created timestamp for the message time label.
 * Same local day as `now` → time only; any other local day → date and time.
 * Returns null for absent, invalid, non-positive, or out-of-range epochs
 * without throwing (an Invalid Date makes `Intl.DateTimeFormat.format` throw).
 */
export function formatTranscriptTimeLabel(
  created: number | undefined | null,
  now: number
): string | null {
  const date = toTranscriptDate(created);
  if (date === null) {
    return null;
  }
  return isSameLocalDay(date.getTime(), now) ? timeOnly().format(date) : dateTime().format(date);
}

/**
 * Label for a transcript time marker.
 *
 * `dayChanged` is true when the marker opens a different local calendar day than the
 * previous marker's run. Such a marker always carries the date, even when it falls
 * today: the date is the information the marker exists to deliver. Every other marker
 * keeps the message-label rule — today shows the time, an older day shows date and time.
 */
export function formatTranscriptMarkerLabel(
  created: number | undefined | null,
  now: number,
  dayChanged: boolean
): string | null {
  const date = toTranscriptDate(created);
  if (date === null) {
    return null;
  }
  if (dayChanged) {
    return dateTime().format(date);
  }
  return formatTranscriptTimeLabel(created, now);
}
