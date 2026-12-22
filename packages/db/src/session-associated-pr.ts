import { and, desc, eq, isNotNull, isNull, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { QueryBuilder } from 'drizzle-orm/pg-core';
import { cli_sessions_v2, cloud_agent_worktrees, github_branch_pull_requests } from './schema';

/**
 * Strip the wide raw check and thread arrays from a PR observation JSONB value
 * once the writer has persisted the compact `summary`. Legacy rows without a
 * summary keep the full value so readers can still fall back to array parsing.
 */
export function compactPrObservationsSql(
  column: SQLWrapper = github_branch_pull_requests.pr_observations
): SQL {
  return sql`CASE WHEN ${column} ? 'summary' THEN ${column} - 'checks' - 'threads' ELSE ${column} END`;
}

/**
 * The PR cache row of a session's Cloud Agent workspace: a PR on the
 * repository and branch the workspace has checked out. Every chat in a
 * workspace shares one checkout, so this PR belongs to all of them without any
 * chat reporting it.
 *
 * Web reads mix tenants in one query, so the workspace match is a correlated
 * lookup of the session's live worktree. The Worker selects one tenant and
 * joins the live worktree once, so its lateral query compares the outer join
 * directly and keeps the tenant-scoped partial index usable.
 */
const workspacePrFromCorrelatedWorktree = sql<boolean>`(${github_branch_pull_requests.git_url}, ${github_branch_pull_requests.git_branch}) = (
  SELECT ${cloud_agent_worktrees.git_url}, ${cloud_agent_worktrees.git_branch}
  FROM ${cloud_agent_worktrees}
  WHERE ${cloud_agent_worktrees.worktree_id} = ${cli_sessions_v2.cloud_agent_worktree_id}
    AND ${cloud_agent_worktrees.deletion_started_at} IS NULL
)`;

const workspacePrFromJoinedWorktree = sql<boolean>`(${github_branch_pull_requests.git_url}, ${github_branch_pull_requests.git_branch}) = (
  ${cloud_agent_worktrees.git_url}, ${cloud_agent_worktrees.git_branch}
)`;

/**
 * The PR cache row of the session's own reported link, by PR identity. A
 * branch name outside a workspace is not identity, so this is keyed on
 * `(git_url, pr_number)` and requires a stored link GitHub verified.
 */
const sessionLinkPr = and(
  isNotNull(cli_sessions_v2.pr_url),
  isNotNull(cli_sessions_v2.pr_link_verified_at),
  eq(github_branch_pull_requests.git_url, cli_sessions_v2.git_url),
  eq(github_branch_pull_requests.pr_number, cli_sessions_v2.pr_number)
);

/**
 * The public PR cache columns folded into a session's `associatedPr` summary.
 * Refresh-only `git_url`, `git_branch` and `updated_at` stay separate below.
 */
const sessionAssociatedPrColumns = {
  pr_url: github_branch_pull_requests.pr_url,
  pr_number: github_branch_pull_requests.pr_number,
  pr_state: github_branch_pull_requests.pr_state,
  pr_title: github_branch_pull_requests.pr_title,
  pr_head_sha: github_branch_pull_requests.pr_head_sha,
  pr_observations: compactPrObservationsSql().as('pr_observations'),
  pr_last_synced_at: github_branch_pull_requests.pr_last_synced_at,
  pr_review_decision: github_branch_pull_requests.pr_review_decision,
  review_decision_pending: github_branch_pull_requests.review_decision_pending,
  pr_base_ref: github_branch_pull_requests.pr_base_ref,
  stack_number: github_branch_pull_requests.stack_number,
  stack_position: github_branch_pull_requests.stack_position,
  stack_size: github_branch_pull_requests.stack_size,
} as const;

export type SessionAssociatedPrQueryOptions =
  | { workspaceMatch: 'correlated'; tenant: 'mixed'; rawObservations?: boolean }
  | {
      workspaceMatch: 'joined';
      tenant: 'organization' | 'user';
      rawObservations?: boolean;
    };

function tenantOwnershipPredicate(tenant: 'mixed' | 'organization' | 'user') {
  if (tenant === 'organization') {
    return and(
      isNotNull(github_branch_pull_requests.owned_by_organization_id),
      eq(github_branch_pull_requests.owned_by_organization_id, cli_sessions_v2.organization_id)
    );
  }
  if (tenant === 'user') {
    return and(
      isNotNull(github_branch_pull_requests.owned_by_user_id),
      eq(github_branch_pull_requests.owned_by_user_id, cli_sessions_v2.kilo_user_id)
    );
  }
  return or(
    and(
      isNotNull(cli_sessions_v2.organization_id),
      eq(github_branch_pull_requests.owned_by_organization_id, cli_sessions_v2.organization_id)
    ),
    and(
      isNull(cli_sessions_v2.organization_id),
      eq(github_branch_pull_requests.owned_by_user_id, cli_sessions_v2.kilo_user_id)
    )
  );
}

/**
 * LEFT JOIN LATERAL subquery choosing the one PR cache row shown for a session
 * (join it with `sql\`true\``):
 *
 *   - the PR of the session's Cloud Agent workspace, or
 *   - the PR of the session's own verified link.
 *
 * An open or draft PR wins over a closed or merged one, then the workspace PR
 * wins over the session link, then the newest PR number. The row is always in
 * the session's tenant.
 */
export function createSessionAssociatedPr(options: SessionAssociatedPrQueryOptions) {
  const isWorkspacePr =
    options.workspaceMatch === 'joined'
      ? workspacePrFromJoinedWorktree
      : workspacePrFromCorrelatedWorktree;
  return new QueryBuilder()
    .select({
      ...sessionAssociatedPrColumns,
      ...(options.rawObservations
        ? { pr_observations: github_branch_pull_requests.pr_observations }
        : {}),
      updated_at: github_branch_pull_requests.updated_at,
      git_url: github_branch_pull_requests.git_url,
      git_branch: github_branch_pull_requests.git_branch,
      pr_from_workspace: sql<boolean>`coalesce(${isWorkspacePr}, false)`.as('pr_from_workspace'),
    })
    .from(github_branch_pull_requests)
    .where(
      and(
        isNotNull(github_branch_pull_requests.pr_number),
        tenantOwnershipPredicate(options.tenant),
        or(isWorkspacePr, sessionLinkPr)
      )
    )
    .orderBy(
      sql`${github_branch_pull_requests.pr_state} IN ('open', 'draft') DESC`,
      sql`"pr_from_workspace" DESC`,
      desc(github_branch_pull_requests.pr_number)
    )
    .limit(1)
    .as('session_pr');
}

/**
 * The mixed-tenant, correlated-workspace query used by web session list,
 * search, detail and workspace reads.
 */
export const sessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'correlated',
  tenant: 'mixed',
});

