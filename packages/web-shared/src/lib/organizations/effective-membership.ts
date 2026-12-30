import type { Organization } from '@kilocode/db/schema';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import type { SsoAuthorityRow } from '@kilocode/app-shared/organizations/sso-policy';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationSsoPreloadedRow } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn, type SelectedFields } from 'drizzle-orm/pg-core';
import {
  activeMembershipAccountCondition,
  activeOrganizationJoinCondition,
  inheritedParentMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
} from '@kilocode/worker-utils/organization-membership';
import {
  organizationSsoAuthorityRowsSql,
  organizationSsoDomainsSql,
} from '@kilocode/worker-utils/organization-sso';
import {
  organizationFamily,
  organizationPayerFamily,
  type OrganizationPayerFamily,
} from '@kilocode/worker-utils/account-access';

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
export type CallerRoleRowWithOrganizationAndPayerFamily = CallerRoleRowWithOrganization & {
  payerFamily: OrganizationPayerFamily;
};

type CallerRoleRowWithName = CallerRoleRow & { name: Organization['name'] };

export type EffectiveMembershipSsoRow = CallerRoleRowWithName & {
  deletedAt: Organization['deleted_at'];
  domains: string[];
  parentOrganizationId: Organization['parent_organization_id'];
  parentId: Organization['id'] | null;
  parentDeletedAt: Organization['deleted_at'];
  parentDomains: string[];
  parentParentOrganizationId: Organization['parent_organization_id'];
  workosOrganizationId: Organization['external_org_id'];
  parentWorkosOrganizationId: Organization['external_org_id'];
  authorityRows: SsoAuthorityRow[];
};

type ParentOrganizationColumns = {
  id: AnyPgColumn;
  deleted_at: AnyPgColumn;
  parent_organization_id: AnyPgColumn;
  external_org_id: AnyPgColumn;
};

const ssoParentOrganizations = alias(
  organizations,
  'effective_membership_sso_parent_organizations'
);

/**
 * The shared projection of membership and inline SSO policy inputs. Both `UNION ALL` branches
 * spread this object in the same key order so Drizzle aligns their columns, while each branch
 * passes the parent organization alias it already joined.
 */
function membershipSsoFields<T extends ParentOrganizationColumns>(parentOrganization: T) {
  return {
    role: organization_memberships.role,
    organizationId: organizations.id,
    name: organizations.name,
    deletedAt: organizations.deleted_at,
    domains: organizationSsoDomainsSql(organizations.id),
    parentOrganizationId: organizations.parent_organization_id,
    parentId: parentOrganization.id,
    parentDeletedAt: parentOrganization.deleted_at,
    parentDomains: organizationSsoDomainsSql(parentOrganization.id),
    parentParentOrganizationId: parentOrganization.parent_organization_id,
    workosOrganizationId: organizations.external_org_id,
    parentWorkosOrganizationId: parentOrganization.external_org_id,
    authorityRows: organizationSsoAuthorityRowsSql(organizations.id),
  } as const;
}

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
        activeMembershipAccountCondition(organization_memberships)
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

/**
 * The caller's effective membership with the organization and its folded payer family, read in
 * one `UNION ALL` query. The canonical family lateral is correlated on each branch's live
 * `organizations` row, so it evaluates only for rows the membership predicate already matched.
 */
