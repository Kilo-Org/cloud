import {
  ORGANIZATION_PARENT_ACCESS_ROLES,
  ORGANIZATION_ROLE_PRIORITY,
  ORGANIZATION_SESSION_ACCESS_ROLES,
} from '@kilocode/app-shared/organizations';
import type { WorkerDb } from '@kilocode/db/client';
import {
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/db/schema-types';
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';

export { ORGANIZATION_SESSION_ACCESS_ROLES };

type OrganizationMembershipDb = Pick<WorkerDb, 'select'>;

type OrganizationIdColumn = AnyPgColumn;

/** Parent-organization alias for the inherited-access joins. */
export const parentOrganizationsTable = alias(organizations, 'parent_organizations');
/** Parent-membership alias for the inherited-access joins. */
export const parentOrganizationMembershipsTable = alias(
  organization_memberships,
  'parent_organization_memberships'
);

/**
 * Aliases for the standalone `EXISTS` form of the access rules below. Both
 * forms build their conditions from the same expressions and the same
 * `@kilocode/db/schema` tables, so the policy has one definition.
 */
const activeMemberMembership = alias(organization_memberships, 'active_member_membership');
const activeMemberOrganization = alias(organizations, 'active_member_organization');
const activeTargetOrganization = alias(organizations, 'active_target_organization');
const activeParentOrganization = alias(organizations, 'active_parent_organization');
const activeParentMembership = alias(organization_memberships, 'active_parent_membership');

export type OrganizationColumns = {
  id: AnyPgColumn;
  parent_organization_id: AnyPgColumn;
  deleted_at: AnyPgColumn;
};

export type OrganizationMembershipColumns = {
  organization_id: AnyPgColumn;
  kilo_user_id: AnyPgColumn;
  role: AnyPgColumn;
};

/** The organization is live: an "active" decision ignores soft-deleted rows. */
export function liveOrganizationCondition(organization: OrganizationColumns): SQL {
  return isNull(organization.deleted_at);
}

/**
 * Conditions that keep organization service accounts out of membership decisions unless their
 * `organization_service_accounts` row is active, live, and scoped to the same organization.
 * `bot-sa-*` identities without such a row fail closed. The correlated lookups use the unique
 * `kilo_user_id` index and add no bind parameters.
 */
export function activeServiceAccountMembershipCondition(
  membership: Pick<OrganizationMembershipColumns, 'kilo_user_id' | 'organization_id'>
): SQL {
  return sql`(
    NOT EXISTS (
      SELECT 1
      FROM ${organization_service_accounts} AS sa_guard
      WHERE sa_guard.kilo_user_id = ${membership.kilo_user_id}
        AND (
          sa_guard.organization_id <> ${membership.organization_id}
          OR sa_guard.status <> 'active'
          OR sa_guard.deleted_at IS NOT NULL
        )
    )
    AND (
      ${membership.kilo_user_id} NOT LIKE 'bot-sa-%'
      OR EXISTS (
        SELECT 1
        FROM ${organization_service_accounts} AS sa_guard_active
        WHERE sa_guard_active.kilo_user_id = ${membership.kilo_user_id}
          AND sa_guard_active.organization_id = ${membership.organization_id}
          AND sa_guard_active.status = 'active'
          AND sa_guard_active.deleted_at IS NULL
      )
    )
  )`;
}

/** The caller holds a membership row in the organization. */
function membershipCondition(
  membership: OrganizationMembershipColumns,
  organizationIdColumn: string | AnyPgColumn,
  kiloUserId: string | AnyPgColumn
): SQL {
  return (
    and(
      eq(membership.organization_id, organizationIdColumn),
      eq(membership.kilo_user_id, kiloUserId),
      activeServiceAccountMembershipCondition(membership)
    ) ?? sql`false`
  );
}

/**
 * Condition that the caller holds a permitted role in the target
 * organization's parent organization. It matches only
 * `ORGANIZATION_PARENT_ACCESS_ROLES`, so a plain `member` of the parent inherits
 * nothing.
 *
 * This is the one definition of inherited organization access. Callers join
 * their own membership table and their own target organization, so the
 * condition works for the aliased joins here and for a caller's unaliased
 * tables. Add {@link parentOrganizationJoinCondition} so a soft-deleted parent
 * never matches.
 */
export function inheritedParentMembershipJoinCondition(
  membership: OrganizationMembershipColumns,
  targetOrganization: OrganizationColumns,
  kiloUserId: string | AnyPgColumn
): SQL {
  return (
    and(
      eq(membership.organization_id, targetOrganization.parent_organization_id),
      eq(membership.kilo_user_id, kiloUserId),
      inArray(membership.role, ORGANIZATION_PARENT_ACCESS_ROLES),
      activeServiceAccountMembershipCondition(membership)
    ) ?? sql`false`
  );
}

/**
 * Join condition for the caller's membership in the row's organization.
 * Pair it with {@link activeOrganizationJoinCondition} so a soft-deleted
 * organization cannot satisfy the membership join. Both parameters admit a
 * column, so the names state which role each one plays.
 */
export function organizationMembershipJoinCondition(params: {
  kiloUserId: string | AnyPgColumn;
  organizationIdColumn: OrganizationIdColumn;
}): SQL {
  return membershipCondition(
    organization_memberships,
    params.organizationIdColumn,
    params.kiloUserId
  );
}

/**
 * Join condition for the row's live organization. The `deleted_at IS NULL`
 * check is what makes an "active" membership decision deny a soft-deleted
 * target organization.
 */
export function activeOrganizationJoinCondition(organizationIdColumn: OrganizationIdColumn): SQL {
  return (
    and(eq(organizations.id, organizationIdColumn), liveOrganizationCondition(organizations)) ??
    sql`false`
  );
}

/**
 * Equality filters for the caller's own membership in a given organization,
 * for a `.where()` clause rather than a join. {@link organizationMembershipJoinCondition}
 * builds the same predicate against a column; both delegate to one definition.
 * The arguments are named because both are strings: a swapped call would still
 * compile.
 */
export function directOrganizationMembershipCondition(params: {
  organizationId: string;
  kiloUserId: string;
}): SQL {
  return membershipCondition(organization_memberships, params.organizationId, params.kiloUserId);
}

/**
 * Join condition for the parent organization of the row's organization.
 * Add it after {@link activeOrganizationJoinCondition}; a soft-deleted parent
 * never satisfies the join.
 */
export function parentOrganizationJoinCondition(): SQL {
  return (
    and(
      eq(parentOrganizationsTable.id, organizations.parent_organization_id),
      liveOrganizationCondition(parentOrganizationsTable)
    ) ?? sql`false`
  );
}

/**
 * Join condition for the caller's parent-organization membership. Add it after
 * {@link parentOrganizationJoinCondition}; only the roles allowed to inherit
 * child-organization access match, and only while the parent join found the
 * live parent row.
 */
export function parentOrganizationMembershipJoinCondition(kiloUserId: string | AnyPgColumn): SQL {
  return (
    and(
      inheritedParentMembershipJoinCondition(
        parentOrganizationMembershipsTable,
        organizations,
        kiloUserId
      ),
      isNotNull(parentOrganizationsTable.id)
    ) ?? sql`false`
  );
}

/**
 * True for personal rows or org rows whose organization membership joined
 * through the conditions above. Callers must add both left joins.
 */
export function personalOrActiveOrganizationCondition(
  organizationIdColumn: OrganizationIdColumn
): SQL {
  return (
    or(
      isNull(organizationIdColumn),
      and(
        isNotNull(organization_memberships.id),
        isNotNull(organizations.id),
        liveOrganizationCondition(organizations)
      )
    ) ?? sql`false`
  );
}

/**
 * True for personal rows, direct active memberships, or access inherited from
 * a live parent organization through a permitted parent role. Callers must add
 * the direct membership and live-organization joins plus the parent
 * organization and parent membership joins.
 */
export function personalOrInheritedOrganizationCondition(
  organizationIdColumn: OrganizationIdColumn
): SQL {
  return (
    or(
      personalOrActiveOrganizationCondition(organizationIdColumn),
      and(
        isNotNull(organizations.id),
        isNotNull(parentOrganizationsTable.id),
        liveOrganizationCondition(parentOrganizationsTable),
        isNotNull(parentOrganizationMembershipsTable.id)
      )
    ) ?? sql`false`
  );
}

/**
 * SQL predicate that keeps personal rows and organization rows the user may
 * still read: a direct membership in a live organization, or a parent
 * organization membership whose target organization is live. A soft-deleted
 * target organization never matches.
 */
export function activeOrganizationAccessSql(
  organizationIdColumn: AnyPgColumn,
  kiloUserId: string | AnyPgColumn
): SQL<boolean> {
  return sql<boolean>`(
    ${organizationIdColumn} IS NULL
    OR EXISTS (
      SELECT 1
      FROM ${organization_memberships} AS ${activeMemberMembership}
      INNER JOIN ${organizations} AS ${activeMemberOrganization}
        ON ${and(
          eq(activeMemberOrganization.id, activeMemberMembership.organization_id),
          liveOrganizationCondition(activeMemberOrganization)
        )}
      WHERE ${membershipCondition(activeMemberMembership, organizationIdColumn, kiloUserId)}
    )
    OR EXISTS (
      SELECT 1
      FROM ${organizations} AS ${activeTargetOrganization}
      INNER JOIN ${organizations} AS ${activeParentOrganization}
        ON ${and(
          eq(activeParentOrganization.id, activeTargetOrganization.parent_organization_id),
          liveOrganizationCondition(activeParentOrganization)
        )}
      INNER JOIN ${organization_memberships} AS ${activeParentMembership}
        ON ${inheritedParentMembershipJoinCondition(
          activeParentMembership,
          activeTargetOrganization,
          kiloUserId
        )}
      WHERE ${and(
        eq(activeTargetOrganization.id, organizationIdColumn),
        liveOrganizationCondition(activeTargetOrganization)
      )}
    )
  )`;
}

/** The {@link hasOrganizationAccess} lookup, unexecuted, for use inside `EXISTS`. */
export function organizationAccessQuery(
  db: OrganizationMembershipDb,
  params: { kiloUserId: string; organizationId: string }
) {
  return db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_memberships.organization_id)
    )
    .where(
      directOrganizationMembershipCondition({
        organizationId: params.organizationId,
        kiloUserId: params.kiloUserId,
      })
    )
    .limit(1);
}