/**
 * Same correlated session PR lookup, but keeping the full raw observations
 * payload for incremental refresh merging.
 */
export const sessionAssociatedPrRefresh = createSessionAssociatedPr({
  workspaceMatch: 'correlated',
  tenant: 'mixed',
  rawObservations: true,
});

type SessionAssociatedPrAlias = ReturnType<typeof createSessionAssociatedPr>;

/** Outer select projection for the public PR summary columns. */
export function selectSessionAssociatedPrColumns(alias: SessionAssociatedPrAlias) {
  return {
    pr_url: alias.pr_url,
    pr_number: alias.pr_number,
    pr_state: alias.pr_state,
    pr_title: alias.pr_title,
    pr_head_sha: alias.pr_head_sha,
    pr_observations: alias.pr_observations,
    pr_last_synced_at: alias.pr_last_synced_at,
    pr_review_decision: alias.pr_review_decision,
    review_decision_pending: alias.review_decision_pending,
    pr_base_ref: alias.pr_base_ref,
    stack_number: alias.stack_number,
    stack_position: alias.stack_position,
    stack_size: alias.stack_size,
    pr_from_workspace: alias.pr_from_workspace,
  };
}

/** Outer select aliases for the refresh path's cache identity and throttle. */
export function selectSessionAssociatedPrRefreshColumns(alias: SessionAssociatedPrAlias) {
  return {
    cache_updated_at: alias.updated_at,
    cache_git_url: alias.git_url,
    cache_git_branch: alias.git_branch,
    pr_observations: alias.pr_observations,
  };
}
