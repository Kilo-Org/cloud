import { and, eq, isNull, or, sql } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import { cloud_agent_worktrees } from '@kilocode/db/schema';

export type WorkspaceActivityTarget = {
  worktreeId: string;
  organizationId: string | null;
};

export async function persistWorkspaceActivityForWorktree(
  db: Pick<WorkerDb, 'update'>,
  kiloUserId: string,
  target: WorkspaceActivityTarget,
  activity: string
): Promise<void> {
  await db
    .update(cloud_agent_worktrees)
    .set({ last_activity_at: activity })
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, target.worktreeId),
        eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
        target.organizationId === null
          ? isNull(cloud_agent_worktrees.organization_id)
          : eq(cloud_agent_worktrees.organization_id, target.organizationId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        or(
          isNull(cloud_agent_worktrees.last_activity_at),
          sql`${cloud_agent_worktrees.last_activity_at} < ${activity}::timestamptz`
        )
      )
    );
}
