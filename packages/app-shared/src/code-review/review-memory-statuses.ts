/**
 * Proposal statuses shown on the web and mobile Review Memory dashboards, in display/filter order.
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
] as const;
