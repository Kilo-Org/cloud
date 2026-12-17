import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, kilocode_users, organizations } from '@kilocode/db/schema';
import {
  inheritedParentMembershipJoinCondition,
  organizationAccessQuery,
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
  liveOrganizationCondition,
} from '@kilocode/worker-utils/organization-membership';
import { and, eq, isNull } from 'drizzle-orm';
import type { SessionDataItem } from '../types/session-sync';

type UploadAccess = {
  personalDiffEligible: boolean;
  revision: string | null;
  organizationId: string | null;
};

export function lockScopedUploadAccess(
  tx: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  sessionId: string,
  organizationId: string | null
): Promise<UploadAccess | false> {
  return lockUploadAccess(tx, kiloUserId, sessionId, organizationId);
}

/** The same lock for an upload that names no organization: the session's own is checked. */
export function lockSessionUploadAccess(
  tx: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  sessionId: string
): Promise<UploadAccess | false> {
  return lockUploadAccess(tx, kiloUserId, sessionId, undefined);
}

async function lockUploadAccess(
  tx: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  sessionId: string,
  expectedOrganizationId: string | null | undefined
): Promise<UploadAccess | false> {
  const [account] = await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(
      and(
        eq(kilocode_users.id, kiloUserId),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    )
    .for('share');
  if (!account) return false;

  const [session] = await tx
    .select({
      revision: cli_sessions_v2.ingest_scope_revision,
      organizationId: cli_sessions_v2.organization_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
      cloudAgentWorktreeId: cli_sessions_v2.cloud_agent_worktree_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, kiloUserId),
        eq(cli_sessions_v2.session_id, sessionId),
        expectedOrganizationId === undefined
          ? undefined
          : expectedOrganizationId === null
            ? isNull(cli_sessions_v2.organization_id)
            : eq(cli_sessions_v2.organization_id, expectedOrganizationId)
      )
    )
    .for('no key update');
  if (!session) return false;
  const organizationId =
    expectedOrganizationId === undefined ? session.organizationId : expectedOrganizationId;
  if (organizationId === null) {
    return {
      organizationId,
      revision: session.revision,
      personalDiffEligible:
        session.cloudAgentSessionId === null &&
        session.cloudAgentSessionScopeId === null &&
        session.cloudAgentWorktreeId === null,
    };
  }

  const [direct] = await organizationAccessQuery(tx, { kiloUserId, organizationId }).for('share');
  if (direct) return { organizationId, personalDiffEligible: false, revision: session.revision };

  const [inherited] = await tx
    .select({ id: parentOrganizationMembershipsTable.id })
    .from(organizations)
    .innerJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .innerJoin(
      parentOrganizationMembershipsTable,
      inheritedParentMembershipJoinCondition(
        parentOrganizationMembershipsTable,
        organizations,
        kiloUserId
      )
    )
    .where(and(eq(organizations.id, organizationId), liveOrganizationCondition(organizations)))
    .for('share');
  return inherited === undefined
    ? false
    : { organizationId, personalDiffEligible: false, revision: session.revision };
}

export function stripScopedUploadMutations(item: SessionDataItem): void {
  if (item.type === 'kilo_meta') delete item.data.orgId;
  else if (item.type === 'session') delete item.data.parentID;
  else if (item.type === 'session_diff') delete item.orgId;
}
