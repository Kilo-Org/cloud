/**
 * Grace window past which a stored past alarm is treated as abandoned (e.g. after Cloudflare
 * exhausted automatic alarm retries) and overwritten. Five minutes stays well past Cloudflare's
 * retry window so a live due alarm is never pushed back.
 */
export const STALE_ALARM_GRACE_MS = 5 * 60 * 1000;

/** True when a stored alarm timestamp is past the abandonment grace window. */
export function isStalePastAlarm(scheduled: number | null, now = Date.now()): boolean {
  return scheduled !== null && scheduled <= now - STALE_ALARM_GRACE_MS;
}

/**
 * True when an alarm guard should call `setAlarm(target)`: no alarm exists, the stored alarm is
 * later than `target`, or the stored alarm is stale in the past.
 */
export function shouldReplaceAlarm(
  scheduled: number | null,
  target: number,
  now = Date.now()
): boolean {
  return scheduled === null || scheduled > target || isStalePastAlarm(scheduled, now);
}
