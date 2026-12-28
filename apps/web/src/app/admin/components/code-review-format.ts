export type CodeReviewSecondsFormatOptions = {
  /** Render non-positive durations as a dash instead of a zero duration. */
  dashForNonPositive?: boolean;
  /** Render zero durations as a dash. */
  dashForZero?: boolean;
  /** Clamp durations under one second (including zero and negative values) to `0s`. */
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
  if (seconds < 60) {
    const rounded = Math.round(seconds);
    return rounded < 60 ? `${rounded}s` : '1m';
  }
  if (seconds < 3600) {
    if (!includeSecondsInMinutes) {
      const minutes = Math.round(seconds / 60);
      return minutes < 60 ? `${minutes}m` : '1h';
    }
    let minutes = Math.floor(seconds / 60);
    let remainingSeconds = Math.round(seconds - minutes * 60);
    // Rounding a near-minute remainder up to 60 carries into the next unit.
    if (remainingSeconds === 60) {
      minutes += 1;
      remainingSeconds = 0;
    }
    if (minutes === 60) return '1h';
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  }
  return `${(seconds / 3600).toFixed(1)}h`;
}
