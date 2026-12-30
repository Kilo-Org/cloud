// Runs in this UTC hour may run the full historical scan. The query joins two large tables, so
// other hours only run the bounded lookback scan.
export const FULL_SCAN_UTC_HOUR = 3;

// One UTC day; keeps the marker bounded even when a later day's run prunes older state.
export const FULL_SCAN_MARKER_TTL_SECONDS = 86400;

/** UTC calendar day (`YYYY-MM-DD`) used to record one completed full scan per day. */
export function getFullScanDay(startedAt: number): string {
  return new Date(startedAt).toISOString().slice(0, 10);
}

/** Whether the scheduled run falls in the UTC hour that is allowed to run a full scan. */
export function isFullScanHour(startedAt: number): boolean {
  return new Date(startedAt).getUTCHours() === FULL_SCAN_UTC_HOUR;
}
