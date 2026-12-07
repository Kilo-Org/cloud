import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { CodeReviewActionRequiredReason } from '../action-required-shared';
import type { CodeReviewPlatform } from '../core/schemas';

/**
 * Stable, countable dispatch outcomes for provider code reviews.
 *
 * One line is written for a confirmed dispatch outcome. Axiom counts these
 * lines by platform and distinct reviewId. The line carries only fixed reason
 * codes. A failure with no confirmed cause uses `unknown`.
 */
export type CodeReviewDispatchOutcome = 'dispatched' | 'refused' | 'failed';

export const CODE_REVIEW_DISPATCH_REASONS = {
  InsufficientCredits: 'insufficient_credits',
  ReconnectRequired: 'reconnect_required',
  GitlabCredentialRejected: 'gitlab_credential_rejected',
  ConfigurationDisabled: 'configuration_disabled',
  ConnectionRefused: 'connection_refused',
  Unknown: 'unknown',
} as const;

/**
 * Why a dispatch stopped before the worker call. `refused` names the decision
 * the source can prove, not customer ownership: a typed GitLab credential
 * rejection can also be a Kilo grant refusal.
 */
export type CodeReviewDispatchRefusalReason =
  | (typeof CODE_REVIEW_DISPATCH_REASONS)['InsufficientCredits']
  | (typeof CODE_REVIEW_DISPATCH_REASONS)['ReconnectRequired']
  | (typeof CODE_REVIEW_DISPATCH_REASONS)['GitlabCredentialRejected']
  | (typeof CODE_REVIEW_DISPATCH_REASONS)['ConfigurationDisabled']
  | CodeReviewActionRequiredReason;

export type CodeReviewDispatchFailureReason =
  | (typeof CODE_REVIEW_DISPATCH_REASONS)['ConnectionRefused']
  | (typeof CODE_REVIEW_DISPATCH_REASONS)['Unknown'];

export type CodeReviewDispatchOutcomeDetails =
  | { outcome: 'dispatched' }
  | { outcome: 'refused'; reason: CodeReviewDispatchRefusalReason }
  | { outcome: 'failed'; reason: CodeReviewDispatchFailureReason };

type CodeReviewDispatchOutcomeLogBase = {
  event: 'code_review.dispatch_outcome';
  platform: CodeReviewPlatform;
  reviewId: string;
};

export type CodeReviewDispatchOutcomeLog =
  | (CodeReviewDispatchOutcomeLogBase & { outcome: 'dispatched' })
  | (CodeReviewDispatchOutcomeLogBase & {
      outcome: 'refused';
      reason: CodeReviewDispatchRefusalReason;
    })
  | (CodeReviewDispatchOutcomeLogBase & {
      outcome: 'failed';
      reason: CodeReviewDispatchFailureReason;
    });

export type CodeReviewDispatchOutcomeInput = CodeReviewDispatchOutcomeDetails & {
  platform: CodeReviewPlatform;
  reviewId: string;
};

export function codeReviewDispatchOutcomeLog(
  input: CodeReviewDispatchOutcomeInput
): CodeReviewDispatchOutcomeLog {
  if (input.outcome === 'dispatched') {
    return {
      event: 'code_review.dispatch_outcome',
      outcome: 'dispatched',
      platform: input.platform,
      reviewId: input.reviewId,
    };
  }
  if (input.outcome === 'refused') {
    return {
      event: 'code_review.dispatch_outcome',
      outcome: 'refused',
      platform: input.platform,
      reviewId: input.reviewId,
      reason: input.reason,
    };
  }
  return {
    event: 'code_review.dispatch_outcome',
    outcome: 'failed',
    platform: input.platform,
    reviewId: input.reviewId,
    reason: input.reason,
  };
}

export function logCodeReviewDispatchOutcome(input: CodeReviewDispatchOutcomeInput): void {
  logExceptInTest(JSON.stringify(codeReviewDispatchOutcomeLog(input)));
}
