/**
 * Single client-safe source of truth for the labels produced by code-review
 * cancellation analysis.
 */
export const CODE_REVIEW_CANCELLATION_REASON = {
  modelUnavailable: 'Model no longer available',
  superseded: 'Superseded by new commit',
  streamTimeout: 'Stream timeout',
  explicitlyCancelled: 'Explicitly cancelled',
  processKilled: 'Process killed',
  userInterrupted: 'User interrupted',
  noReasonProvided: 'No reason provided',
  other: 'Other',
} as const;

export type CodeReviewCancellationReason =
  (typeof CODE_REVIEW_CANCELLATION_REASON)[keyof typeof CODE_REVIEW_CANCELLATION_REASON];
