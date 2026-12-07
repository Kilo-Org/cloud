/** Delay before retrying the deadline of an obligation that failed this pass. */
export const ALARM_FAILURE_BACKOFF_MS = 5_000;

/** One deadline an alarm pass would wake for, and the obligation that owns it. */
export type AlarmCandidate = {
  readonly obligation: string;
  readonly at: number | null;
};

/**
 * Choose the next alarm instant. A failed obligation may leave its own deadline
 * at or before `now`, which would re-deliver the alarm immediately; clamp only
 * that candidate, then take the minimum, so a healthy deadline is never pushed
 * past its own instant.
 */
export function nextAlarmAfterFailure(
  candidates: readonly AlarmCandidate[],
  failedObligations: ReadonlySet<string>,
  now = Date.now()
): number | null {
  let earliest: number | null = null;
  for (const candidate of candidates) {
    if (candidate.at === null) continue;
    const at =
      candidate.at <= now && failedObligations.has(candidate.obligation)
        ? now + ALARM_FAILURE_BACKOFF_MS
        : candidate.at;
    if (earliest === null || at < earliest) earliest = at;
  }
  return earliest;
}
