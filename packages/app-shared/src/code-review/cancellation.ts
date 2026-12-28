/**
 * Single source of truth for code-review cancellation diagnostics.
 *
 * Writers persist one of the diagnostic phrases in `error_message`; readers on
 * web and mobile classify that phrase together with the terminal reason into a
 * cause, and render reader-facing copy from the cause. Keeping the phrases and
 * the precedence in this module stops writers, web, and mobile from drifting.
 */

export const CODE_REVIEW_CANCELLATION_MESSAGES = {
  integrationDisconnected: 'Platform integration disconnected',
  bitbucketReviewerDisabled: 'Bitbucket Code Reviewer disabled',
  bitbucketPullRequestChanged: 'Bitbucket pull request state superseded this review',
  pullRequestNoLongerOpen: 'Pull request is no longer open',
  pullRequestMerged: 'Pull request was merged',
  pullRequestClosed: 'Pull request was closed',
  supersededByNewPush: 'Superseded by new push',
  supersededByVerifiedMergeRequestDelivery: 'Superseded by a verified merge request delivery',
  supersededByDuplicateMergeCommitContinuation: 'Superseded by duplicate merge-commit continuation',
  cancelledBeforeDispatch: 'Review cancelled before dispatch',
} as const;

export const CODE_REVIEW_SUPERSEDED_MESSAGE_PREFIX = 'Superseded by ';

export type CodeReviewCancellationCause =
  | 'integration_disconnected'
  | 'bitbucket_reviewer_disabled'
  | 'bitbucket_pull_request_changed'
  | 'pull_request_no_longer_open'
  | 'pull_request_merged'
  | 'pull_request_closed'
  | 'superseded'
  | 'interrupted'
  | 'cancelled';

export type CodeReviewCancellationCopy = {
  label: 'Cancelled' | 'Interrupted';
  message: string;
};

/**
 * A Map rather than an object literal: the key is the raw `error_message`
 * column, so a value of `constructor` or `__proto__` would resolve an inherited
 * member on an object literal.
 */
const CAUSE_BY_MESSAGE = new Map<string, CodeReviewCancellationCause>([
  [CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketReviewerDisabled, 'bitbucket_reviewer_disabled'],
  [CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketPullRequestChanged, 'bitbucket_pull_request_changed'],
  [CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestNoLongerOpen, 'pull_request_no_longer_open'],
  [CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestMerged, 'pull_request_merged'],
]);

export function classifyCodeReviewCancellation(input: {
  status: string | null | undefined;
  terminalReason?: string | null | undefined;
  errorMessage: string | null | undefined;
}): CodeReviewCancellationCause | null {
  if (input.status !== 'cancelled' && input.status !== 'interrupted') return null;
  const message = input.errorMessage;
  // Nothing stored means nothing was explained away, so there is no notice to
  // render: the status alone is the whole outcome.
  if (!message) return null;

  if (message === CODE_REVIEW_CANCELLATION_MESSAGES.integrationDisconnected) {
    return 'integration_disconnected';
  }

  // A pull request closed unmerged can be reopened at the same commit, so this
  // reason wins even when the stored message names another supersession.
  if (input.terminalReason === 'pull_request_closed') {
    return 'pull_request_closed';
  }

  // Exact diagnostics win over the generic superseded reason: merged and closed
  // pull requests can be stored with `terminal_reason = 'superseded'`, and they
  // must never be explained as replaced by a newer commit.
  const exactCause = CAUSE_BY_MESSAGE.get(message);
  if (exactCause) return exactCause;

  if (
    input.terminalReason === 'superseded' ||
    message.startsWith(CODE_REVIEW_SUPERSEDED_MESSAGE_PREFIX)
  ) {
    return 'superseded';
  }

  // The status callback persists a cloud-agent interrupt as `cancelled` with
  // reason `interrupted`, so the reason decides the outcome.
  if (input.status === 'interrupted' || input.terminalReason === 'interrupted') {
    return 'interrupted';
  }

  return 'cancelled';
}

function platformLabel(platform: string | null | undefined): string {
  if (platform === 'github') return 'GitHub';
  if (platform === 'gitlab') return 'GitLab';
  if (platform === 'bitbucket') return 'Bitbucket';
  return 'The integration';
}

export function getCodeReviewCancellationCopy(input: {
  status: string | null | undefined;
  terminalReason: string | null | undefined;
  errorMessage: string | null | undefined;
  platform: string | null | undefined;
}): CodeReviewCancellationCopy | null {
  const cause = classifyCodeReviewCancellation(input);
  if (!cause) return null;

  const interrupted = input.status === 'interrupted' || input.terminalReason === 'interrupted';
  const label: CodeReviewCancellationCopy['label'] = interrupted ? 'Interrupted' : 'Cancelled';

  switch (cause) {
    case 'integration_disconnected':
      return {
        label,
        message: `${platformLabel(input.platform)} is disconnected, so this review was cancelled. Reconnect it, then re-run the review.`,
      };
    case 'pull_request_closed':
      return {
        label,
        message:
          'The pull request was closed before this review started. Reopen it, then retry the review.',
      };
    case 'bitbucket_reviewer_disabled':
      return {
        label,
        message:
          'Code Reviewer was turned off for Bitbucket, so this review was cancelled. Enable it again, then re-run the review.',
      };
    case 'bitbucket_pull_request_changed':
      return {
        label,
        message: 'The Bitbucket pull request changed, so this review was replaced.',
      };
    case 'pull_request_no_longer_open':
      return {
        label,
        message: 'The pull request was merged or closed, so this review was cancelled.',
      };
    case 'pull_request_merged':
      return {
        label,
        message: 'The pull request was merged, so this review was cancelled.',
      };
    case 'superseded':
      return {
        label,
        message: 'A newer commit was pushed, so this review was replaced.',
      };
    case 'interrupted':
      return {
        label,
        message: 'This review was interrupted.',
      };
    case 'cancelled':
      return {
        label,
        message: 'This review was cancelled.',
      };
    default: {
      const exhaustive: never = cause;
      return exhaustive;
    }
  }
}
