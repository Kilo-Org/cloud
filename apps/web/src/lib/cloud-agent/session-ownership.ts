import type { db } from '@kilocode/web-shared/lib/drizzle';
import {
  queryAccessibleCloudAgentSession,
  queryRetiringHostedSession,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import { lookupHostedSessionSummary } from './session-sync-summaries';

/**
 * Database type for dependency injection in functions.
 * Allows passing either the primary db or a read replica.
 */
type DrizzleDb = typeof db;

/**
 * A rowless standalone hosted chat has no manifest and no retired row. Its ownership comes from
 * the user-scoped Session Sync summary, with the same tenant and retirement guards the Worker
 * applies. A failed read refuses access, so a Session Sync outage never widens access.
 */
async function summaryOwnsSession(
  fromDb: DrizzleDb,
  userId: string,
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<{ kiloSessionId: string } | null> {
  const read = await lookupHostedSessionSummary(
    { userId, organizationId },
    { cloudAgentSessionId }
  );
  if (!read.ok || read.value === null) return null;
  const summary = read.value;
  const tenantMatches =
    organizationId === null
      ? summary.tenant.type === 'user' && summary.tenant.id === userId
      : summary.tenant.type === 'organization' && summary.tenant.id === organizationId;
  if (summary.cloudAgentSessionId !== cloudAgentSessionId || !tenantMatches) return null;
  if (
    await queryRetiringHostedSession(fromDb, {
      kiloUserId: userId,
      kiloSessionId: summary.sessionID,
      organizationId,
    })
  ) {
    return null;
  }
  return { kiloSessionId: summary.sessionID };
}

/**
 * Verifies that a user owns a V2 session by cloud_agent_session_id.
 *
 * @returns The kiloSessionId if user owns the session, null otherwise
 */
export async function verifyUserOwnsSessionV2ByCloudAgentId(
  fromDb: DrizzleDb,
  userId: string,
  cloudAgentSessionId: string
): Promise<{ kiloSessionId: string } | null> {
  const session = await queryAccessibleCloudAgentSession(fromDb, {
    kiloUserId: userId,
    cloudAgentSessionId,
    expectedOrganizationId: null,
  });

  return session
    ? { kiloSessionId: session.kiloSessionId }
    : summaryOwnsSession(fromDb, userId, null, cloudAgentSessionId);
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
): Promise<{ kiloSessionId: string } | null> {
  const session = await queryAccessibleCloudAgentSession(fromDb, {
    kiloUserId: userId,
    cloudAgentSessionId,
    expectedOrganizationId: organizationId,
  });

  return session
    ? { kiloSessionId: session.kiloSessionId }
    : summaryOwnsSession(fromDb, userId, organizationId, cloudAgentSessionId);
}
