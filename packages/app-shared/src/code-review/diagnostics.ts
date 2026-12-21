import {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  type CodeReviewActionRequiredReason,
} from './action-required';

/**
 * Stored cancellation and dispatch-failure diagnostics.
 *
 * These strings are persisted in `error_message` and sent to the worker as
 * cancel reasons, so their exact bytes are part of the stored-data contract.
 * Every writer and every reader imports them from here instead of repeating
 * the phrase.
 */
export const CODE_REVIEW_DIAGNOSTIC_MESSAGES = {
  integrationDisconnected: 'Platform integration disconnected',
  bitbucketReviewerDisabled: 'Bitbucket Code Reviewer disabled',
  bitbucketPullRequestSuperseded: 'Bitbucket pull request state superseded this review',
  pullRequestClosed: 'Pull request was closed',
  pullRequestMerged: 'Pull request was merged',
  pullRequestNoLongerOpen: 'Pull request is no longer open',
  supersededByNewPush: 'Superseded by new push',
  supersededByVerifiedMergeRequestDelivery: 'Superseded by a verified merge request delivery',
  supersededByDuplicateMergeCommitContinuation: 'Superseded by duplicate merge-commit continuation',
  reviewCancelledBeforeDispatch: 'Review cancelled before dispatch',
  dispatchServiceUnreachable:
    'Dispatch failed: could not reach the code review service. ' +
    'It may be offline — retry the review once it is running.',
} as const;

/** Stored diagnostics written as "Superseded by ..." are classified together. */
export const CODE_REVIEW_SUPERSEDED_MESSAGE_PREFIX = 'Superseded by ';

export type CodeReviewCancellationCauseKind =
  | 'integration-disconnected'
  | 'pull-request-closed'
  | 'bitbucket-reviewer-disabled'
  | 'bitbucket-pull-request-changed'
  | 'pull-request-no-longer-open'
  | 'pull-request-merged'
  | 'superseded'
  | 'interrupted'
  | 'cancelled';

export type CodeReviewCancellationCause = { kind: CodeReviewCancellationCauseKind };

/**
 * Classify a cancelled or interrupted review from its stored row. Returns null
 * when the row is not cancelled/interrupted or carries no message to explain.
 *
 * Precedence is part of the contract: the disconnected cause before the
 * `pull_request_closed` terminal reason, explicit stored messages next, then
 * the superseded reason/prefix, and finally the outcome fallback.
 */
export function classifyCodeReviewCancellation(input: {
  status: string | null | undefined;
  terminalReason?: string | null;
  errorMessage: string | null | undefined;
}): CodeReviewCancellationCause | null {
  if (input.status !== 'cancelled' && input.status !== 'interrupted') return null;
  const message = input.errorMessage;
  if (!message) return null;

  if (message === CODE_REVIEW_DIAGNOSTIC_MESSAGES.integrationDisconnected) {
    return { kind: 'integration-disconnected' };
  }
  if (input.terminalReason === 'pull_request_closed') {
    return { kind: 'pull-request-closed' };
  }
  if (message === CODE_REVIEW_DIAGNOSTIC_MESSAGES.bitbucketReviewerDisabled) {
    return { kind: 'bitbucket-reviewer-disabled' };
  }
  if (message === CODE_REVIEW_DIAGNOSTIC_MESSAGES.bitbucketPullRequestSuperseded) {
    return { kind: 'bitbucket-pull-request-changed' };
  }
  if (message === CODE_REVIEW_DIAGNOSTIC_MESSAGES.pullRequestNoLongerOpen) {
    return { kind: 'pull-request-no-longer-open' };
  }
  if (message === CODE_REVIEW_DIAGNOSTIC_MESSAGES.pullRequestMerged) {
    return { kind: 'pull-request-merged' };
  }
  if (
    input.terminalReason === 'superseded' ||
    message.startsWith(CODE_REVIEW_SUPERSEDED_MESSAGE_PREFIX)
  ) {
    return { kind: 'superseded' };
  }
  // The status callback persists a cloud-agent interrupt as `cancelled` with
  // reason `interrupted`, so the reason decides the outcome word.
  const interrupted = input.status === 'interrupted' || input.terminalReason === 'interrupted';
  return { kind: interrupted ? 'interrupted' : 'cancelled' };
}

export type CodeReviewFailureClassification =
  | { kind: 'action-required'; reason: CodeReviewActionRequiredReason }
  | { kind: 'service-unavailable' }
  | { kind: 'generic' };

/**
 * Classify a failed review from its persisted attempt fields. Uses the same
 * service-unreachable message written by the dispatch path and the canonical
 * action-required reason list.
 */
export function classifyCodeReviewFailure(
  errorMessage: string | null | undefined,
  terminalReason?: string | null
): CodeReviewFailureClassification {
  const actionRequiredReason = CODE_REVIEW_ACTION_REQUIRED_REASONS.find(
    reason => reason === terminalReason
  );
  if (actionRequiredReason) {
    return { kind: 'action-required', reason: actionRequiredReason };
  }
  if (errorMessage === CODE_REVIEW_DIAGNOSTIC_MESSAGES.dispatchServiceUnreachable) {
    return { kind: 'service-unavailable' };
  }
  return { kind: 'generic' };
}
