// Canonical review memory proposal lifecycle contract shared by the database
// layer, tRPC router, web UI and mobile app. These values must stay in lockstep
// with the partial unique indexes in packages/db and the draft validation in
// both clients.

export const REVIEW_MEMORY_PROPOSAL_STATUSES = [
  'open',
  'edited',
  'rejected',
  'opening_change_request',
  'change_request_opened',
  'change_request_failed',
  'superseded',
] as const;
export type ReviewMemoryProposalStatus = (typeof REVIEW_MEMORY_PROPOSAL_STATUSES)[number];

/**
 * Statuses that still occupy the proposal's scope. A proposal in one of these
 * statuses holds its scope and can still be superseded. Must match the partial
 * unique index predicate in packages/db.
 */
export const REVIEW_MEMORY_ACTIVE_PROPOSAL_STATUSES = [
  'open',
  'edited',
  'opening_change_request',
  'change_request_failed',
] as const;

/**
 * Statuses that can still be edited or approved into a change request.
 */
export const REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES = [
  'open',
  'edited',
  'change_request_failed',
] as const;

/**
 * Statuses shown in the web and mobile proposal lists: active proposals plus
 * opened proposals that remain inspectable. Rejected and superseded proposals
 * are intentionally excluded.
 */
export const REVIEW_MEMORY_LISTED_PROPOSAL_STATUSES = [
  'open',
  'edited',
  'opening_change_request',
  'change_request_opened',
  'change_request_failed',
] as const;

export const REVIEW_MEMORY_PROPOSAL_LIMITS = {
  titleChars: 140,
  rationaleChars: 1_500,
  proposedMarkdownChars: 4_000,
  evidenceEventIds: 20,
} as const;

export function isReviewMemoryProposalEditable(
  status: ReviewMemoryProposalStatus
): status is (typeof REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES)[number] {
  return (REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES as readonly string[]).includes(status);
}
