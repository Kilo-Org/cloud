// Pure helpers for the review-detail screen. Kept dependency-free so they can be
// unit-tested without mounting the screen or importing React Native / tRPC.

import {
  classifyCodeReviewCancellation,
  CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE,
  type CodeReviewCancellationCause,
  type CouncilFindingSeverity,
  isCodeReviewActionRequiredReason,
  isInFlightReviewStatus,
} from '@kilocode/app-shared/code-review';
import { i18n } from '@/i18n';
import { ACTION_REQUIRED_KEYS } from '@/components/code-reviewer/action-required-keys';

/**
 * The catalog key for the findings section while it has no finding to draw.
 * The copy is a function of the review's status, never of the empty list alone:
 * "No findings" is a result, and only a review that ended with no result may
 * claim one. A review still in flight has not produced findings yet and a
 * cancelled or interrupted review ended before it could, so the screen never
 * reports a clean run for a review that has not finished. A failed review
 * reads "Results are unavailable": the line says that this section has nothing
 * to show and that results are unavailable, without restating the failure,
 * because the status badge and the failure reason card above it already carry
 * it, and the findings section never repeats an outcome. It must not read
 * "No findings" either, which is the result of a review that finished clean.
 */
export function findingsEmptyCopyKey(status: string): string {
  if (status === 'failed') {
    return 'codeReviewer.reviewDetail.findingsUnavailable';
  }
  if (status === 'cancelled' || status === 'interrupted') {
    return 'codeReviewer.reviewDetail.findingsEndedWithoutResults';
  }
  if (isInFlightReviewStatus(status)) {
    return 'codeReviewer.reviewDetail.findingsInProgress';
  }
  return 'codeReviewer.reviewDetail.noFindings';
}

export type ReviewConclusionCopy = {
  message: string;
  /** The sentence already ends with its own next step. */
  namesRecovery: boolean;
};

const REJECTED_PREFIX = 'GitLab rejected the connected credential while preparing this review of ';
const REJECTED_SUFFIX = '. Reconnect the GitLab integration, then retry.';
const DISPATCH_PREFIX = 'Dispatch failed: ';

/**
 * Whether a stored review error message came from a rejected GitLab
 * credential. Dispatch persists the message with a `Dispatch failed: ` prefix
 * while some surfaces store it verbatim, so both forms are accepted; the
 * repository name must also be non-empty.
 */
export function isRejectedGitLabCredentialError(message: string | null | undefined): boolean {
  if (!message) {
    return false;
  }
  const detail = message.startsWith(DISPATCH_PREFIX)
    ? message.slice(DISPATCH_PREFIX.length)
    : message;
  const minimumLength = REJECTED_PREFIX.length + REJECTED_SUFFIX.length;
  if (
    detail.length < minimumLength ||
    !detail.startsWith(REJECTED_PREFIX) ||
    !detail.endsWith(REJECTED_SUFFIX)
  ) {
    return false;
  }
  const repository = detail.slice(REJECTED_PREFIX.length, -REJECTED_SUFFIX.length);
  return repository.trim().length > 0;
}

// The conclusion sentence for a failed review, and whether that sentence already
// carries its next step. Most paths end with their own instruction — an
// action-required description says what to fix and then to enable Code Reviewer
// again, the rejected GitLab credential copy pairs with the reconnect control,
// and the service-unavailable copy names the moment to retry — so the caller
// must not print a second instruction under them. Only the generic failure
// statement has no next step of its own, and it does not promise one either:
// the caller renders the recovery control and this copy never asks for a retry
// the screen may not be able to offer.
export function reviewFailureCopy(
  t: typeof i18n.t,
  errorMessage: string | null,
  terminalReason?: string | null
): ReviewConclusionCopy {
  if (isCodeReviewActionRequiredReason(terminalReason)) {
    return { message: t(ACTION_REQUIRED_KEYS[terminalReason].description), namesRecovery: true };
  }
  if (isRejectedGitLabCredentialError(errorMessage)) {
    return {
      message: t('codeReviewer.reviewDetail.gitlabCredentialRejected'),
      namesRecovery: true,
    };
  }
  if (errorMessage === CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE) {
    return { message: t('codeReviewer.reviewDetail.serviceUnavailable'), namesRecovery: true };
  }
  return { message: t('codeReviewer.reviewDetail.reviewFailed'), namesRecovery: false };
}

type SeverityMeta = { labelKey: string; className: string };

// The copy and tone of a finding severity badge. Only these four labels need a
// key of their own; the other three English words already exist elsewhere in
// the catalog, and `pnpm check:i18n` allows one key per piece of copy. The
// Record annotation makes adding a severity without its metadata a type error.
const SEVERITY_META = {
  critical: { labelKey: 'common.critical', className: 'text-destructive' },
  warning: { labelKey: 'codeReviewer.gateThreshold.warning', className: 'text-warn' },
  suggestion: { labelKey: 'agentChat.suggestion.title', className: 'text-info' },
  nitpick: {
    labelKey: 'codeReviewer.reviewDetail.severityNitpick',
    className: 'text-muted-foreground',
  },
} satisfies Record<CouncilFindingSeverity, SeverityMeta>;

const UNKNOWN_SEVERITY_META: SeverityMeta = {
  labelKey: 'common.unknown',
  className: 'text-muted-foreground',
};

