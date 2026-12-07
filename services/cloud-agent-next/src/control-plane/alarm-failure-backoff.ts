/** Delay before retrying an alarm pass whose obligation already failed. */
export const ALARM_FAILURE_BACKOFF_MS = 5_000;

/**
 * A failed obligation may leave its deadline at or before `now`. Re-arming
 * that past instant makes the runtime deliver the alarm again immediately, so
 * clamp only a due instant; future deadlines from other obligations stay.
 */
export function nextAlarmAfterFailure(
  at: number | null,
  failedObligation: boolean,
  now = Date.now()
): number | null {
  if (at === null || !failedObligation || at > now) return at;
  return now + ALARM_FAILURE_BACKOFF_MS;
}
