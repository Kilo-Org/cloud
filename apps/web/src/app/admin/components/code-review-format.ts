export type CodeReviewSecondsFormatOptions = {
  /** Render non-positive durations as a dash instead of a zero duration. */
  dashForNonPositive?: boolean;
  /** Render zero durations as a dash. */
  dashForZero?: boolean;
  /** Clamp positive sub-second durations to `0s` instead of rounding them. */
  clampSubSecondToZero?: boolean;
  /** Include remainder seconds when formatting sub-hour durations. */
  includeSecondsInMinutes?: boolean;
};

export function formatCodeReviewSeconds(
  seconds: number | undefined,
  {
    dashForNonPositive = false,
    dashForZero = false,
    clampSubSecondToZero = false,
    includeSecondsInMinutes = true,
  }: CodeReviewSecondsFormatOptions = {}
): string {
  if (seconds == null) return '-';
  if (dashForNonPositive && seconds <= 0) return '-';
  if (dashForZero && seconds === 0) return '-';
  if (clampSubSecondToZero && seconds < 1) return '0s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) {
    if (!includeSecondsInMinutes) return `${Math.round(seconds / 60)}m`;
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = Math.round(seconds - minutes * 60);
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  }
  return `${(seconds / 3600).toFixed(1)}h`;
}
