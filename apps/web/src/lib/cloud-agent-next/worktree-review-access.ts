import 'server-only';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
import { and, eq, isNull } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import {
  legacyWorkspaceFallbackAllowedSql,
  readWorktreeSessionManifest,
} from '@/lib/cloud-agent/worktree-session-manifest';

/**
 * Proves that a destination chat is a member of the expected workspace before a review action
 * targets it. The workspace manifest is the membership authority; a workspace without a registry
 * row (created before the registry existed) keeps the legacy session-row proof.
 */
export async function assertSessionWorktree(
  fromDb: typeof db,
  input: { kiloSessionId: string; cloudAgentSessionId: string; expectedWorktreeId: string }
): Promise<void> {
  const [worktree] = await fromDb
    .select({ sessionManifest: cloud_agent_worktrees.session_manifest })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, input.expectedWorktreeId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        activeOrganizationAccessSql(
          cloud_agent_worktrees.organization_id,
          cloud_agent_worktrees.kilo_user_id
        )
      )
    )
    .limit(1);

  const manifest =
    worktree === undefined ? [] : readWorktreeSessionManifest(worktree.sessionManifest);
  if (
    manifest.some(
      entry =>
        entry.sessionId === input.kiloSessionId &&
        entry.cloudAgentSessionId === input.cloudAgentSessionId
    )
  ) {
    return;
  }
  // A non-empty manifest is the complete membership authority; only an unbackfilled workspace
  // reaches the legacy session-row proof below.
  if (manifest.length === 0) {
    const [session] = await fromDb
      .select({ sessionId: cli_sessions_v2.session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, input.kiloSessionId),
          eq(cli_sessions_v2.cloud_agent_session_id, input.cloudAgentSessionId),
          eq(cli_sessions_v2.cloud_agent_worktree_id, input.expectedWorktreeId),
          legacyWorkspaceFallbackAllowedSql()
        )
      )
      .limit(1);
    if (session) return;
  }

  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'The destination chat is no longer in this worktree',
  });
}
