import type { db } from '@kilocode/web-shared/lib/drizzle';
import { queryAccessibleCloudAgentSessionWithWorktree } from '@kilocode/worker-utils/cloud-agent-session-access';

/**
 * Database type for dependency injection in functions.
 * Allows passing either the primary db or a read replica.
 */
type DrizzleDb = typeof db;

/**
 * Verifies that a user owns a V2 session by cloud_agent_session_id.
 *
 * @returns The kiloSessionId if user owns the session, null otherwise
 */
export async function verifyUserOwnsSessionV2ByCloudAgentId(
  fromDb: DrizzleDb,
  userId: string,
  cloudAgentSessionId: string
): Promise<{ kiloSessionId: string; worktreeId?: string } | null> {
  const session = await queryAccessibleCloudAgentSessionWithWorktree(fromDb, {
    kiloUserId: userId,
    cloudAgentSessionId,
    expectedOrganizationId: null,
  });

  return session
    ? {
        kiloSessionId: session.kiloSessionId,
        ...(session.worktreeId === null ? {} : { worktreeId: session.worktreeId }),
      }
    : null;
}

/**
 * Verifies that a user can reach a V2 organization session by
 * cloud_agent_session_id.
 *
 * The caller must own the session row, and the row must belong to
 * `organizationId`. That organization must be live (not soft-deleted), and the
 * caller must hold a direct membership in it or a permitted
 * parent-organization role (`ORGANIZATION_PARENT_ACCESS_ROLES`) in a live
 * parent organization.
 *
 * @returns The kiloSessionId if the user can access the organization session, null otherwise
 */
export async function verifyOrgOwnsSessionV2ByCloudAgentId(
  fromDb: DrizzleDb,
  organizationId: string,
  userId: string,
  cloudAgentSessionId: string
): Promise<{ kiloSessionId: string; worktreeId?: string } | null> {
  const session = await queryAccessibleCloudAgentSessionWithWorktree(fromDb, {
    kiloUserId: userId,
    cloudAgentSessionId,
    expectedOrganizationId: organizationId,
  });

  return session
    ? {
        kiloSessionId: session.kiloSessionId,
        ...(session.worktreeId === null ? {} : { worktreeId: session.worktreeId }),
      }
    : null;
}
