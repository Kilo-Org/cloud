jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: jest.fn(),
}));

import {
  CODE_REVIEW_DISPATCH_REASONS,
  codeReviewDispatchOutcomeLog,
  logCodeReviewDispatchOutcome,
} from './dispatch-outcome-log';

const BASE = {
  platform: 'github' as const,
  reviewId: 'review-1',
};

describe('codeReviewDispatchOutcomeLog', () => {
  it('records a dispatched outcome with the provider and review id', () => {
    expect(codeReviewDispatchOutcomeLog({ ...BASE, outcome: 'dispatched' })).toEqual({
      event: 'code_review.dispatch_outcome',
      outcome: 'dispatched',
      platform: 'github',
      reviewId: 'review-1',
    });
  });

  it('records an expected refusal with its reason', () => {
    expect(
      codeReviewDispatchOutcomeLog({
        ...BASE,
        platform: 'gitlab',
        outcome: 'refused',
        reason: CODE_REVIEW_DISPATCH_REASONS.GitlabCredentialRejected,
      })
    ).toEqual({
      event: 'code_review.dispatch_outcome',
      outcome: 'refused',
      platform: 'gitlab',
      reviewId: 'review-1',
      reason: 'gitlab_credential_rejected',
    });
  });

  it('records an unclassified failure as unknown rather than inferring a cause', () => {
    expect(
      codeReviewDispatchOutcomeLog({
        ...BASE,
        platform: 'bitbucket',
        outcome: 'failed',
        reason: CODE_REVIEW_DISPATCH_REASONS.Unknown,
      })
    ).toEqual({
      event: 'code_review.dispatch_outcome',
      outcome: 'failed',
      platform: 'bitbucket',
      reviewId: 'review-1',
      reason: 'unknown',
    });
  });
});

describe('logCodeReviewDispatchOutcome', () => {
  it('writes one JSON line with no repository, credential or error fields', () => {
    const { logExceptInTest } = jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
      logExceptInTest: jest.Mock;
    };
    logExceptInTest.mockClear();

    logCodeReviewDispatchOutcome({
      ...BASE,
      outcome: 'refused',
      reason: CODE_REVIEW_DISPATCH_REASONS.InsufficientCredits,
    });

    expect(logExceptInTest).toHaveBeenCalledTimes(1);
    expect(logExceptInTest).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'code_review.dispatch_outcome',
        outcome: 'refused',
        platform: 'github',
        reviewId: 'review-1',
        reason: 'insufficient_credits',
      })
    );
  });
});
