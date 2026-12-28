// Canonical Code Reviewer analytics filter domain. Web, server, and mobile all
// derive their period windows, default period, parsing guards, and supported
// analytics platforms from this module so options and validation cannot drift.

export const CODE_REVIEW_ANALYTICS_PERIOD_DAYS = [7, 30, 90] as const;
export type CodeReviewAnalyticsPeriodDays = (typeof CODE_REVIEW_ANALYTICS_PERIOD_DAYS)[number];

export const DEFAULT_CODE_REVIEW_ANALYTICS_PERIOD_DAYS: CodeReviewAnalyticsPeriodDays = 30;

export function isCodeReviewAnalyticsPeriodDays(
  value: unknown
): value is CodeReviewAnalyticsPeriodDays {
  return (CODE_REVIEW_ANALYTICS_PERIOD_DAYS as readonly unknown[]).includes(value);
}

/**
 * Parse a period window from a number or its numeric string form.
 * Returns `undefined` for anything outside {@link CODE_REVIEW_ANALYTICS_PERIOD_DAYS}.
 */
export function parseCodeReviewAnalyticsPeriodDays(
  value: unknown
): CodeReviewAnalyticsPeriodDays | undefined {
  const candidate = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return isCodeReviewAnalyticsPeriodDays(candidate) ? candidate : undefined;
}

export const CODE_REVIEW_ANALYTICS_PLATFORMS = ['github', 'gitlab'] as const;
export type CodeReviewAnalyticsPlatform = (typeof CODE_REVIEW_ANALYTICS_PLATFORMS)[number];

export function isCodeReviewAnalyticsPlatform(
  value: unknown
): value is CodeReviewAnalyticsPlatform {
  return (CODE_REVIEW_ANALYTICS_PLATFORMS as readonly unknown[]).includes(value);
}
