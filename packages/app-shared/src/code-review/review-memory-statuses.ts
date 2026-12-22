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
 * Statuses shown on the web and mobile Review Memory dashboards, in display/filter order.
 *
 * This is intentionally distinct from the backend scope-holding active-proposal statuses, which
 * exclude `change_request_opened`.
 */
export const REVIEW_MEMORY_DASHBOARD_PROPOSAL_STATUSES = [
  'open',
  'edited',
  'opening_change_request',
  'change_request_opened',
  'change_request_failed',
] as const satisfies readonly ReviewMemoryProposalStatus[];

/**
 * Statuses that still occupy the proposal's scope. A proposal in one of these
 * statuses holds its scope and can still be superseded.
 */
export const REVIEW_MEMORY_ACTIVE_PROPOSAL_STATUSES = [
  'open',
  'edited',
  'opening_change_request',
  'change_request_failed',
] as const satisfies readonly ReviewMemoryProposalStatus[];

/**
 * Statuses that can still be edited or approved into a change request.
 */
export const REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES = [
  'open',
  'edited',
  'change_request_failed',
] as const satisfies readonly ReviewMemoryProposalStatus[];

/**
 * Statuses that no longer hold their scope and may be pruned by retention.
 */
export const REVIEW_MEMORY_TERMINAL_PRUNABLE_PROPOSAL_STATUSES = [
  'rejected',
  'change_request_opened',
  'superseded',
] as const satisfies readonly ReviewMemoryProposalStatus[];

const EDITABLE_PROPOSAL_STATUS_SET: ReadonlySet<ReviewMemoryProposalStatus> = new Set(
  REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES
);

export function isReviewMemoryProposalEditable(
  status: ReviewMemoryProposalStatus
): status is (typeof REVIEW_MEMORY_EDITABLE_PROPOSAL_STATUSES)[number] {
  return EDITABLE_PROPOSAL_STATUS_SET.has(status);
}
