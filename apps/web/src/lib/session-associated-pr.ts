import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { createSessionAssociatedPr, sessionAssociatedPr } from '@kilocode/db';

/**
 * The associated-PR wire schema, parser and formatter live in the shared
 * client-safe contract. This web entrypoint re-exports them for existing web
 * callers and keeps the web-only workspace PR lookup.
 */
export {
  associatedPrBackwardCompatSchema,
  associatedPrSchema,
  formatAssociatedPr,
  isGitHubOwnerName,
  isGitHubRepositoryName,
  normalizeGitHubReviewDecision,
  normalizePullRequestState,
  normalizeReviewDecision,
  parseGitHubPrUrl,
  samePullRequest,
  type AssociatedPr,
  type AssociatedPrBackwardCompat,
  type AssociatedPrRow,
  type PullRequestState,
  type PullRequestSummaryState,
  type ReviewDecision,
  type SessionPrFields,
} from '@kilocode/app-shared/cloud-agent';
export { sessionAssociatedPr };

const liveWorktreeJoin = and(
  eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
  isNull(cloud_agent_worktrees.deletion_started_at)
);

const joinedUserSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'user',
});
const joinedOrganizationSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'organization',
});
const joinedMixedSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'mixed',
});

/**
 * The PR of a session's Cloud Agent workspace, when the PR `sessionAssociatedPr`
 * chooses for the session is the workspace's. Null otherwise.
 */
export async function readWorkspacePullRequest(session: {
  session_id: string;
  kilo_user_id: string;
  organization_id?: string | null;
}): Promise<{ prUrl: string; prNumber: number; gitUrl: string; gitBranch: string } | null> {
  const associatedPrQuery =
    session.organization_id === null
      ? joinedUserSessionAssociatedPr
      : typeof session.organization_id === 'string'
        ? joinedOrganizationSessionAssociatedPr
        : joinedMixedSessionAssociatedPr;
  const organizationCondition =
    session.organization_id === null
      ? isNull(cli_sessions_v2.organization_id)
      : typeof session.organization_id === 'string'
        ? eq(cli_sessions_v2.organization_id, session.organization_id)
        : undefined;
  const [row] = await db
    .select({
      pr_url: associatedPrQuery.pr_url,
      pr_number: associatedPrQuery.pr_number,
      git_url: associatedPrQuery.git_url,
      git_branch: associatedPrQuery.git_branch,
      pr_from_workspace: associatedPrQuery.pr_from_workspace,
    })
    .from(cli_sessions_v2)
    .leftJoin(cloud_agent_worktrees, liveWorktreeJoin)
    .leftJoinLateral(associatedPrQuery, sql`true`)
    .where(
      and(
        eq(cli_sessions_v2.session_id, session.session_id),
        eq(cli_sessions_v2.kilo_user_id, session.kilo_user_id),
        organizationCondition
      )
    )
    .limit(1);
  if (
    row?.pr_from_workspace !== true ||
    !row.pr_url ||
    !row.pr_number ||
    !row.git_url ||
    !row.git_branch
  ) {
    return null;
  }
  return {
    prUrl: row.pr_url,
    prNumber: row.pr_number,
    gitUrl: row.git_url,
    gitBranch: row.git_branch,
  };
}
