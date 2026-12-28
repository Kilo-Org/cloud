/**
 * Ordered largest-first so the first unit whose bucket fits wins; the values
 * mirror the original minute/hour/day/month/year buckets.
 *
 * Both the relative-time formatter (`timeAgo` in `lib/utils`) and the ticker
 * quantizer (`quantizeRelativeTimeNow`) read this one table, so the instants
 * a label changes and the instants its snapshot changes stay aligned.
 */
export const RELATIVE_TIME_UNITS: readonly {
  unit: Intl.RelativeTimeFormatUnit;
  seconds: number;
}[] = [
  { unit: 'year', seconds: 365 * 24 * 60 * 60 },
  { unit: 'month', seconds: 30 * 24 * 60 * 60 },
  { unit: 'day', seconds: 24 * 60 * 60 },
  { unit: 'hour', seconds: 60 * 60 },
  { unit: 'minute', seconds: 60 },
];
