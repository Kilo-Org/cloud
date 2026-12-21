import { and, eq, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { sessionAssociatedPr } from '@kilocode/db';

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

/**
 * The PR of a session's Cloud Agent workspace, when the PR `sessionAssociatedPr`
 * chooses for the session is the workspace's. Null otherwise.
 */
export async function readWorkspacePullRequest(session: {
  session_id: string;
  kilo_user_id: string;
}): Promise<{ prUrl: string; prNumber: number; gitUrl: string; gitBranch: string } | null> {
  const [row] = await db
    .select({
      pr_url: sessionAssociatedPr.pr_url,
      pr_number: sessionAssociatedPr.pr_number,
      git_url: sessionAssociatedPr.git_url,
      git_branch: sessionAssociatedPr.git_branch,
      pr_from_workspace: sessionAssociatedPr.pr_from_workspace,
    })
    .from(cli_sessions_v2)
    .leftJoinLateral(sessionAssociatedPr, sql`true`)
    .where(
      and(
        eq(cli_sessions_v2.session_id, session.session_id),
        eq(cli_sessions_v2.kilo_user_id, session.kilo_user_id)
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
