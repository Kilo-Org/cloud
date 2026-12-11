import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
import { and, eq, isNotNull, isNull, type SQL } from 'drizzle-orm';
import { readWorktreeSessionManifest } from '@/lib/cloud-agent/worktree-session-manifest';

/**
 * Whether a caller may reach the preview of a workspace. The workspace row owns that answer: it
 * names the owner and tenant, and its `session_manifest` proves the workspace still has a chat.
 *
 * A workspace created before the registry rows existed has no row here; for those, and only those,
 * a root chat row in the same workspace still proves the same thing.
 */
async function verifyWorktreeAccess(
  fromDb: typeof db,
  worktreeId: string,
  userId: string,
  organizationId: string | null
): Promise<boolean> {
  const [worktree] = await fromDb
    .select({
      sessionManifest: cloud_agent_worktrees.session_manifest,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, worktreeId),
        eq(cloud_agent_worktrees.kilo_user_id, userId),
        organizationId === null
          ? isNull(cloud_agent_worktrees.organization_id)
          : and(
              eq(cloud_agent_worktrees.organization_id, organizationId),
              activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, userId) as SQL
            )
      )
    )
    .limit(1);
  if (worktree !== undefined) {
    // A workspace being deleted is never reachable, even while its retired rows still exist: the
    // fallback below is for a workspace with no registry row, not for one the registry denies.
    if (worktree.deletionStartedAt !== null || worktree.deletionCompletedAt !== null) return false;
    if (readWorktreeSessionManifest(worktree.sessionManifest).length > 0) return true;
  }

  // No workspace row, or a manifest the backfill has not reached: a root chat row in the same
  // workspace still proves the caller owns a chat there.
  const [root] = await fromDb
    .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.cloud_agent_worktree_id, worktreeId),
        eq(cli_sessions_v2.kilo_user_id, userId),
        organizationId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, organizationId),
        isNull(cli_sessions_v2.parent_session_id),
        isNotNull(cli_sessions_v2.cloud_agent_session_id)
      )
    )
    .limit(1);
  return root !== undefined;
}

export function verifyUserOwnsPreviewWorktree(
  fromDb: typeof db,
  userId: string,
  worktreeId: string
): Promise<boolean> {
  return verifyWorktreeAccess(fromDb, worktreeId, userId, null);
}

export function verifyOrgOwnsPreviewWorktree(
  fromDb: typeof db,
  organizationId: string,
  userId: string,
  worktreeId: string
): Promise<boolean> {
  return verifyWorktreeAccess(fromDb, worktreeId, userId, organizationId);
}
