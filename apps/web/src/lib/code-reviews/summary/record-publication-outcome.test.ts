import { CodeReviewPublicationStatus } from '@kilocode/db/schema-types';
import {
  CODE_REVIEW_PUBLICATION_MISSING_SENTENCE,
  CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE,
  PUBLICATION_RECHECK_ADDED_WAIT_MS,
  PUBLICATION_RECHECK_DELAY_MS,
  recordCodeReviewPublicationOutcome,
} from './record-publication-outcome';
import { REVIEW_SUMMARY_NOT_PUBLISHED_MARKER } from '../terminal-reason-copy';

const mockGetStatus = jest.fn();
const mockClaim = jest.fn();
const mockGetReview = jest.fn();
const mockGetIntegrationById = jest.fn();
const mockFindKiloReviewComment = jest.fn();
const mockLogExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

jest.mock('../db/code-reviews', () => ({
  getCodeReviewAttemptPublicationStatus: (...args: unknown[]) => mockGetStatus(...args),
  claimCodeReviewAttemptPublicationOutcome: (...args: unknown[]) => mockClaim(...args),
  getCodeReviewById: (...args: unknown[]) => mockGetReview(...args),
}));
jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationById: (...args: unknown[]) => mockGetIntegrationById(...args),
}));
jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  findKiloReviewComment: (...args: unknown[]) => mockFindKiloReviewComment(...args),
}));

const BASE = {
  attemptId: 'attempt-1',
  reviewId: 'review-1',
  platform: 'github',
  platformIntegrationId: 'integration-1',
  repoFullName: 'acme/widgets',
  prNumber: 42,
  previousSummaryBody: null,
  previousSummaryObserved: true,
  shouldPublish: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetStatus.mockResolvedValue(null);
  mockClaim.mockResolvedValue('recorded');
  mockGetReview.mockResolvedValue({
    platform: 'github',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    platform_integration_id: 'integration-1',
  });
  mockGetIntegrationById.mockResolvedValue({
    id: 'integration-1',
    platform: 'github',
    platform_installation_id: '123',
    github_app_type: 'standard',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    integration_status: 'active',
    suspended_at: null,
    auth_invalid_at: null,
    github_disconnected_at: null,
    github_connection_role: 'workflow',
  });
  mockFindKiloReviewComment.mockResolvedValue(null);
});

