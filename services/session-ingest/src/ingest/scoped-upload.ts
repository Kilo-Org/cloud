import type { WorkerDb } from '@kilocode/db/client';
import { ORGANIZATION_PARENT_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import {
  activeMembershipAccountCondition,
  liveOrganizationCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipsTable,
} from '@kilocode/worker-utils/organization-membership';
import { sql, type SQL } from 'drizzle-orm';
import type { SessionDataItem } from '../types/session-sync';

type UploadAccess = {
  personalDiffEligible: boolean;
  organizationId: string | null;
};

type LockRow = {
  organizationId?: string | null;
  cloudAgentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  cloudAgentWorktreeId: string | null;
  authorized?: boolean;
};

type UploadLockDb = Pick<WorkerDb, 'execute'>;

/**
 * How a scoped upload lock holds `cli_sessions_v2`.
 *
 * `share` blocks any `UPDATE`/`DELETE` of the session row while it runs, yet lets concurrent
 * non-updating uploads and fences through: it is only for transactions that never update
 * `cli_sessions_v2`.
 *
 * `no key update` is required when the transaction updates `cli_sessions_v2`. It keeps
 * `kilocode_users` share-locked while taking `FOR NO KEY UPDATE` on the session row, which
 * avoids a `FOR SHARE` -> `FOR NO KEY UPDATE` lock-upgrade deadlock.
 */
export type UploadSessionLockMode = 'share' | 'no key update';

const PERSONAL_PREFIX = sql.raw(`
      SELECT
        "cli_sessions_v2"."cloud_agent_session_id" AS "cloudAgentSessionId",
        "cli_sessions_v2"."cloud_agent_session_scope_id" AS "cloudAgentSessionScopeId",
        "cli_sessions_v2"."cloud_agent_worktree_id" AS "cloudAgentWorktreeId"
      FROM "kilocode_users"
      INNER JOIN "cli_sessions_v2"
        ON "cli_sessions_v2"."kilo_user_id" = "kilocode_users"."id"
      WHERE ("kilocode_users"."id" = `);

const PERSONAL_LOCK_PRE = sql.raw(`
        and "cli_sessions_v2"."organization_id" is null)
      `);

const PERSONAL_LOCK_POST = sql.raw(`
    `);

function uploadLockClause(sessionLockMode: UploadSessionLockMode): SQL {
  return sessionLockMode === 'share'
    ? sql.raw('FOR SHARE OF "kilocode_users", "cli_sessions_v2"')
    : sql.raw('FOR SHARE OF "kilocode_users"\n      FOR NO KEY UPDATE OF "cli_sessions_v2"');
}

const ACCOUNT_AND_SESSION_PREFIX = sql.raw(`
    WITH account_and_session AS MATERIALIZED (
      SELECT
        "cli_sessions_v2"."organization_id" AS organization_id,
        "cli_sessions_v2"."cloud_agent_session_id" AS cloud_agent_session_id,
        "cli_sessions_v2"."cloud_agent_session_scope_id" AS cloud_agent_session_scope_id,
        "cli_sessions_v2"."cloud_agent_worktree_id" AS cloud_agent_worktree_id
      FROM "kilocode_users"
      INNER JOIN "cli_sessions_v2"
        ON "cli_sessions_v2"."kilo_user_id" = "kilocode_users"."id"
      WHERE ("kilocode_users"."id" = `);

const ACCOUNT_AND_SESSION_AFTER_USER = sql.raw(`
        and "kilocode_users"."blocked_at" is null
        and "kilocode_users"."blocked_reason" is null
        and "cli_sessions_v2"."kilo_user_id" = `);

const ACCOUNT_AND_SESSION_AFTER_SESSION_USER = sql.raw(`
        and "cli_sessions_v2"."session_id" = `);

const ACCOUNT_AND_SESSION_LOCK_PRE = sql.raw(`
      )
      `);

const ACCOUNT_AND_SESSION_LOCK_POST = sql.raw(`
    ),
    direct_access AS MATERIALIZED (
      SELECT 1 AS authorized
      FROM account_and_session AS a
      INNER JOIN "organizations"
        ON "organizations"."id" = a.organization_id
      INNER JOIN "organization_memberships"
        ON ("organization_memberships"."organization_id" = "organizations"."id"
          and "organization_memberships"."kilo_user_id" = `);

const DIRECT_ACCESS_MIDDLE = sql.raw(`
        )
      WHERE a.organization_id IS NOT NULL
        AND `);

const DIRECT_ACCESS_SUFFIX = sql.raw(`
      FOR SHARE OF "organization_memberships", "organizations"
      LIMIT 1
    ),
    inherited_access AS MATERIALIZED (
      SELECT 1 AS authorized
      FROM account_and_session AS a
      INNER JOIN "organizations"
        ON "organizations"."id" = a.organization_id
      INNER JOIN "organizations" AS parent_organizations
        ON `);

const INHERITED_ACCESS_PREFIX = sql.raw(`
      INNER JOIN "organization_memberships" AS parent_organization_memberships
        ON ("parent_organization_memberships"."organization_id" = "organizations"."parent_organization_id"
          and "parent_organization_memberships"."kilo_user_id" = `);

const INHERITED_ACCESS_BEFORE_ROLES = sql.raw(`
          and "parent_organization_memberships"."role" in `);

const INHERITED_ACCESS_WHERE = sql.raw(`
        )
      WHERE a.organization_id IS NOT NULL
        AND `);

const INHERITED_ACCESS_SUFFIX = sql.raw(`
      FOR SHARE OF "organizations", parent_organizations, parent_organization_memberships
      LIMIT 1
    )
    SELECT
      a.organization_id AS "organizationId",
      a.cloud_agent_session_id AS "cloudAgentSessionId",
      a.cloud_agent_session_scope_id AS "cloudAgentSessionScopeId",
      a.cloud_agent_worktree_id AS "cloudAgentWorktreeId",
      CASE
        WHEN a.organization_id IS NULL THEN true
        WHEN EXISTS (SELECT 1 FROM direct_access) THEN true
        ELSE EXISTS (SELECT 1 FROM inherited_access)
      END AS authorized
    FROM account_and_session AS a
  `);

const PARENT_ORGANIZATION_JOIN = parentOrganizationJoinCondition();
const LIVE_ORGANIZATION = liveOrganizationCondition(organizations);
const DIRECT_MEMBERSHIP_ACCOUNT = sql`
          and ${activeMembershipAccountCondition(organization_memberships)}`;
const PARENT_MEMBERSHIP_ACCOUNT = sql`
          and ${activeMembershipAccountCondition(parentOrganizationMembershipsTable)}`;

export function lockScopedUploadAccess(
  tx: UploadLockDb,
  kiloUserId: string,
  sessionId: string,
  organizationId: string | null,
  sessionLockMode: UploadSessionLockMode = 'no key update'
): Promise<UploadAccess | false> {
  return lockUploadAccess(tx, kiloUserId, sessionId, organizationId, sessionLockMode);
}

/** The same lock for an upload that names no organization: the session's own is checked. */
export function lockSessionUploadAccess(
  tx: UploadLockDb,
  kiloUserId: string,
  sessionId: string,
  sessionLockMode: UploadSessionLockMode = 'no key update'
): Promise<UploadAccess | false> {
  return lockUploadAccess(tx, kiloUserId, sessionId, undefined, sessionLockMode);
}

function sessionRow(organizationId: string | null, row: LockRow): UploadAccess {
  return {
    organizationId,
    personalDiffEligible:
      organizationId === null &&
      row.cloudAgentSessionId === null &&
      row.cloudAgentSessionScopeId === null &&
      row.cloudAgentWorktreeId === null,
  };
}

async function lockUploadAccess(
  tx: UploadLockDb,
  kiloUserId: string,
  sessionId: string,
  expectedOrganizationId: string | null | undefined,
  sessionLockMode: UploadSessionLockMode = 'no key update'
): Promise<UploadAccess | false> {
  const lockClause = uploadLockClause(sessionLockMode);
  if (expectedOrganizationId === null) {
    const result = await tx.execute(sql`
      ${PERSONAL_PREFIX}${kiloUserId}${ACCOUNT_AND_SESSION_AFTER_USER}${kiloUserId}${ACCOUNT_AND_SESSION_AFTER_SESSION_USER}${sessionId}${PERSONAL_LOCK_PRE}${lockClause}${PERSONAL_LOCK_POST}
    `);
    const row = result.rows[0] as LockRow | undefined;
    if (row === undefined) return false;
    return sessionRow(null, row);
  }

  const organizationFilter =
    expectedOrganizationId === undefined
      ? sql``
      : sql` and "cli_sessions_v2"."organization_id" = ${expectedOrganizationId}`;

  const result = await tx.execute(sql`
    ${ACCOUNT_AND_SESSION_PREFIX}${kiloUserId}${ACCOUNT_AND_SESSION_AFTER_USER}${kiloUserId}${ACCOUNT_AND_SESSION_AFTER_SESSION_USER}${sessionId}${organizationFilter}${ACCOUNT_AND_SESSION_LOCK_PRE}${lockClause}${ACCOUNT_AND_SESSION_LOCK_POST}${kiloUserId}${DIRECT_MEMBERSHIP_ACCOUNT}${DIRECT_ACCESS_MIDDLE}${LIVE_ORGANIZATION}${DIRECT_ACCESS_SUFFIX}${PARENT_ORGANIZATION_JOIN}${INHERITED_ACCESS_PREFIX}${kiloUserId}${PARENT_MEMBERSHIP_ACCOUNT}${INHERITED_ACCESS_BEFORE_ROLES}${ORGANIZATION_PARENT_ACCESS_ROLES}${INHERITED_ACCESS_WHERE}${LIVE_ORGANIZATION}${INHERITED_ACCESS_SUFFIX}
  `);
  const row = result.rows[0] as LockRow | undefined;
  if (row === undefined) return false;
  const organizationId =
    expectedOrganizationId === undefined ? (row.organizationId ?? null) : expectedOrganizationId;
  if (organizationId === null) return sessionRow(null, row);
  if (row.authorized !== true) return false;
  return sessionRow(organizationId, row);
}

export function stripScopedUploadMutations(item: SessionDataItem): void {
  if (item.type === 'kilo_meta') delete item.data.orgId;
  else if (item.type === 'session') delete item.data.parentID;
  else if (item.type === 'session_diff') delete item.orgId;
}
