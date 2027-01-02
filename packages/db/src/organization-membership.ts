import {
  ORGANIZATION_PARENT_ACCESS_ROLES,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { organization_service_accounts } from './schema';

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
 * The caller holds a membership row in the organization, optionally restricted
 * to a set of roles. The active-account check is always applied so suspended or
 * soft-deleted service accounts never satisfy a membership predicate.
 */
export function membershipCondition(
  membership: OrganizationMembershipColumns,
  organizationIdColumn: string | AnyPgColumn,
  kiloUserId: string | AnyPgColumn,
  roles?: readonly OrganizationRole[]
): SQL {
  const conditions: SQL[] = [
    eq(membership.organization_id, organizationIdColumn),
    eq(membership.kilo_user_id, kiloUserId),
    activeMembershipAccountCondition(membership),
  ];
  if (roles) {
    conditions.push(inArray(membership.role, [...roles]));
  }
  return and(...conditions) ?? sql`false`;
}

/**
 * Condition that the caller holds a permitted role in the target
 * organization's parent organization. It defaults to
 * `ORGANIZATION_PARENT_ACCESS_ROLES`, so a plain `member` of the parent inherits
 * nothing; callers with a narrower role set may pass it explicitly.
 *
 * This is the one definition of inherited organization access. Callers join
 * their own membership table and their own target organization, so the
 * condition works for the aliased joins here and for a caller's unaliased
 * tables. Add the parent-organization liveness check so a soft-deleted parent
 * never matches.
 */
export function inheritedParentMembershipJoinCondition(
  membership: OrganizationMembershipColumns,
  targetOrganization: OrganizationColumns,
  kiloUserId: string | AnyPgColumn,
  roles: readonly OrganizationRole[] = ORGANIZATION_PARENT_ACCESS_ROLES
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
