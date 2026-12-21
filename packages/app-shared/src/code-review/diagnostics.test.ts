import { describe, expect, it } from 'vitest';
import { CODE_REVIEW_ACTION_REQUIRED_REASONS } from './action-required';
import {
  CODE_REVIEW_DIAGNOSTIC_MESSAGES,
  classifyCodeReviewCancellation,
  classifyCodeReviewFailure,
} from './diagnostics';

describe('CODE_REVIEW_DIAGNOSTIC_MESSAGES', () => {
  it('keeps the persisted diagnostic strings byte-identical', () => {
    expect(CODE_REVIEW_DIAGNOSTIC_MESSAGES).toEqual({
      integrationDisconnected: 'Platform integration disconnected',
      bitbucketReviewerDisabled: 'Bitbucket Code Reviewer disabled',
      bitbucketPullRequestSuperseded: 'Bitbucket pull request state superseded this review',
      pullRequestClosed: 'Pull request was closed',
      pullRequestMerged: 'Pull request was merged',
      pullRequestNoLongerOpen: 'Pull request is no longer open',
      supersededByNewPush: 'Superseded by new push',
      supersededByVerifiedMergeRequestDelivery: 'Superseded by a verified merge request delivery',
      supersededByDuplicateMergeCommitContinuation:
        'Superseded by duplicate merge-commit continuation',
      reviewCancelledBeforeDispatch: 'Review cancelled before dispatch',
      dispatchServiceUnreachable:
        'Dispatch failed: could not reach the code review service. ' +
        'It may be offline — retry the review once it is running.',
    });
  });
});

describe('classifyCodeReviewCancellation', () => {
  it('returns null outside cancelled/interrupted rows or without a message', () => {
    expect(
      classifyCodeReviewCancellation({
        status: 'completed',
        errorMessage: CODE_REVIEW_DIAGNOSTIC_MESSAGES.supersededByNewPush,
      })
    ).toBeNull();
    expect(classifyCodeReviewCancellation({ status: 'cancelled', errorMessage: null })).toBeNull();
  });

  it('classifies each explicit stored diagnostic', () => {
    const cases = [
      [CODE_REVIEW_DIAGNOSTIC_MESSAGES.integrationDisconnected, 'integration-disconnected'],
      [CODE_REVIEW_DIAGNOSTIC_MESSAGES.bitbucketReviewerDisabled, 'bitbucket-reviewer-disabled'],
      [
        CODE_REVIEW_DIAGNOSTIC_MESSAGES.bitbucketPullRequestSuperseded,
        'bitbucket-pull-request-changed',
      ],
      [CODE_REVIEW_DIAGNOSTIC_MESSAGES.pullRequestNoLongerOpen, 'pull-request-no-longer-open'],
      [CODE_REVIEW_DIAGNOSTIC_MESSAGES.pullRequestMerged, 'pull-request-merged'],
    ] as const;
    for (const [errorMessage, kind] of cases) {
      expect(classifyCodeReviewCancellation({ status: 'cancelled', errorMessage })).toEqual({
        kind,
      });
    }
  });

  it('classifies the closed terminal reason before the message map', () => {
    expect(
      classifyCodeReviewCancellation({
        status: 'cancelled',
        terminalReason: 'pull_request_closed',
        errorMessage: CODE_REVIEW_DIAGNOSTIC_MESSAGES.pullRequestClosed,
      })
    ).toEqual({ kind: 'pull-request-closed' });
    expect(
      classifyCodeReviewCancellation({
        status: 'cancelled',
        terminalReason: 'pull_request_closed',
        errorMessage: CODE_REVIEW_DIAGNOSTIC_MESSAGES.pullRequestMerged,
      })
    ).toEqual({ kind: 'pull-request-closed' });
  });

  it('classifies superseded by reason or prefix, and otherwise the outcome', () => {
    expect(
      classifyCodeReviewCancellation({
        status: 'cancelled',
        terminalReason: 'superseded',
        errorMessage: 'worker stopped',
      })
    ).toEqual({ kind: 'superseded' });
    expect(
      classifyCodeReviewCancellation({
        status: 'cancelled',
        errorMessage: CODE_REVIEW_DIAGNOSTIC_MESSAGES.supersededByDuplicateMergeCommitContinuation,
      })
    ).toEqual({ kind: 'superseded' });
    expect(
      classifyCodeReviewCancellation({ status: 'cancelled', errorMessage: 'Cancelled by user' })
    ).toEqual({ kind: 'cancelled' });
    expect(
      classifyCodeReviewCancellation({
        status: 'cancelled',
        terminalReason: 'interrupted',
        errorMessage: 'container restarted',
      })
    ).toEqual({ kind: 'interrupted' });
  });

  it('uses exact equality so inherited object members never resolve as causes', () => {
    for (const errorMessage of ['constructor', '__proto__', 'toString']) {
      expect(classifyCodeReviewCancellation({ status: 'cancelled', errorMessage })).toEqual({
        kind: 'cancelled',
      });
    }
  });
});

describe('classifyCodeReviewFailure', () => {
  it('classifies every canonical action-required reason with exact equality', () => {
    for (const reason of CODE_REVIEW_ACTION_REQUIRED_REASONS) {
      expect(classifyCodeReviewFailure('any diagnostic', reason)).toEqual({
        kind: 'action-required',
        reason,
      });
    }
  });

  it('classifies the shared service-unreachable message', () => {
    expect(
      classifyCodeReviewFailure(CODE_REVIEW_DIAGNOSTIC_MESSAGES.dispatchServiceUnreachable, null)
    ).toEqual({ kind: 'service-unavailable' });
  });

  it('falls back to generic for unknown or inherited values', () => {
    expect(classifyCodeReviewFailure('Internal diagnostic', 'upstream_error')).toEqual({
      kind: 'generic',
    });
    expect(classifyCodeReviewFailure('constructor', 'constructor')).toEqual({ kind: 'generic' });
  });
});
