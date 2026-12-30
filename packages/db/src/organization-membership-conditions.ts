import { organization_service_accounts } from './schema';
import type { OrganizationRole } from './schema-types';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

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
 * The caller is not a suspended or soft-deleted service account. Regular users
 * have no `organization_service_accounts` row and pass; only accounts marked
 * inactive or deleted are denied. The lookup uses the unique `kilo_user_id`
 * index and adds no bind parameters because the caller's membership column is
 * compared directly.
 */
export function activeMembershipAccountCondition(
  membership: Pick<OrganizationMembershipColumns, 'kilo_user_id'>
): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${organization_service_accounts}
    WHERE ${organization_service_accounts.kilo_user_id} = ${membership.kilo_user_id}
      AND (${organization_service_accounts.status} <> 'active'
        OR ${organization_service_accounts.deleted_at} IS NOT NULL)
  )`;
}

/**
 * The caller holds a membership row in the organization, optionally limited to
 * a set of permitted roles. When `roles` is omitted every role matches.
 */
export function membershipCondition(
  membership: OrganizationMembershipColumns,
  organizationIdColumn: string | AnyPgColumn,
  kiloUserId: string | AnyPgColumn,
  roles?: readonly OrganizationRole[]
): SQL {
  const conditions = [
    eq(membership.organization_id, organizationIdColumn),
    eq(membership.kilo_user_id, kiloUserId),
    ...(roles ? [inArray(membership.role, [...roles])] : []),
    activeMembershipAccountCondition(membership),
  ];
  return and(...conditions) ?? sql`false`;
}

/**
 * Condition that the caller holds a permitted role in the target
 * organization's parent organization. `roles` is explicit so each caller
 * keeps its own inherited-access role policy.
 */
export function inheritedParentMembershipCondition(
  membership: OrganizationMembershipColumns,
  targetOrganization: OrganizationColumns,
  kiloUserId: string | AnyPgColumn,
  roles: readonly OrganizationRole[]
): SQL {
  return (
    and(
      eq(membership.organization_id, targetOrganization.parent_organization_id),
      eq(membership.kilo_user_id, kiloUserId),
      inArray(membership.role, [...roles]),
      activeMembershipAccountCondition(membership)
    ) ?? sql`false`
  );
}