/**
 * The copy and tone for one council severity. A severity the council did not
 * define yet reads as the generic "unknown" copy instead of its raw token, so a
 * future tier never leaks an English identifier into a translated screen, and
 * prototype keys cannot inherit metadata from Object.prototype.
 */
export function severityMeta(severity: string): SeverityMeta {
  return Object.hasOwn(SEVERITY_META, severity)
    ? SEVERITY_META[severity as CouncilFindingSeverity]
    : UNKNOWN_SEVERITY_META;
}

/**
 * Localized explanation for a review that ended cancelled or interrupted, or
 * null when the row carries no stored message to explain. Classification lives
 * in `@kilocode/app-shared/code-review`, so web and mobile cannot drift on which
 * persisted diagnostic maps to which cause.
 *
 * `namesRecovery` tells the caller whether that sentence already states its next
 * step. Only the two causes the row can act on end with their own instruction —
 * reconnect the integration, enable the reviewer again — so a replacement or a
 * plain cancellation does not claim a way forward it never names.
 */
export function reviewCancellationCopy(
  t: typeof i18n.t,
  args: {
    status: string;
    errorMessage: string | null;
    terminalReason?: string | null;
    platformLabel: string;
  }
): ReviewConclusionCopy | null {
  const cause: CodeReviewCancellationCause | null = classifyCodeReviewCancellation(args);
  if (cause === null) {
    return null;
  }

  switch (cause) {
    case 'integration_disconnected': {
      return {
        message: t('codeReviewer.reviewDetail.cancelReasonIntegrationDisconnected', {
          platform: args.platformLabel,
        }),
        namesRecovery: true,
      };
    }
    case 'bitbucket_reviewer_disabled': {
      return {
        message: t('codeReviewer.reviewDetail.cancelReasonBitbucketReviewerDisabled'),
        namesRecovery: true,
      };
    }
    case 'bitbucket_pull_request_changed': {
      return {
        message: t('codeReviewer.reviewDetail.cancelReasonBitbucketPullRequestChanged'),
        namesRecovery: false,
      };
    }
    case 'superseded': {
      return {
        message: t('codeReviewer.reviewDetail.cancelReasonSuperseded'),
        namesRecovery: false,
      };
    }
    case 'pull_request_closed':
    case 'pull_request_no_longer_open':
    case 'pull_request_merged':
    case 'cancelled': {
      return {
        message: t('codeReviewer.reviewDetail.cancelReasonCancelled'),
        namesRecovery: false,
      };
    }
    case 'interrupted': {
      return {
        message: t('codeReviewer.reviewDetail.cancelReasonInterrupted'),
        namesRecovery: false,
      };
    }
    default: {
      const exhaustive: never = cause;
      return exhaustive;
    }
  }
}

export function gateThresholdLabel(threshold: string): string {
  switch (threshold) {
    case 'off': {
      return i18n.t('codeReviewer.gate.off');
    }
    case 'all': {
      return i18n.t('codeReviewer.gate.all');
    }
    case 'critical': {
      return i18n.t('codeReviewer.gate.critical');
    }
    case 'warning': {
      return i18n.t('codeReviewer.gate.warning');
    }
    default: {
      return i18n.t('common.unknown');
    }
  }
}

// Flatten the persisted council result into a single finding list. The council
// result stores findings per specialist; the detail screen renders them as one
// flat, paginated list. A null/absent council result (standard review, or a
// council run that has not reached a terminal state) yields no findings.
export function flattenCouncilFindings<F>(
  councilResult: { specialists: { findings: F[] }[] } | null | undefined
): F[] {
  if (!councilResult) {
    return [];
  }
  return councilResult.specialists.flatMap(specialist => specialist.findings);
}

// Human label for the code-owned aggregate decision. Null means the council ran
// in `advisory` mode and computed no verdict.
export function councilDecisionLabel(decision: 'pass' | 'block' | null | undefined): string {
  if (decision === 'pass') {
    return i18n.t('codeReviewer.decision.pass');
  }
  if (decision === 'block') {
    return i18n.t('codeReviewer.decision.block');
  }
  return i18n.t('codeReviewer.decision.noDecision');
}

// Human label for one specialist's binary vote. Null means the specialist
// returned no reliable result (not a `block`).
export function councilVoteLabel(vote: 'pass' | 'block' | null | undefined): string {
  if (vote === 'pass') {
    return i18n.t('codeReviewer.decision.pass');
  }
  if (vote === 'block') {
    return i18n.t('codeReviewer.decision.block');
  }
  return i18n.t('codeReviewer.decision.noResult');
}

// The retry control for a terminal review. The server rejects a retry of an
// automatic review (no `manual_config`) while Code Reviewer is off or its
// configuration needs attention, so the screen links to the settings instead.
// Null hides both while the config loads. An unknown config (no query, or a
// failed one) keeps Retry, because the server is the authority.
export function selectRetryAction(args: {
  hasManualConfig: boolean;
  configPending: boolean;
  config: { isEnabled: boolean; actionRequired: unknown } | undefined;
}): 'retry' | 'fix-settings' | null {
  if (args.hasManualConfig) {
    return 'retry';
  }
  if (args.configPending) {
    return null;
  }
  if (args.config === undefined) {
    return 'retry';
  }
  return args.config.isEnabled && args.config.actionRequired == null ? 'retry' : 'fix-settings';
}
