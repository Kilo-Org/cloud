// Ported from apps/mobile/src/lib/hooks/use-code-reviews.ts (hasInFlightReview),
// apps/mobile/src/components/code-reviewer/review-detail-screen.tsx (CANCELLABLE_STATUSES,
// RETRIGGERABLE_STATUSES), apps/mobile/src/components/code-reviewer/review-list-screen.tsx
// (STATUS_META labels), and apps/web/src/components/code-reviews/CodeReviewJobsCard.tsx /
// CodeReviewDetailClient.tsx (statusConfig labels, in-flight/cancellable/retriggerable inline
// sets). All four copies used the identical status lists — verified while porting.
export const CODE_REVIEW_STATUSES = [
  'pending',
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export type CodeReviewStatus = (typeof CODE_REVIEW_STATUSES)[number];

// Label strings only — both web copies and mobile's STATUS_META agree on
// these exact strings. Icons/tone classes are platform-specific and stay
// local to each app.
export const CODE_REVIEW_STATUS_LABELS: Record<CodeReviewStatus, string> = {
  pending: 'Pending',
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
};

// In-flight and cancellable currently mean the exact same set of statuses
// everywhere this was duplicated (mobile's CANCELLABLE_STATUSES, web's
// polling/cancel-button gates) — one underlying set, two names for the two
// call-site meanings.
export const CODE_REVIEW_IN_FLIGHT_STATUSES = ['pending', 'queued', 'running'] as const;
export const CODE_REVIEW_TERMINAL_STATUSES = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export const CODE_REVIEW_RETRIGGERABLE_STATUSES = ['failed', 'cancelled', 'interrupted'] as const;

const IN_FLIGHT_STATUSES = new Set<CodeReviewStatus>(CODE_REVIEW_IN_FLIGHT_STATUSES);
const TERMINAL_STATUSES = new Set<CodeReviewStatus>(CODE_REVIEW_TERMINAL_STATUSES);
const RETRIGGERABLE_STATUSES = new Set<CodeReviewStatus>(CODE_REVIEW_RETRIGGERABLE_STATUSES);

export function isCodeReviewStatus(status: string): status is CodeReviewStatus {
  return (CODE_REVIEW_STATUSES as readonly string[]).includes(status);
}

export function isInFlightReviewStatus(status: string): boolean {
  return isCodeReviewStatus(status) && IN_FLIGHT_STATUSES.has(status);
}

export const isCancellableReviewStatus = isInFlightReviewStatus;

export function isRetriggerableReviewStatus(status: string): boolean {
  return isCodeReviewStatus(status) && RETRIGGERABLE_STATUSES.has(status);
}

export type TerminalCodeReviewStatus = (typeof CODE_REVIEW_TERMINAL_STATUSES)[number];

export function isTerminalReviewStatus(status: string): status is TerminalCodeReviewStatus {
  return isCodeReviewStatus(status) && TERMINAL_STATUSES.has(status);
}

// A cancelled review whose `terminal_reason` is `superseded` was replaced by a
// newer commit, so there is no head to re-review and the server refuses the
// retry. The Retry control must not be offered for it.
export function canRetriggerReview(review: {
  status: string;
  terminal_reason: string | null | undefined;
}): boolean {
  return isRetriggerableReviewStatus(review.status) && review.terminal_reason !== 'superseded';
}

export function hasInFlightReview(reviews: readonly { status: string }[]): boolean {
  return reviews.some(review => isInFlightReviewStatus(review.status));
}

/**
 * The terminal reasons a cancellation request may carry. This matches the type
 * the code review database layer uses when it cancels a review row: a user
 * cancel, a supersede, or a pull request that closed. Every other terminal
 * reason describes a failure or an exclusion, so the cancel endpoint rejects it.
 */
export const CANCEL_REVIEW_TERMINAL_REASONS = [
  'user_cancelled',
  'superseded',
  'pull_request_closed',
] as const;
export type CancelReviewTerminalReason = (typeof CANCEL_REVIEW_TERMINAL_REASONS)[number];
