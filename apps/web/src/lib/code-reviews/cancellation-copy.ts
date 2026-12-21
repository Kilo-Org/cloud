import {
  classifyCodeReviewCancellation,
  type CodeReviewCancellationCauseKind,
} from '@kilocode/app-shared/code-review';

/**
 * Reader-facing copy for a review that ended cancelled or interrupted.
 *
 * The cancellation writers store a short internal diagnostic in `error_message`
 * (see `apps/web/src/lib/code-reviews/db/code-reviews.ts`) and keep doing so:
 * the phrase is a diagnostic for us, it is not written for the customer, and it
 * is not translated. Every surface that shows a review classifies the cause
 * through the shared diagnostics module and maps it here instead.
 *
 * Causes the stored row can tell apart say what happened and what to do next.
 * Every other cancellation names the outcome rather than echoing the phrase,
 * because inventing a cause for a row we cannot attribute would be wrong.
 */

/** Label shown beside the message: the outcome, in the same voice as the status. */
export type CodeReviewCancellationCopy = {
  label: 'Cancelled' | 'Interrupted';
  message: string;
};

type CauseCopyKey = Exclude<CodeReviewCancellationCauseKind, 'integration-disconnected'>;

const CAUSE_COPY: Record<CauseCopyKey, string> = {
  'pull-request-closed':
    'The pull request was closed before this review started. Reopen it, then retry the review.',
  'bitbucket-reviewer-disabled':
    'Code Reviewer was turned off for Bitbucket, so this review was cancelled. Enable it again, then re-run the review.',
  'bitbucket-pull-request-changed':
    'The Bitbucket pull request changed, so this review was replaced.',
  'pull-request-no-longer-open':
    'The pull request was merged or closed, so this review was cancelled.',
  'pull-request-merged': 'The pull request was merged, so this review was cancelled.',
  superseded: 'A newer commit was pushed, so this review was replaced.',
  interrupted: 'This review was interrupted.',
  cancelled: 'This review was cancelled.',
};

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
  // The status callback persists a cloud-agent interrupt as `cancelled` with
  // reason `interrupted` (see `codeReviewTerminalOutcome`), so the reason
  // decides the outcome word, not the status alone.
  const interrupted = input.status === 'interrupted' || input.terminalReason === 'interrupted';
  const label = interrupted ? 'Interrupted' : 'Cancelled';

  const kind = cause.kind;
  if (kind === 'integration-disconnected') {
    return {
      label,
      message: `${platformLabel(input.platform)} is disconnected, so this review was cancelled. Reconnect it, then re-run the review.`,
    };
  }

  return { label, message: CAUSE_COPY[kind] };
}
