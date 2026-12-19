import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import {
  inheritedParentMembershipJoinCondition,
  liveOrganizationCondition,
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
} from '@kilocode/worker-utils/organization-membership';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { SessionDataItem } from '../types/session-sync';

type UploadAccess = {
  personalDiffEligible: boolean;
  revision: string | null;
  organizationId: string | null;
};

const unblockedAccountCondition = and(
  isNull(kilocode_users.blocked_at),
  isNull(kilocode_users.blocked_reason)
);

const liveDirectMembershipJoinCondition = and(
  eq(organizations.id, organization_memberships.organization_id),
  liveOrganizationCondition(organizations)
);

const liveTargetOrganizationCondition = liveOrganizationCondition(organizations);
const liveParentOrganizationJoinCondition = parentOrganizationJoinCondition();

type LockUploadAccessRow = {
  revision: string | null;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
  cloud_agent_session_scope_id: string | null;
  cloud_agent_worktree_id: string | null;
  direct_member: boolean;
  inherited_member: boolean;
};

export function lockScopedUploadAccess(
  tx: Pick<WorkerDb, 'execute'>,
  kiloUserId: string,
  sessionId: string,
  organizationId: string | null
): Promise<UploadAccess | false> {
  return lockUploadAccess(tx, kiloUserId, sessionId, organizationId);
}

/** The same lock for an upload that names no organization: the session's own is checked. */
export function lockSessionUploadAccess(
  tx: Pick<WorkerDb, 'execute'>,
  kiloUserId: string,
  sessionId: string
): Promise<UploadAccess | false> {
  return lockUploadAccess(tx, kiloUserId, sessionId, undefined);
}

async function lockUploadAccess(
  tx: Pick<WorkerDb, 'execute'>,
  kiloUserId: string,
  sessionId: string,
  expectedOrganizationId: string | null | undefined
): Promise<UploadAccess | false> {
  const organizationFilter =
    expectedOrganizationId === undefined
      ? sql``
      : expectedOrganizationId === null
        ? sql`AND s.organization_id IS NULL`
        : sql`AND s.organization_id = ${expectedOrganizationId}`;

  const result = await tx.execute<LockUploadAccessRow>(sql`
    WITH account AS MATERIALIZED (
      SELECT id
      FROM ${kilocode_users}
      WHERE id = ${kiloUserId}
        AND ${unblockedAccountCondition}
      FOR SHARE
    ),
    session AS MATERIALIZED (
      SELECT
        s.ingest_scope_revision AS revision,
        s.organization_id,
        s.cloud_agent_session_id,
        s.cloud_agent_session_scope_id,
        s.cloud_agent_worktree_id
      FROM ${cli_sessions_v2} AS s
      INNER JOIN account ON true
      WHERE s.kilo_user_id = ${kiloUserId}
        AND s.session_id = ${sessionId}
        ${organizationFilter}
      FOR NO KEY UPDATE OF s
    )
    SELECT
      session.revision,
      session.organization_id,
      session.cloud_agent_session_id,
      session.cloud_agent_session_scope_id,
      session.cloud_agent_worktree_id,
      direct.id IS NOT NULL AS direct_member,
      inherited.id IS NOT NULL AS inherited_member
    FROM session
    LEFT JOIN LATERAL (
      SELECT ${organization_memberships.id} AS id
      FROM ${organization_memberships}
      INNER JOIN ${organizations}
        ON ${liveDirectMembershipJoinCondition}
      WHERE session.organization_id IS NOT NULL
        AND ${organization_memberships.organization_id} = session.organization_id
        AND ${organization_memberships.kilo_user_id} = ${kiloUserId}
      LIMIT 1
      FOR SHARE
    ) AS direct ON true
    LEFT JOIN LATERAL (
      SELECT ${parentOrganizationMembershipsTable.id} AS id
      FROM ${organizations}
      INNER JOIN ${organizations} AS ${parentOrganizationsTable}
        ON ${liveParentOrganizationJoinCondition}
      INNER JOIN ${organization_memberships} AS ${parentOrganizationMembershipsTable}
        ON ${inheritedParentMembershipJoinCondition(
          parentOrganizationMembershipsTable,
          organizations,
          kiloUserId
        )}
      WHERE session.organization_id IS NOT NULL
        AND direct.id IS NULL
        AND ${organizations.id} = session.organization_id
        AND ${liveTargetOrganizationCondition}
      LIMIT 1
      FOR SHARE
    ) AS inherited ON true
  `);

  const row = result.rows[0];
  if (!row) return false;
  if (row.organization_id === null) {
    return {
      organizationId: null,
      revision: row.revision,
      personalDiffEligible:
        row.cloud_agent_session_id === null &&
        row.cloud_agent_session_scope_id === null &&
        row.cloud_agent_worktree_id === null,
    };
  }
  if (!row.direct_member && !row.inherited_member) return false;
  return {
    organizationId: row.organization_id,
    personalDiffEligible: false,
    revision: row.revision,
  };
}

export function stripScopedUploadMutations(item: SessionDataItem): void {
  if (item.type === 'kilo_meta') delete item.data.orgId;
  else if (item.type === 'session') delete item.data.parentID;
  else if (item.type === 'session_diff') delete item.orgId;
}
