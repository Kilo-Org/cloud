import { CodeReviewPublicationStatus } from '@kilocode/db/schema-types';
import {
  CODE_REVIEW_PUBLICATION_REASONS,
  codeReviewPublicationOutcomeLog,
  logCodeReviewPublicationOutcome,
  publicationOutcomeEventName,
} from './publication-outcome-log';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: jest.fn(),
}));

const BASE = {
  reviewId: 'review-1',
  attemptId: 'attempt-1',
};

describe('publicationOutcomeEventName', () => {
  it('keeps the existing GitLab missing-summary event name', () => {
    expect(publicationOutcomeEventName('gitlab', 'failed')).toBe(
      'code_review_gitlab_summary_missing'
    );
  });

  it('names every other outcome per provider', () => {
    expect(publicationOutcomeEventName('github', 'published')).toBe(
      'code_review_github_publication_published'
    );
    expect(publicationOutcomeEventName('bitbucket', 'unknown')).toBe(
      'code_review_bitbucket_publication_unknown'
    );
    expect(publicationOutcomeEventName('gitlab', 'skipped')).toBe(
      'code_review_gitlab_publication_skipped'
    );
  });
});

describe('codeReviewPublicationOutcomeLog', () => {
  it('maps a published summary', () => {
    expect(
      codeReviewPublicationOutcomeLog({
        ...BASE,
        provider: 'github',
        status: CodeReviewPublicationStatus.Published,
      })
    ).toEqual({
      event: 'code_review_github_publication_published',
      provider: 'github',
      outcome: 'published',
      publicationStatus: 'published',
      reviewId: 'review-1',
      attemptId: 'attempt-1',
    });
  });

  it('treats an unchanged summary as published', () => {
    const event = codeReviewPublicationOutcomeLog({
      ...BASE,
      provider: 'gitlab',
      status: CodeReviewPublicationStatus.Unchanged,
    });
    expect(event.outcome).toBe('published');
    expect(event.publicationStatus).toBe('unchanged');
  });

  it('maps a confirmed missing summary to a failed outcome', () => {
    expect(
      codeReviewPublicationOutcomeLog({
        ...BASE,
        provider: 'github',
        status: CodeReviewPublicationStatus.Missing,
      })
    ).toMatchObject({
      event: 'code_review_github_summary_missing',
      outcome: 'failed',
      reason: CODE_REVIEW_PUBLICATION_REASONS.SummaryMissing,
    });
  });

  it('maps a disabled provider publication to a skipped outcome', () => {
    expect(
      codeReviewPublicationOutcomeLog({
        ...BASE,
        provider: 'bitbucket',
        status: CodeReviewPublicationStatus.NotApplicable,
      })
    ).toMatchObject({
      event: 'code_review_bitbucket_publication_skipped',
      outcome: 'skipped',
      reason: CODE_REVIEW_PUBLICATION_REASONS.ProviderPublicationDisabled,
    });
  });

  it('maps an unverifiable publication to unknown and keeps a provider reason', () => {
    expect(
      codeReviewPublicationOutcomeLog({
        ...BASE,
        provider: 'bitbucket',
        status: CodeReviewPublicationStatus.Unknown,
        reason: CODE_REVIEW_PUBLICATION_REASONS.VerificationUnsupported,
      })
    ).toMatchObject({
      event: 'code_review_bitbucket_publication_unknown',
      outcome: 'unknown',
      reason: CODE_REVIEW_PUBLICATION_REASONS.VerificationUnsupported,
    });
  });
});

describe('logCodeReviewPublicationOutcome', () => {
  it('writes one structured line with no repository or credential fields', () => {
    const { logExceptInTest } = jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
      logExceptInTest: jest.Mock;
    };
    logExceptInTest.mockClear();

    logCodeReviewPublicationOutcome({
      ...BASE,
      provider: 'gitlab',
      status: CodeReviewPublicationStatus.Published,
    });

    expect(logExceptInTest).toHaveBeenCalledTimes(1);
    expect(logExceptInTest).toHaveBeenCalledWith(
      '[code-review-status] code_review_gitlab_publication_published',
      {
        event: 'code_review_gitlab_publication_published',
        provider: 'gitlab',
        outcome: 'published',
        publicationStatus: 'published',
        reviewId: 'review-1',
        attemptId: 'attempt-1',
      }
    );
  });

  it('marks the one event of an attempt that a bounded re-read decided', () => {
    const { logExceptInTest } = jest.requireMock('@kilocode/web-shared/lib/utils.server') as {
      logExceptInTest: jest.Mock;
    };
    logExceptInTest.mockClear();

    logCodeReviewPublicationOutcome({
      ...BASE,
      provider: 'github',
      status: CodeReviewPublicationStatus.Published,
      recheck: true,
      recheckResult: 'found',
    });

    expect(logExceptInTest).toHaveBeenCalledTimes(1);
    expect(logExceptInTest).toHaveBeenCalledWith(
      '[code-review-status] code_review_github_publication_published',
      expect.objectContaining({
        recheck: true,
        recheckResult: 'found',
        publicationStatus: 'published',
      })
    );
  });
});
