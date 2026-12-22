import type { WorkerDb } from '@kilocode/db/client';
import { ORGANIZATION_PARENT_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { organizations } from '@kilocode/db/schema';
import {
  liveOrganizationCondition,
  parentOrganizationJoinCondition,
} from '@kilocode/worker-utils/organization-membership';
import { sql } from 'drizzle-orm';
import type { SessionDataItem } from '../types/session-sync';

type UploadAccess = {
  personalDiffEligible: boolean;
  revision: string | null;
  organizationId: string | null;
};

type LockRow = {
  revision: string | null;
  organizationId?: string | null;
  cloudAgentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  cloudAgentWorktreeId: string | null;
  authorized?: boolean;
};

type UploadLockDb = Pick<WorkerDb, 'execute'>;

const PERSONAL_PREFIX = sql.raw(`
      SELECT
        "cli_sessions_v2"."ingest_scope_revision" AS revision,
        "cli_sessions_v2"."cloud_agent_session_id" AS "cloudAgentSessionId",
        "cli_sessions_v2"."cloud_agent_session_scope_id" AS "cloudAgentSessionScopeId",
        "cli_sessions_v2"."cloud_agent_worktree_id" AS "cloudAgentWorktreeId"
      FROM "kilocode_users"
      INNER JOIN "cli_sessions_v2"
        ON "cli_sessions_v2"."kilo_user_id" = "kilocode_users"."id"
      WHERE ("kilocode_users"."id" = `);

const PERSONAL_SUFFIX = sql.raw(`
        and "cli_sessions_v2"."organization_id" is null)
      FOR SHARE OF "kilocode_users"
      FOR NO KEY UPDATE OF "cli_sessions_v2"
    `);

const ACCOUNT_AND_SESSION_PREFIX = sql.raw(`
    WITH account_and_session AS MATERIALIZED (
      SELECT
        "cli_sessions_v2"."ingest_scope_revision" AS revision,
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

const ACCOUNT_AND_SESSION_SUFFIX = sql.raw(`
      )
      FOR SHARE OF "kilocode_users"
      FOR NO KEY UPDATE OF "cli_sessions_v2"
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
          and NOT EXISTS (
            SELECT 1
            FROM "organization_service_accounts" AS "membership_service_account"
            WHERE "membership_service_account"."kilo_user_id" = "organization_memberships"."kilo_user_id"
              AND (
                "membership_service_account"."status" <> 'active'
                OR "membership_service_account"."deleted_at" IS NOT NULL
              )
          )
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
          and NOT EXISTS (
            SELECT 1
            FROM "organization_service_accounts" AS "membership_service_account"
            WHERE "membership_service_account"."kilo_user_id" = "parent_organization_memberships"."kilo_user_id"
              AND (
                "membership_service_account"."status" <> 'active'
                OR "membership_service_account"."deleted_at" IS NOT NULL
              )
          )
        )
      WHERE a.organization_id IS NOT NULL
        AND `);

const INHERITED_ACCESS_SUFFIX = sql.raw(`
      FOR SHARE OF "organizations", parent_organizations, parent_organization_memberships
      LIMIT 1
    )
    SELECT
      a.revision,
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

export function lockScopedUploadAccess(
  tx: UploadLockDb,
  kiloUserId: string,
  sessionId: string,
  organizationId: string | null
): Promise<UploadAccess | false> {
  return lockUploadAccess(tx, kiloUserId, sessionId, organizationId);
}

/** The same lock for an upload that names no organization: the session's own is checked. */
export function lockSessionUploadAccess(
  tx: UploadLockDb,
  kiloUserId: string,
  sessionId: string
): Promise<UploadAccess | false> {
  return lockUploadAccess(tx, kiloUserId, sessionId, undefined);
}

function sessionRow(organizationId: string | null, row: LockRow): UploadAccess {
  return {
    organizationId,
    revision: row.revision,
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
  expectedOrganizationId: string | null | undefined
): Promise<UploadAccess | false> {
  if (expectedOrganizationId === null) {
    const result = await tx.execute(sql`
      ${PERSONAL_PREFIX}${kiloUserId}${ACCOUNT_AND_SESSION_AFTER_USER}${kiloUserId}${ACCOUNT_AND_SESSION_AFTER_SESSION_USER}${sessionId}${PERSONAL_SUFFIX}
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
    ${ACCOUNT_AND_SESSION_PREFIX}${kiloUserId}${ACCOUNT_AND_SESSION_AFTER_USER}${kiloUserId}${ACCOUNT_AND_SESSION_AFTER_SESSION_USER}${sessionId}${organizationFilter}${ACCOUNT_AND_SESSION_SUFFIX}${kiloUserId}${DIRECT_ACCESS_MIDDLE}${LIVE_ORGANIZATION}${DIRECT_ACCESS_SUFFIX}${PARENT_ORGANIZATION_JOIN}${INHERITED_ACCESS_PREFIX}${kiloUserId}${INHERITED_ACCESS_BEFORE_ROLES}${ORGANIZATION_PARENT_ACCESS_ROLES}${INHERITED_ACCESS_WHERE}${LIVE_ORGANIZATION}${INHERITED_ACCESS_SUFFIX}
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
