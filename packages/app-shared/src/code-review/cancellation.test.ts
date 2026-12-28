import { describe, expect, it } from 'vitest';

import {
  CODE_REVIEW_CANCELLATION_MESSAGES,
  CODE_REVIEW_SUPERSEDED_MESSAGE_PREFIX,
  classifyCodeReviewCancellation,
  getCodeReviewCancellationCopy,
} from './cancellation';

const classify = (over: {
  status?: string | null;
  terminalReason?: string | null;
  errorMessage?: string | null;
}) =>
  classifyCodeReviewCancellation({
    status: 'cancelled',
    terminalReason: 'user_cancelled',
    errorMessage: 'Cancelled by user',
    ...over,
  });

describe('CODE_REVIEW_CANCELLATION_MESSAGES', () => {
  it('keeps every persisted diagnostic byte-for-byte identical', () => {
    expect(CODE_REVIEW_CANCELLATION_MESSAGES).toEqual({
      integrationDisconnected: 'Platform integration disconnected',
      bitbucketReviewerDisabled: 'Bitbucket Code Reviewer disabled',
      bitbucketPullRequestChanged: 'Bitbucket pull request state superseded this review',
      pullRequestNoLongerOpen: 'Pull request is no longer open',
      pullRequestMerged: 'Pull request was merged',
      pullRequestClosed: 'Pull request was closed',
      supersededByNewPush: 'Superseded by new push',
      supersededByVerifiedMergeRequestDelivery: 'Superseded by a verified merge request delivery',
      supersededByDuplicateMergeCommitContinuation:
        'Superseded by duplicate merge-commit continuation',
      cancelledBeforeDispatch: 'Review cancelled before dispatch',
    });
    expect(CODE_REVIEW_SUPERSEDED_MESSAGE_PREFIX).toBe('Superseded by ');
  });
});

describe('classifyCodeReviewCancellation', () => {
  it('returns null for reviews that did not end cancelled or interrupted', () => {
    expect(classify({ status: 'completed', errorMessage: 'Superseded by new push' })).toBeNull();
    expect(classify({ status: 'failed', errorMessage: 'Superseded by new push' })).toBeNull();
  });

  it('returns null when the row stores no message to explain', () => {
    expect(classify({ errorMessage: null })).toBeNull();
    expect(classify({ errorMessage: '' })).toBeNull();
  });

  it('classifies the disconnected integration before any superseded reason', () => {
    expect(
      classify({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.integrationDisconnected,
      })
    ).toBe('integration_disconnected');
  });

  it('classifies a closed pull request by its terminal reason before the message map', () => {
    expect(
      classify({
        terminalReason: 'pull_request_closed',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestMerged,
      })
    ).toBe('pull_request_closed');
  });

  it('classifies exact diagnostics before falling back to superseded', () => {
    expect(
      classify({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestMerged,
      })
    ).toBe('pull_request_merged');
    expect(
      classify({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestNoLongerOpen,
      })
    ).toBe('pull_request_no_longer_open');
    expect(
      classify({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketPullRequestChanged,
      })
    ).toBe('bitbucket_pull_request_changed');
    expect(
      classify({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketReviewerDisabled,
      })
    ).toBe('bitbucket_reviewer_disabled');
  });

  it('classifies superseded rows by terminal reason or legacy prefix', () => {
    expect(
      classify({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush,
      })
    ).toBe('superseded');
    expect(
      classify({
        terminalReason: null,
        errorMessage: 'Superseded by duplicate merge-commit continuation',
      })
    ).toBe('superseded');
    expect(
      classify({
        terminalReason: 'superseded',
        errorMessage: 'worker stopped',
      })
    ).toBe('superseded');
  });

  it('classifies interrupts by status or reason', () => {
    expect(classify({ status: 'interrupted', errorMessage: 'container restarted' })).toBe(
      'interrupted'
    );
    expect(classify({ terminalReason: 'interrupted', errorMessage: 'container restarted' })).toBe(
      'interrupted'
    );
  });

  it('falls back to cancelled for unattributable diagnostics', () => {
    expect(classify({ errorMessage: 'Cancelled by user' })).toBe('cancelled');
  });

  it('does not resolve inherited object members from the message map', () => {
    expect(classify({ errorMessage: 'constructor' })).toBe('cancelled');
    expect(classify({ errorMessage: '__proto__' })).toBe('cancelled');
  });
});

describe('getCodeReviewCancellationCopy', () => {
  const copy = (over: {
    status?: string | null;
    terminalReason?: string | null;
    errorMessage?: string | null;
    platform?: string | null;
  }) =>
    getCodeReviewCancellationCopy({
      status: 'cancelled',
      terminalReason: 'user_cancelled',
      errorMessage: 'Cancelled by user',
      platform: 'github',
      ...over,
    });

  it('returns null when classification yields no cause', () => {
    expect(copy({ status: 'completed' })).toBeNull();
    expect(copy({ errorMessage: null })).toBeNull();
  });

  it('formats the English copy for every cause', () => {
    expect(
      copy({
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.integrationDisconnected,
        platform: 'gitlab',
      })
    ).toEqual({
      label: 'Cancelled',
      message:
        'GitLab is disconnected, so this review was cancelled. Reconnect it, then re-run the review.',
    });
    expect(
      copy({
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.integrationDisconnected,
        platform: 'bitbucket',
      })?.message
    ).toContain('Bitbucket is disconnected');
    expect(
      copy({
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.integrationDisconnected,
        platform: 'github',
      })?.message
    ).toContain('GitHub is disconnected');
    expect(
      copy({
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.integrationDisconnected,
        platform: 'unknown',
      })?.message
    ).toContain('The integration is disconnected');

    expect(
      copy({
        terminalReason: 'pull_request_closed',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestClosed,
      })
    ).toEqual({
      label: 'Cancelled',
      message:
        'The pull request was closed before this review started. Reopen it, then retry the review.',
    });
    expect(
      copy({
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketReviewerDisabled,
      })?.message
    ).toBe(
      'Code Reviewer was turned off for Bitbucket, so this review was cancelled. Enable it again, then re-run the review.'
    );
    expect(
      copy({
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketPullRequestChanged,
      })?.message
    ).toBe('The Bitbucket pull request changed, so this review was replaced.');
    expect(
      copy({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestNoLongerOpen,
      })?.message
    ).toBe('The pull request was merged or closed, so this review was cancelled.');
    expect(
      copy({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestMerged,
      })?.message
    ).toBe('The pull request was merged, so this review was cancelled.');
    expect(
      copy({
        terminalReason: 'superseded',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush,
      })?.message
    ).toBe('A newer commit was pushed, so this review was replaced.');
    expect(copy({ status: 'interrupted', errorMessage: 'container restarted' })).toEqual({
      label: 'Interrupted',
      message: 'This review was interrupted.',
    });
    expect(copy({ errorMessage: 'Cancelled by user' })).toEqual({
      label: 'Cancelled',
      message: 'This review was cancelled.',
    });
  });

  it('keeps the outcome label when an interrupt stores a specific cause', () => {
    expect(
      copy({
        status: 'cancelled',
        terminalReason: 'interrupted',
        errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush,
      })
    ).toEqual({
      label: 'Interrupted',
      message: 'A newer commit was pushed, so this review was replaced.',
    });
  });
});
