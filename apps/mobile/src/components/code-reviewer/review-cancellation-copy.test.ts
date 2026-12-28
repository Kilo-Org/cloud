import { describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';

import { reviewCancellationCopy } from './review-detail-helpers';

describe('reviewCancellationCopy', () => {
  const copy = (over: {
    status: string;
    errorMessage: string | null;
    terminalReason?: string | null;
    platformLabel?: string;
  }) =>
    reviewCancellationCopy(i18n.t, {
      platformLabel: 'GitHub',
      ...over,
    });

  it('leaves reviews that did not end cancelled or interrupted alone', () => {
    expect(
      copy({ status: 'completed', errorMessage: 'Superseded by new push', terminalReason: null })
    ).toBeNull();
  });

  it('shows nothing when there is no stored message to explain', () => {
    expect(copy({ status: 'cancelled', errorMessage: null })).toBeNull();
  });

  it('explains a review replaced by a newer commit, by reason or by message', () => {
    const expected = {
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonSuperseded'),
      namesRecovery: false,
    };
    expect(copy({ status: 'cancelled', errorMessage: 'Superseded by new push' })).toEqual(expected);
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Superseded by duplicate merge-commit continuation',
      })
    ).toEqual(expected);
    expect(
      copy({ status: 'cancelled', errorMessage: 'worker stopped', terminalReason: 'superseded' })
    ).toEqual(expected);
  });

  it('names the disconnected platform in the recovery step', () => {
    const message = 'Platform integration disconnected';
    expect(copy({ status: 'cancelled', errorMessage: message, platformLabel: 'GitLab' })).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonIntegrationDisconnected', {
        platform: 'GitLab',
      }),
      namesRecovery: true,
    });
  });

  it('explains both Bitbucket cancellation causes', () => {
    expect(copy({ status: 'cancelled', errorMessage: 'Bitbucket Code Reviewer disabled' })).toEqual(
      {
        message: i18n.t('codeReviewer.reviewDetail.cancelReasonBitbucketReviewerDisabled'),
        namesRecovery: true,
      }
    );
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Bitbucket pull request state superseded this review',
      })
    ).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonBitbucketPullRequestChanged'),
      namesRecovery: false,
    });
  });

  it('does not misclassify merged or closed pull requests as superseded', () => {
    const expected = {
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonCancelled'),
      namesRecovery: false,
    };
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Pull request was merged',
        terminalReason: 'superseded',
      })
    ).toEqual(expected);
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Pull request is no longer open',
        terminalReason: 'superseded',
      })
    ).toEqual(expected);
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'Pull request was closed',
        terminalReason: 'pull_request_closed',
      })
    ).toEqual(expected);
  });

  it('falls back to the outcome for a cause the row cannot tell apart', () => {
    expect(copy({ status: 'cancelled', errorMessage: 'Cancelled by user' })).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonCancelled'),
      namesRecovery: false,
    });
    expect(copy({ status: 'interrupted', errorMessage: 'container restarted' })).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonInterrupted'),
      namesRecovery: false,
    });
  });

  it('reads an interrupt persisted as cancelled by its reason', () => {
    expect(
      copy({
        status: 'cancelled',
        errorMessage: 'container restarted',
        terminalReason: 'interrupted',
      })
    ).toEqual({
      message: i18n.t('codeReviewer.reviewDetail.cancelReasonInterrupted'),
      namesRecovery: false,
    });
  });
});
