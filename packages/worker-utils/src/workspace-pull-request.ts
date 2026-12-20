import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * The one selection contract for the cached pull-request row of a Cloud Agent
 * workspace branch. Both the Worker and web read models compile these helpers
 * so tenant ownership, row validity and ordering cannot drift between surfaces.
 */

export const WORKSPACE_PULL_REQUEST_OPEN_STATES = ['open', 'draft'] as const;

/** A selectable branch PR row needs a real PR number, URL and sync timestamp. */
export function workspacePullRequestCandidateConditionSql(columns: {
  prNumber: SQLWrapper;
  prUrl: SQLWrapper;
  prLastSyncedAt: SQLWrapper;
}): SQL {
  return sql`${columns.prNumber} IS NOT NULL AND ${columns.prUrl} IS NOT NULL AND ${columns.prLastSyncedAt} IS NOT NULL`;
}

/** True only when the PR is open or draft; a null state is never treated as open. */
export function workspacePullRequestIsOpenSql(prState: SQLWrapper): SQL {
  return sql`coalesce(${prState} IN ('open', 'draft'), false)`;
}

/**
 * Open/draft PRs rank before closed/merged ones, then the highest PR number
 * wins. Returned as separate order terms so callers can append them after any
 * leading grouping columns.
 */
export function workspacePullRequestRankOrder(columns: {
  prState: SQLWrapper;
  prNumber: SQLWrapper;
}): [SQL, SQL] {
  return [
    sql`${workspacePullRequestIsOpenSql(columns.prState)} DESC`,
    sql`${columns.prNumber} DESC`,
  ];
}

/**
 * Strict tenant ownership: a personal row must name the user and have no
 * organization, while an organization row must name the organization and have
 * no user. Cross-tenant rows are never selected.
 */
export function workspacePullRequestTenantConditionSql(columns: {
  ownedByOrganizationId: SQLWrapper;
  ownedByUserId: SQLWrapper;
  organizationId: SQLWrapper;
  userId: SQLWrapper;
}): SQL {
  return sql`${columns.ownedByOrganizationId} IS NOT DISTINCT FROM ${columns.organizationId} AND ${columns.ownedByUserId} IS NOT DISTINCT FROM (CASE WHEN ${columns.organizationId} IS NULL THEN ${columns.userId} ELSE NULL END)`;
}