describe('recordCodeReviewPublicationOutcome', () => {
  it('records published with no sentence for an owned summary', async () => {
    mockFindKiloReviewComment.mockResolvedValue({
      commentId: 5,
      body: '<!-- kilo-review -->\n## Code Review Summary\nLooks good.',
    });

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'recorded',
      observation: {
        kind: 'found',
        commentId: 5,
        body: '<!-- kilo-review -->\n## Code Review Summary\nLooks good.',
      },
    });
    expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(1);
    expect(mockClaim).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      reviewId: 'review-1',
      status: CodeReviewPublicationStatus.Published,
      sentence: null,
    });
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[code-review-status] code_review_github_publication_published',
      expect.objectContaining({
        provider: 'github',
        outcome: 'published',
        publicationStatus: 'published',
      })
    );
    expect(mockLogExceptInTest.mock.calls[0]?.[1]).not.toHaveProperty('recheck');
    expect(mockLogExceptInTest.mock.calls[0]?.[1]).not.toHaveProperty('recheckResult');
  });

  it('uses the review scope supplied by the caller without re-reading the review row', async () => {
    mockFindKiloReviewComment.mockResolvedValueOnce({
      commentId: 5,
      body: '<!-- kilo-review -->\n## Code Review Summary\nLooks good.',
    });

    await expect(
      recordCodeReviewPublicationOutcome({
        ...BASE,
        review: {
          platform: 'github',
          owned_by_organization_id: null,
          owned_by_user_id: 'user-1',
          platform_integration_id: 'integration-1',
        },
      })
    ).resolves.toEqual({
      result: 'recorded',
      observation: {
        kind: 'found',
        commentId: 5,
        body: '<!-- kilo-review -->\n## Code Review Summary\nLooks good.',
      },
    });
    expect(mockGetReview).not.toHaveBeenCalled();
  });

  it('uses the already-resolved integration and client scope without another lookup', async () => {
    const clientScope = { get: jest.fn() };
    const integration = {
      id: 'integration-1',
      platform_installation_id: '123',
      github_app_type: 'standard',
      github_connection_role: 'workflow',
    };
    mockFindKiloReviewComment.mockResolvedValueOnce({
      commentId: 7,
      body: '<!-- kilo-review -->\n## Code Review Summary\nLooks good.',
    });

    await expect(
      recordCodeReviewPublicationOutcome({
        ...BASE,
        integration: integration as never,
        clientScope,
      })
    ).resolves.toEqual({
      result: 'recorded',
      observation: {
        kind: 'found',
        commentId: 7,
        body: '<!-- kilo-review -->\n## Code Review Summary\nLooks good.',
      },
    });

    expect(mockGetIntegrationById).not.toHaveBeenCalled();
    expect(mockFindKiloReviewComment).toHaveBeenCalledWith(
      '123',
      'acme',
      'widgets',
      42,
      'standard',
      'integration-1',
      'workflow',
      clientScope
    );
  }, 10_000);

  it('records published when the summary appears on the bounded re-read', async () => {
    jest.useFakeTimers();
    try {
      mockFindKiloReviewComment.mockResolvedValueOnce(null).mockResolvedValueOnce({
        commentId: 5,
        body: '<!-- kilo-review -->\n## Code Review Summary\nLooks good.',
      });

      const pending = recordCodeReviewPublicationOutcome(BASE);
      await jest.advanceTimersByTimeAsync(PUBLICATION_RECHECK_DELAY_MS);
      await expect(pending).resolves.toEqual({
        result: 'recorded',
        observation: {
          kind: 'found',
          commentId: 5,
          body: '<!-- kilo-review -->\n## Code Review Summary\nLooks good.',
        },
      });

      expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(2);
      expect(mockClaim).toHaveBeenCalledTimes(1);
      expect(mockClaim).toHaveBeenCalledWith({
        attemptId: 'attempt-1',
        reviewId: 'review-1',
        status: CodeReviewPublicationStatus.Published,
        sentence: null,
      });
      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_github_publication_published',
        expect.objectContaining({
          outcome: 'published',
          publicationStatus: 'published',
          recheck: true,
          recheckResult: 'found',
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('records missing after the bounded re-read when both lookups find nothing', async () => {
    jest.useFakeTimers();
    try {
      const pending = recordCodeReviewPublicationOutcome(BASE);
      await jest.advanceTimersByTimeAsync(PUBLICATION_RECHECK_DELAY_MS);
      await expect(pending).resolves.toEqual({
        result: 'recorded',
        observation: { kind: 'missing' },
      });

      expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(2);
      expect(mockClaim).toHaveBeenCalledTimes(1);
      expect(mockClaim).toHaveBeenCalledWith({
        attemptId: 'attempt-1',
        reviewId: 'review-1',
        status: CodeReviewPublicationStatus.Missing,
        sentence: CODE_REVIEW_PUBLICATION_MISSING_SENTENCE,
      });
      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_github_summary_missing',
        expect.objectContaining({
          outcome: 'failed',
          reason: 'summary_missing',
          recheck: true,
          recheckResult: 'empty',
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the confirmed miss when the re-read matches the previous summary', async () => {
    const previousSummaryBody = '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings';
    jest.useFakeTimers();
    try {
      mockFindKiloReviewComment
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ commentId: 5, body: previousSummaryBody });

      const pending = recordCodeReviewPublicationOutcome({
        ...BASE,
        previousSummaryBody,
        previousSummaryObserved: true,
      });
      await jest.advanceTimersByTimeAsync(PUBLICATION_RECHECK_DELAY_MS);
      await expect(pending).resolves.toMatchObject({ result: 'recorded' });

      // An unchanged summary gives no evidence that this attempt published it.
      expect(mockClaim).toHaveBeenCalledWith({
        attemptId: 'attempt-1',
        reviewId: 'review-1',
        status: CodeReviewPublicationStatus.Missing,
        sentence: CODE_REVIEW_PUBLICATION_MISSING_SENTENCE,
      });
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_github_summary_missing',
        expect.objectContaining({ recheck: true, recheckResult: 'found' })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the confirmed miss when the re-read fails', async () => {
    jest.useFakeTimers();
    try {
      mockFindKiloReviewComment
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error('github down'));

      const pending = recordCodeReviewPublicationOutcome(BASE);
      await jest.advanceTimersByTimeAsync(PUBLICATION_RECHECK_DELAY_MS);
      await expect(pending).resolves.toMatchObject({ result: 'recorded' });

      expect(mockClaim).toHaveBeenCalledWith({
        attemptId: 'attempt-1',
        reviewId: 'review-1',
        status: CodeReviewPublicationStatus.Missing,
        sentence: CODE_REVIEW_PUBLICATION_MISSING_SENTENCE,
      });
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_github_summary_missing',
        expect.objectContaining({ recheck: true, recheckResult: 'error' })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['a marker-only comment', '<!-- kilo-review -->'],
    [
      'a fixed not-published notice',
      `<!-- kilo-review -->\n## Code Review Summary\n\n**This review did not publish a summary.**\n\n${REVIEW_SUMMARY_NOT_PUBLISHED_MARKER}`,
    ],
  ])('does not credit %s found by the re-read', async (_name, body) => {
    jest.useFakeTimers();
    try {
      mockFindKiloReviewComment
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ commentId: 5, body });

      const pending = recordCodeReviewPublicationOutcome(BASE);
      await jest.advanceTimersByTimeAsync(PUBLICATION_RECHECK_DELAY_MS);
      await expect(pending).resolves.toMatchObject({ result: 'recorded' });

      expect(mockClaim).toHaveBeenCalledWith({
        attemptId: 'attempt-1',
        reviewId: 'review-1',
        status: CodeReviewPublicationStatus.Missing,
        sentence: CODE_REVIEW_PUBLICATION_MISSING_SENTENCE,
      });
      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_github_summary_missing',
        expect.objectContaining({ recheck: true, recheckResult: 'empty' })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('ends a hanging re-read three seconds after the first read', async () => {
    jest.useFakeTimers();
    try {
      mockFindKiloReviewComment
        .mockResolvedValueOnce(null)
        .mockReturnValueOnce(new Promise(() => {}));

      const startedAt = Date.now();
      let settledAt: number | null = null;
      const pending = recordCodeReviewPublicationOutcome(BASE).then(result => {
        settledAt = Date.now();
        return result;
      });

      await jest.advanceTimersByTimeAsync(PUBLICATION_RECHECK_ADDED_WAIT_MS - 1);
      expect(settledAt).toBeNull();
      await jest.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({ result: 'recorded' });

      expect(settledAt).toBe(startedAt + PUBLICATION_RECHECK_ADDED_WAIT_MS);
      expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(2);
      expect(mockClaim).toHaveBeenCalledWith({
        attemptId: 'attempt-1',
        reviewId: 'review-1',
        status: CodeReviewPublicationStatus.Missing,
        sentence: CODE_REVIEW_PUBLICATION_MISSING_SENTENCE,
      });
      expect(mockLogExceptInTest).toHaveBeenCalledWith(
        '[code-review-status] code_review_github_summary_missing',
        expect.objectContaining({ recheck: true, recheckResult: 'timeout' })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('ends a slow first read at the shared ten-second deadline', async () => {
    jest.useFakeTimers();
    try {
      mockFindKiloReviewComment.mockImplementationOnce(
        () => new Promise(resolve => setTimeout(() => resolve(null), 9_900))
      );

      const startedAt = Date.now();
      let settledAt: number | null = null;
      const pending = recordCodeReviewPublicationOutcome(BASE).then(result => {
        settledAt = Date.now();
        return result;
      });

      await jest.advanceTimersByTimeAsync(9_999);
      expect(settledAt).toBeNull();
      await jest.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({ result: 'recorded' });

      expect(settledAt).toBe(startedAt + 10_000);
      // The wait used the remaining budget, so no second read started.
      expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(1);
      expect(mockClaim).toHaveBeenCalledWith({
        attemptId: 'attempt-1',
        reviewId: 'review-1',
        status: CodeReviewPublicationStatus.Missing,
        sentence: CODE_REVIEW_PUBLICATION_MISSING_SENTENCE,
      });
      expect(mockLogExceptInTest.mock.calls[0]?.[1]).not.toHaveProperty('recheck');
    } finally {
      jest.useRealTimers();
    }
  });

  it('records unknown with the unverifiable sentence when the lookup throws', async () => {
    mockFindKiloReviewComment.mockRejectedValue(new Error('github down'));

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'recorded',
      observation: { kind: 'not_read' },
    });
    expect(mockClaim).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      reviewId: 'review-1',
      status: CodeReviewPublicationStatus.Unknown,
      sentence: CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE,
    });
  });

  it('records unknown when the owned-comment lookup times out', async () => {
    jest.useFakeTimers();
    try {
      mockFindKiloReviewComment.mockReturnValue(new Promise(() => {}));
      const pending = recordCodeReviewPublicationOutcome(BASE);
      await jest.advanceTimersByTimeAsync(10_000);
      await expect(pending).resolves.toMatchObject({ result: 'recorded' });
      // A first-read failure is unknown, so it never triggers the re-read.
      expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(1);
      expect(mockClaim).toHaveBeenCalledWith({
        attemptId: 'attempt-1',
        reviewId: 'review-1',
        status: CodeReviewPublicationStatus.Unknown,
        sentence: CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('records unknown when the integration is missing', async () => {
    mockGetIntegrationById.mockResolvedValue(null);

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'recorded',
      observation: { kind: 'not_read' },
    });
    expect(mockClaim).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      reviewId: 'review-1',
      status: CodeReviewPublicationStatus.Unknown,
      sentence: CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE,
    });
  });

  it('does not use a fallback integration owned by another review owner', async () => {
    mockGetIntegrationById.mockResolvedValue({
      id: 'integration-1',
      platform: 'github',
      platform_installation_id: '123',
      github_app_type: 'standard',
      owned_by_user_id: 'user-2',
      owned_by_organization_id: null,
      integration_status: 'active',
      suspended_at: null,
      auth_invalid_at: null,
      github_disconnected_at: null,
      github_connection_role: 'workflow',
    });

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'recorded',
      observation: { kind: 'not_read' },
    });
    expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
    expect(mockClaim).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      reviewId: 'review-1',
      status: CodeReviewPublicationStatus.Unknown,
      sentence: CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE,
    });
  });

  it('does not use a fallback integration for another platform', async () => {
    mockGetIntegrationById.mockResolvedValue({
      id: 'integration-1',
      platform: 'gitlab',
      platform_installation_id: '123',
      github_app_type: 'standard',
      owned_by_user_id: 'user-1',
      owned_by_organization_id: null,
      integration_status: 'active',
      suspended_at: null,
      auth_invalid_at: null,
      github_disconnected_at: null,
      github_connection_role: 'workflow',
    });

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'recorded',
      observation: { kind: 'not_read' },
    });
    expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
    expect(mockClaim).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      reviewId: 'review-1',
      status: CodeReviewPublicationStatus.Unknown,
      sentence: CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE,
    });
  });

  it('does not use a fallback integration that is not linked to the review', async () => {
    mockGetReview.mockResolvedValue({
      platform: 'github',
      owned_by_user_id: 'user-1',
      owned_by_organization_id: null,
      platform_integration_id: 'other-integration',
    });

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'recorded',
      observation: { kind: 'not_read' },
    });
    expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
    expect(mockClaim).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      reviewId: 'review-1',
      status: CodeReviewPublicationStatus.Unknown,
      sentence: CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE,
    });
  });

  it('records not_applicable for a non-provider review without a lookup', async () => {
    await expect(
      recordCodeReviewPublicationOutcome({ ...BASE, shouldPublish: false })
    ).resolves.toEqual({
      result: 'recorded',
      observation: { kind: 'not_read' },
    });
    expect(mockClaim).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      reviewId: 'review-1',
      status: CodeReviewPublicationStatus.NotApplicable,
      sentence: null,
    });
    expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[code-review-status] code_review_github_publication_skipped',
      expect.objectContaining({
        outcome: 'skipped',
        reason: 'provider_publication_disabled',
      })
    );
  });

  it('does not log a second event when the outcome is already recorded', async () => {
    mockGetStatus.mockResolvedValue(CodeReviewPublicationStatus.Published);

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'already_recorded',
      observation: { kind: 'not_read' },
    });
    expect(mockLogExceptInTest).not.toHaveBeenCalled();
    expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
  });

  it('returns already_recorded without a lookup when a status is stored', async () => {
    mockGetStatus.mockResolvedValue(CodeReviewPublicationStatus.Published);

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'already_recorded',
      observation: { kind: 'not_read' },
    });
    expect(mockClaim).not.toHaveBeenCalled();
    expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
  });

  it('returns write_failed when the initial status read throws', async () => {
    mockGetStatus.mockRejectedValue(new Error('db down'));

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'write_failed',
      observation: { kind: 'not_read' },
    });
    expect(mockClaim).not.toHaveBeenCalled();
  });

  it('returns write_failed with the observed summary when the claim fails', async () => {
    mockClaim.mockResolvedValue('write_failed');

    await expect(recordCodeReviewPublicationOutcome(BASE)).resolves.toEqual({
      result: 'write_failed',
      observation: { kind: 'missing' },
    });
  });
});
