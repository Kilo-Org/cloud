import type { CodeReviewPublicationStatus } from '@kilocode/db/schema-types';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * Stable, countable publication outcomes for provider code reviews.
 *
 * One event is written when an attempt's publication status is first recorded,
 * so Axiom can count published, failed, skipped and unverified completions per
 * provider without reading the database. The event never carries a repository,
 * provider credential, comment body or error text.
 */
export type CodeReviewPublicationProvider = 'github' | 'gitlab' | 'bitbucket';

export type CodeReviewPublicationOutcome = 'published' | 'failed' | 'skipped' | 'unknown';

/**
 * How the bounded re-read after a summary miss ended. `found` means the re-read
 * saw a genuine current summary, whether or not it changed the outcome. `empty`
 * means no genuine summary was visible, `error` means the read rejected, and
 * `timeout` means it hit the re-read deadline. The field is present only when
 * the re-read ran.
 */
export type CodeReviewPublicationRecheckResult = 'found' | 'empty' | 'error' | 'timeout';

export const CODE_REVIEW_PUBLICATION_REASONS = {
  SummaryMissing: 'summary_missing',
  ProviderPublicationDisabled: 'provider_publication_disabled',
  VerificationUnavailable: 'verification_unavailable',
  VerificationUnsupported: 'verification_unsupported',
} as const;

type PublicationOutcomeMapping = {
  outcome: CodeReviewPublicationOutcome;
  reason: string | null;
};

const STATUS_OUTCOMES: Record<CodeReviewPublicationStatus, PublicationOutcomeMapping> = {
  published: { outcome: 'published', reason: null },
  unchanged: { outcome: 'published', reason: null },
  missing: {
    outcome: 'failed',
    reason: CODE_REVIEW_PUBLICATION_REASONS.SummaryMissing,
  },
  not_applicable: {
    outcome: 'skipped',
    reason: CODE_REVIEW_PUBLICATION_REASONS.ProviderPublicationDisabled,
  },
  unknown: {
    outcome: 'unknown',
    reason: CODE_REVIEW_PUBLICATION_REASONS.VerificationUnavailable,
  },
};

export function isCodeReviewPublicationProvider(
  value: string
): value is CodeReviewPublicationProvider {
  return value === 'github' || value === 'gitlab' || value === 'bitbucket';
}

export function publicationOutcomeForStatus(
  status: CodeReviewPublicationStatus
): PublicationOutcomeMapping {
  return STATUS_OUTCOMES[status];
}

/**
 * Confirmed failures are named `summary_missing` to keep the GitLab event
 * introduced with the missing-summary gate stable; every other outcome uses the
 * `publication_<outcome>` suffix.
 */
export function publicationOutcomeEventName(
  provider: CodeReviewPublicationProvider,
  outcome: CodeReviewPublicationOutcome
): string {
  return outcome === 'failed'
    ? `code_review_${provider}_summary_missing`
    : `code_review_${provider}_publication_${outcome}`;
}

export type CodeReviewPublicationOutcomeLog = {
  event: string;
  provider: CodeReviewPublicationProvider;
  outcome: CodeReviewPublicationOutcome;
  publicationStatus: CodeReviewPublicationStatus;
  reason?: string;
  /** Set when a bounded re-read after a summary miss decided the outcome. */
  recheck?: boolean;
  recheckResult?: CodeReviewPublicationRecheckResult;
  reviewId: string;
  attemptId: string;
};

export function codeReviewPublicationOutcomeLog(input: {
  provider: CodeReviewPublicationProvider;
  status: CodeReviewPublicationStatus;
  reviewId: string;
  attemptId: string;
  /** Overrides the status default, for a provider-specific unverified reason. */
  reason?: string;
  recheck?: boolean;
  recheckResult?: CodeReviewPublicationRecheckResult;
}): CodeReviewPublicationOutcomeLog {
  const mapping = publicationOutcomeForStatus(input.status);
  const reason = input.reason ?? mapping.reason;
  return {
    event: publicationOutcomeEventName(input.provider, mapping.outcome),
    provider: input.provider,
    outcome: mapping.outcome,
    publicationStatus: input.status,
    ...(reason === null ? {} : { reason }),
    ...(input.recheck === undefined ? {} : { recheck: input.recheck }),
    ...(input.recheckResult === undefined ? {} : { recheckResult: input.recheckResult }),
    reviewId: input.reviewId,
    attemptId: input.attemptId,
  };
}

export function logCodeReviewPublicationOutcome(input: {
  provider: CodeReviewPublicationProvider;
  status: CodeReviewPublicationStatus;
  reviewId: string;
  attemptId: string;
  reason?: string;
  recheck?: boolean;
  recheckResult?: CodeReviewPublicationRecheckResult;
}): void {
  const event = codeReviewPublicationOutcomeLog(input);
  logExceptInTest(`[code-review-status] ${event.event}`, {
    event: event.event,
    provider: event.provider,
    outcome: event.outcome,
    publicationStatus: event.publicationStatus,
    ...(event.reason === undefined ? {} : { reason: event.reason }),
    ...(event.recheck === undefined ? {} : { recheck: event.recheck }),
    ...(event.recheckResult === undefined ? {} : { recheckResult: event.recheckResult }),
    reviewId: event.reviewId,
    attemptId: event.attemptId,
  });
}
