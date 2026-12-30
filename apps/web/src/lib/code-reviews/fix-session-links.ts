export const REVIEW_FIX_SESSION_ERROR_CODES = {
  invalidReviewId: 'invalid_review_id',
  invalidOrigin: 'invalid_origin',
  rateLimited: 'rate_limited',
  approvalRequired: 'approval_required',
  reviewNotFound: 'review_not_found',
  accessDenied: 'access_denied',
  unsupportedPlatform: 'unsupported_platform',
  fixSessionFailed: 'fix_session_failed',
} as const;

export type ReviewFixSessionErrorCode =
  (typeof REVIEW_FIX_SESSION_ERROR_CODES)[keyof typeof REVIEW_FIX_SESSION_ERROR_CODES];

export type ReviewFixConfirmationErrorCode = Extract<
  ReviewFixSessionErrorCode,
  'rate_limited' | 'invalid_origin' | 'approval_required'
>;

export function getReviewFixSessionPath(reviewId: string): string {
  return `/cloud-agent-fork/review/${reviewId}`;
}

export function getReviewFixConfirmationPath(reviewId: string): string {
  return `${getReviewFixSessionPath(reviewId)}/confirm`;
}

export function getReviewFixConfirmationErrorPath(
  reviewId: string,
  error: ReviewFixConfirmationErrorCode
): string {
  return `${getReviewFixConfirmationPath(reviewId)}?error=${error}`;
}

export function getReviewFixErrorRedirectPath(error: ReviewFixSessionErrorCode): string {
  return `/code-reviews?error=${error}`;
}

export function getReviewFixSessionUrl(baseUrl: string, reviewId: string): string {
  return `${baseUrl}${getReviewFixSessionPath(reviewId)}`;
}
