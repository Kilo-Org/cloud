/**
 * The council editor's read gate. On a council-capable platform, the review
 * config and repository lists can start with the entitlement read instead of
 * waiting for it to settle, because both are required by the editor the
 * entitlement is checking for. Personal scopes, builds without the rollout
 * flag, Bitbucket, and settled refusals never start those speculative reads.
 */
export function councilQueriesEnabled(input: {
  pending: boolean;
  allowed: boolean;
  platformSupportsCouncil: boolean;
  personal: boolean;
}): boolean {
  if (input.personal || !input.platformSupportsCouncil) {
    return false;
  }
  if (input.pending) {
    return true;
  }
  return input.allowed;
}

/** The fixed height of one council repository option row. */
export const COUNCIL_REPOSITORY_ROW_HEIGHT = 48;

/** How many repository option rows the bounded nested viewport shows. */
export const COUNCIL_REPOSITORY_VISIBLE_ROWS = 6;

export type CouncilRepositoryListPlan =
  | { virtualized: false; viewportRows: number; height: null }
  | { virtualized: true; viewportRows: number; height: number };

/**
 * Plans the council repository option list. Selections that fit in the
 * viewport keep their natural-height grouped card; longer selections render
 * through a bounded nested list capped to six row heights.
 */
export function councilRepositoryListPlan(count: number): CouncilRepositoryListPlan {
  if (count > COUNCIL_REPOSITORY_VISIBLE_ROWS) {
    return {
      virtualized: true,
      viewportRows: COUNCIL_REPOSITORY_VISIBLE_ROWS,
      height: COUNCIL_REPOSITORY_VISIBLE_ROWS * COUNCIL_REPOSITORY_ROW_HEIGHT,
    };
  }
  return { virtualized: false, viewportRows: count, height: null };
}