export async function loadEffectiveMembershipRowsWithOrganizationAndPayerFamily(
  userId: string,
  organizationId: Organization['id'],
  fromDb: MembershipReader = db
): Promise<CallerRoleRowWithOrganizationAndPayerFamily[]> {
  // Spread inside the function so tests that automock the account-access module do not read the
  // canonical projection at import time.
  const payerFamilyFields = organizationPayerFamily;
  const direct = fromDb
    .select({
      ...callerRoleWithOrganizationFields,
      ...payerFamilyFields,
      sourceOrder: sql<number>`0`.as('sourceOrder'),
    })
    .from(organization_memberships)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_memberships.organization_id)
    )
    .innerJoinLateral(organizationFamily, sql`true`)
    .where(
      and(
        eq(organization_memberships.kilo_user_id, userId),
        eq(organization_memberships.organization_id, organizationId),
        activeMembershipAccountCondition(organization_memberships)
      )
    );
  const inherited = fromDb
    .select({
      ...callerRoleWithOrganizationFields,
      ...payerFamilyFields,
      sourceOrder: sql<number>`1`.as('sourceOrder'),
    })
    .from(organizations)
    .innerJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .innerJoin(
      organization_memberships,
      inheritedParentMembershipJoinCondition(organization_memberships, organizations, userId)
    )
    .innerJoinLateral(organizationFamily, sql`true`)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)));
  const rows = await direct.unionAll(inherited).orderBy(sql`"sourceOrder"`);
  return rows.map(
    ({
      sourceOrder: _sourceOrder,
      payerRootOrganizationId,
      payerRootCreatedAt,
      payerRootFreeTrialEndAt,
      payerRootSsoDomain,
      payerMicrodollarsUsed,
      payerTotalMicrodollarsAcquired,
      payerTrustedOrganization,
      ...rest
    }) => ({
      ...rest,
      payerFamily: {
        payerRootOrganizationId,
        payerRootCreatedAt,
        payerRootFreeTrialEndAt,
        payerRootSsoDomain,
        payerMicrodollarsUsed,
        payerTotalMicrodollarsAcquired,
        payerTrustedOrganization,
      },
    })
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
 * The caller's effective memberships together with the inline SSO policy inputs of each
 * organization and its direct parent, read in one `UNION ALL` query. The direct branch left
 * joins the parent without a `deleted_at` filter so a soft-deleted parent still reports as
 * `deleted_parent` to the policy decision; the inherited branch keeps the shared live-parent join.
 * A caller can decide every membership's effective SSO policy from these rows without reading
 * `organizations` or `parent_organizations` a second time.
 */
export async function loadEffectiveMembershipSsoRows(
  userId: string,
  organizationId?: string,
  fromDb: MembershipReader = db
): Promise<EffectiveMembershipSsoRow[]> {
  const organizationFilter: OrganizationIdFilter = column =>
    organizationId === undefined ? sql`true` : eq(column, organizationId);
  const direct = fromDb
    .select({
      ...membershipSsoFields(ssoParentOrganizations),
      sourceOrder: sql<number>`0`.as('sourceOrder'),
    })
    .from(organization_memberships)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_memberships.organization_id)
    )
    .leftJoin(
      ssoParentOrganizations,
      eq(organizations.parent_organization_id, ssoParentOrganizations.id)
    )
    .where(
      and(
        eq(organization_memberships.kilo_user_id, userId),
        organizationFilter(organization_memberships.organization_id),
        activeMembershipAccountCondition(organization_memberships)
      )
    );
  const inherited = fromDb
    .select({
      ...membershipSsoFields(parentOrganizationsTable),
      sourceOrder: sql<number>`1`.as('sourceOrder'),
    })
    .from(organizations)
    .innerJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .innerJoin(
      organization_memberships,
      inheritedParentMembershipJoinCondition(organization_memberships, organizations, userId)
    )
    .where(and(organizationFilter(organizations.id), isNull(organizations.deleted_at)));
  const rows = await direct.unionAll(inherited).orderBy(sql`"sourceOrder"`);
  return rows.map(({ sourceOrder: _sourceOrder, ...rest }) => rest);
}

/**
 * Deduplicate membership rows by canonical organization id, keeping the first row: direct rows
 * precede inherited rows, so a soft-deleted parent stays classified by its direct row. The
 * resulting lowercased ids and rows line up for the combined SSO policy decision. When an
 * include set is provided, only memberships whose lowercased organization id is in it are kept.
 */
export function projectMembershipSsoPolicyRows(
  rows: readonly EffectiveMembershipSsoRow[],
  options?: { includeOrganizationIds?: ReadonlySet<string> }
): {
  organizationIds: string[];
  policyRows: OrganizationSsoPreloadedRow[];
} {
  const normalizedInclude =
    options?.includeOrganizationIds === undefined
      ? undefined
      : new Set([...options.includeOrganizationIds].map(id => id.toLowerCase()));
  const seen = new Set<string>();
  const organizationIds: string[] = [];
  const policyRows: OrganizationSsoPreloadedRow[] = [];
  for (const row of rows) {
    const organizationId = row.organizationId.toLowerCase();
    if (normalizedInclude !== undefined && !normalizedInclude.has(organizationId)) continue;
    if (seen.has(organizationId)) continue;
    seen.add(organizationId);
    organizationIds.push(organizationId);
    policyRows.push({
      id: organizationId,
      deletedAt: row.deletedAt,
      domains: row.domains,
      parentOrganizationId: row.parentOrganizationId,
      parentId: row.parentId,
      parentDeletedAt: row.parentDeletedAt,
      parentDomains: row.parentDomains,
      parentParentOrganizationId: row.parentParentOrganizationId,
      workosOrganizationId: row.workosOrganizationId,
      parentWorkosOrganizationId: row.parentWorkosOrganizationId,
      authorityRows: row.authorityRows,
    });
  }
  return { organizationIds, policyRows };
}

/**
 * Every live organization the user effectively belongs to, direct and inherited in one read: a
 * membership row of the organization, and a role inherited from its live parent. A user can hold
 * both in one organization, so the same organization appears once per role it confers; the caller
 * keeps the highest-priority one. The projection stays role-only; callers that need the
 * organization name use {@link loadEffectiveMembershipNames}, and callers that also decide SSO
 * policy use {@link loadEffectiveMembershipSsoRows}.
 */
export async function loadEffectiveMembershipRowsForUser(
  userId: string,
  fromDb: MembershipReader = db
): Promise<CallerRoleRow[]> {
  // The selection takes an id filter; an unfiltered read passes the same true condition for
  // every organization, so the direct and inherited joins stay the one shared definition.
  return selectCallerRoleRows(userId, () => sql`true`, callerRoleFields, fromDb);
}