/**
 * True when the user has a direct membership row for the organization and the
 * organization is not soft-deleted. Mirrors worker session-access predicates in
 * `cloud-agent-session-access.ts` as a standalone query (no session join).
 *
 * Deliberately excluded:
 * - Parent-organization inherited roles — honoured by the session read helpers
 *   (`cloud-agent-session-access.ts`) and the web tRPC path, restricted to
 *   owner/admin/billing_manager. This standalone membership check is used by
 *   ingest and notification paths that authorize the session owner's own
 *   membership, not inherited child access.
 * - `kilocode_users.is_admin` — no worker session-access path consults it, and
 *   session-ingest JWT auth deliberately discards every JWT claim except
 *   `kiloUserId`.
 */
export async function hasOrganizationAccess(
  db: OrganizationMembershipDb,
  params: { kiloUserId: string; organizationId: string }
): Promise<boolean> {
  const rows = await organizationAccessQuery(db, params);
  return rows[0] !== undefined;
}

/**
 * The stronger of a direct membership role and an inherited parent role, by
 * {@link ORGANIZATION_ROLE_PRIORITY}. A caller holding neither yields `null`.
 */
export function resolveEffectiveOrganizationRole(
  directRole: OrganizationRole | null | undefined,
  inheritedRole: OrganizationRole | null | undefined
): OrganizationRole | null {
  const heldRoles = [directRole, inheritedRole];
  return ORGANIZATION_ROLE_PRIORITY.find(role => heldRoles.includes(role)) ?? null;
}

