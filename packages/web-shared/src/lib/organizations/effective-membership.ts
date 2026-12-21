import type { Organization } from '@kilocode/db/schema';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, SelectedFields } from 'drizzle-orm/pg-core';
import {
  activeOrganizationJoinCondition,
  activeOrganizationMembershipMemberCondition,
  inheritedParentMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
} from '@kilocode/worker-utils/organization-membership';

/** Matches the caller's organizations by id, used by {@link selectCallerRoleRows}. */
type OrganizationIdFilter = (column: AnyPgColumn) => SQL;
type MembershipReader = typeof db | DrizzleTransaction;

export const callerRoleFields = {
  role: organization_memberships.role,
  organizationId: organizations.id,
} as const;

const callerRoleWithOrganizationFields = {
  membershipOrganizationId: organization_memberships.organization_id,
  ...callerRoleFields,
  organization: organizations,
} as const;

const callerRoleWithNameFields = { ...callerRoleFields, name: organizations.name } as const;

export type CallerRoleRow = {
  role: OrganizationRole;
  organizationId: Organization['id'];
};
export type CallerRoleRowWithOrganization = CallerRoleRow & {
  organization: Organization;
  membershipOrganizationId: Organization['id'];
};

type CallerRoleRowWithName = CallerRoleRow & { name: Organization['name'] };

/**
 * The caller's membership roles in the organizations matched by
 * `organizationFilter`: a direct membership in a live organization, and the
 * roles inherited from a live parent organization. The inherited-access SQL
 * comes from one shared definition in
 * `@kilocode/worker-utils/organization-membership`, so the role check and the
 * organization fetch apply the same rule.
 *
 * {@link loadEffectiveMembershipRows} and
 * {@link loadEffectiveMembershipRowsWithOrganization} both read through this
 * selection; they differ only in the projection. The organization guards and
 * the admin audit's bypass check read memberships through them, so both see
 * the same roles.
 *
 * The selection is a compile-time argument: Drizzle cannot build its query
 * types from a generic selection, so the overloads declare the projection and
 * the implementation takes the selection loosely. Wider overloads come first
 * because their fields are assignable to the role-only projection.
 */
export async function selectCallerRoleRows(
  kiloUserId: string,
  organizationFilter: OrganizationIdFilter,
  fields: typeof callerRoleWithOrganizationFields,
  fromDb?: MembershipReader
): Promise<CallerRoleRowWithOrganization[]>;
export async function selectCallerRoleRows(
  kiloUserId: string,
  organizationFilter: OrganizationIdFilter,
  fields: typeof callerRoleWithNameFields,
  fromDb?: MembershipReader
): Promise<CallerRoleRowWithName[]>;
export async function selectCallerRoleRows(
  kiloUserId: string,
  organizationFilter: OrganizationIdFilter,
  fields: typeof callerRoleFields,
  fromDb?: MembershipReader
): Promise<CallerRoleRow[]>;
export async function selectCallerRoleRows(
  kiloUserId: string,
  organizationFilter: OrganizationIdFilter,
  fields: SelectedFields,
  fromDb: MembershipReader = db
): Promise<unknown[]> {
  /*
   * One `UNION ALL` answers both reads in one round trip. The selected sort key keeps a direct row
   * ahead of the inherited one for the same organization; it is dropped before returning, so the
   * caller reads exactly the projection it selected.
   */
  const direct = fromDb
    .select({ ...fields, sourceOrder: sql<number>`0`.as('sourceOrder') })
    .from(organization_memberships)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_memberships.organization_id)
    )
    .where(
      and(
        eq(organization_memberships.kilo_user_id, kiloUserId),
        organizationFilter(organization_memberships.organization_id),
        activeOrganizationMembershipMemberCondition(organization_memberships.kilo_user_id)
      )
    );
  const inherited = fromDb
    .select({ ...fields, sourceOrder: sql<number>`1`.as('sourceOrder') })
    .from(organizations)
    .innerJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .innerJoin(
      organization_memberships,
      inheritedParentMembershipJoinCondition(organization_memberships, organizations, kiloUserId)
    )
    .where(and(organizationFilter(organizations.id), isNull(organizations.deleted_at)));
  const rows = await direct.unionAll(inherited).orderBy(sql`"sourceOrder"`);
  return rows.map(({ sourceOrder: _sourceOrder, ...rest }) => rest);
}

export async function loadEffectiveMembershipRows(
  userId: string,
  organizationId: Organization['id'],
  fromDb: MembershipReader = db
): Promise<CallerRoleRow[]> {
  return selectCallerRoleRows(
    userId,
    column => eq(column, organizationId),
    callerRoleFields,
    fromDb
  );
}

export async function loadEffectiveMembershipRowsWithOrganization(
  userId: string,
  organizationId: Organization['id'],
  fromDb: MembershipReader = db
): Promise<CallerRoleRowWithOrganization[]> {
  return selectCallerRoleRows(
    userId,
    column => eq(column, organizationId),
    callerRoleWithOrganizationFields,
    fromDb
  );
}

export async function loadEffectiveMembershipNames(
  userId: string,
  organizationId?: string,
  fromDb: MembershipReader = db
): Promise<CallerRoleRowWithName[]> {
  return selectCallerRoleRows(
    userId,
    column => (organizationId === undefined ? sql`true` : eq(column, organizationId)),
    callerRoleWithNameFields,
    fromDb
  );
}

/**
 * Every live organization the user effectively belongs to, direct and inherited in one read: a
 * membership row of the organization, and a role inherited from its live parent. A user can hold
 * both in one organization, so the same organization appears once per role it confers; the caller
 * keeps the highest-priority one. The projection stays role-only; callers that need the
 * organization name use {@link loadEffectiveMembershipNames}.
 */
export async function loadEffectiveMembershipRowsForUser(
  userId: string,
  fromDb: MembershipReader = db
): Promise<CallerRoleRow[]> {
  // The selection takes an id filter; an unfiltered read passes the same true condition for
  // every organization, so the direct and inherited joins stay the one shared definition.
  return selectCallerRoleRows(userId, () => sql`true`, callerRoleFields, fromDb);
}
