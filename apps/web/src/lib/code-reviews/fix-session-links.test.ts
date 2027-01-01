import {
  REVIEW_FIX_SESSION_ERROR_CODES,
  getReviewFixConfirmationErrorPath,
  getReviewFixConfirmationPath,
  getReviewFixErrorRedirectPath,
  getReviewFixSessionPath,
  getReviewFixSessionUrl,
  type ReviewFixSessionErrorCode,
} from './fix-session-links';

const REVIEW_ID = '00000000-0000-4000-8000-000000000001';

describe('review fix session links', () => {
  it('builds the canonical session and confirmation paths', () => {
    expect(getReviewFixSessionPath(REVIEW_ID)).toBe(`/cloud-agent-fork/review/${REVIEW_ID}`);
    expect(getReviewFixConfirmationPath(REVIEW_ID)).toBe(
      `/cloud-agent-fork/review/${REVIEW_ID}/confirm`
    );
    expect(getReviewFixConfirmationErrorPath(REVIEW_ID, 'rate_limited')).toBe(
      `/cloud-agent-fork/review/${REVIEW_ID}/confirm?error=rate_limited`
    );
    expect(getReviewFixConfirmationErrorPath(REVIEW_ID, 'invalid_origin')).toBe(
      `/cloud-agent-fork/review/${REVIEW_ID}/confirm?error=invalid_origin`
    );
    expect(getReviewFixConfirmationErrorPath(REVIEW_ID, 'approval_required')).toBe(
      `/cloud-agent-fork/review/${REVIEW_ID}/confirm?error=approval_required`
    );
  });

  it('builds absolute prompt links from the session path', () => {
    expect(getReviewFixSessionUrl('https://kilo.ai', REVIEW_ID)).toBe(
      `https://kilo.ai/cloud-agent-fork/review/${REVIEW_ID}`
    );
  });

  it.each<ReviewFixSessionErrorCode>([
    'invalid_review_id',
    'invalid_origin',
    'rate_limited',
    'review_not_found',
    'access_denied',
    'unsupported_platform',
    'fix_session_failed',
    'approval_required',
  ])('redirects %s to the code reviews error page', error => {
    expect(getReviewFixErrorRedirectPath(error)).toBe(`/code-reviews?error=${error}`);
  });

  it('keeps the canonical error code values stable', () => {
    expect(REVIEW_FIX_SESSION_ERROR_CODES).toEqual({
      invalidReviewId: 'invalid_review_id',
      invalidOrigin: 'invalid_origin',
      rateLimited: 'rate_limited',
      reviewNotFound: 'review_not_found',
      accessDenied: 'access_denied',
      unsupportedPlatform: 'unsupported_platform',
      fixSessionFailed: 'fix_session_failed',
      approvalRequired: 'approval_required',
    });
  });
});