/**
 * The caller's role for acting for the organization. One statement reads the
 * direct membership role in the live organization and the inherited role from
 * its live parent organization, then {@link resolveEffectiveOrganizationRole}
 * picks the stronger of the two. A caller with no membership yields `null`.
 * {@link activeOrganizationAccessSql} holds the same conditions in predicate
 * form. This role is the role for reads: every direct role qualifies, and an
 * inherited parent role qualifies when it is listed in
 * {@link ORGANIZATION_PARENT_ACCESS_ROLES}. Runtime delegation and
 * organization-scoped session creation define their own role sets.
 */
export async function findEffectiveOrganizationMemberRole(
  db: OrganizationMembershipDb,
  params: { kiloUserId: string; organizationId: string }
): Promise<OrganizationRole | null> {
  const rows = await db
    .select({
      directRole: organization_memberships.role,
      inheritedRole: parentOrganizationMembershipsTable.role,
    })
    .from(organizations)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: params.kiloUserId,
        organizationIdColumn: organizations.id,
      })
    )
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(params.kiloUserId)
    )
    .where(
      and(eq(organizations.id, params.organizationId), liveOrganizationCondition(organizations))
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  return resolveEffectiveOrganizationRole(row.directRole, row.inheritedRole);
}

/**
 * True when the user may act for the organization through any membership the
 * read paths honour: a direct membership in the live organization, or a
 * permitted role in its live parent organization. Read predicates gate on
 * {@link activeOrganizationAccessSql}. They accept a direct membership of any
 * role, and an inherited parent role from
 * {@link ORGANIZATION_PARENT_ACCESS_ROLES}.
 *
 * Read access, organization-scoped session creation, and runtime delegation
 * each define their own role set:
 * - Reads: every direct role, plus the inherited parent roles above.
 * - Organization-scoped session creation:
 *   `assertOrganizationMembership` in
 *   `services/cloud-agent-next/src/router/handlers/organization-membership.ts`
 *   requires a direct membership in the organization, whatever its role. The
 *   Discord bot session surface in
 *   `apps/web/src/lib/discord-bot/discord-session-authorization.ts` also
 *   requires a direct membership, matching the balance it spends.
 * - Runtime delegation: a direct membership whose role is `owner`, `admin` or
 *   `member`, the enum beside `membershipRole` in `./runtime-authorization.ts`.
 */
export async function hasEffectiveOrganizationAccess(
  db: OrganizationMembershipDb,
  params: { kiloUserId: string; organizationId: string }
): Promise<boolean> {
  return (await findEffectiveOrganizationMemberRole(db, params)) !== null;
}
