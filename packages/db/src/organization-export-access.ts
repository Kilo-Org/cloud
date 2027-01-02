import { eq, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';

import {
  inheritedParentMembershipJoinCondition,
  liveOrganizationCondition,
  membershipCondition,
} from './organization-membership';
import { organization_memberships, organizations } from './schema';

// Re-export the shared membership predicates through this lightweight entrypoint so
// Workers can use them without importing the package root and its Node `pg` client.
export {
  activeMembershipAccountCondition,
  inheritedParentMembershipJoinCondition,
  liveOrganizationCondition,
  membershipCondition,
  type OrganizationColumns,
  type OrganizationMembershipColumns,
} from './organization-membership';

/**
 * Who may export an organization's data, as one predicate shared by everything that
 * has to agree on the answer.
 *
 * Three places ask this question: the web router when a request is made, the same
 * router again when a download is requested, and the export Worker, which re-checks
 * independently rather than trusting the caller. They are in different packages and
 * different processes, and they previously carried three hand-written copies of the
 * rule.
 *
 * The copies drifting is not a theoretical concern — it already happened. The Worker's
 * copy lacked parent-organization inheritance, so an export requested by a parent-org
 * owner generated, showed as ready, and then failed its download every time, having
 * consumed the organization's single active-export slot on the way. Nothing failed
 * loudly; the two halves simply disagreed.
 *
 * Deliberately NOT the `is_admin` elevation that `ensureOrganizationAccess` applies.
 * Kilo staff access to `/admin` is not permission to export a customer's data, and the
 * Worker has no notion of elevation anyway.
 */
export const ORGANIZATION_EXPORT_ROLES = ORGANIZATION_MANAGE_ROLES;

const exportAccessOrganization = alias(organizations, 'export_access_org');
const exportAccessDirect = alias(organization_memberships, 'export_access_direct');
const exportAccessParentMembership = alias(organization_memberships, 'export_access_parent');
const exportAccessParentOrganization = alias(organizations, 'export_access_parent_org');

/**
 * True when `kiloUserId` currently holds an export role on the organization named by
 * `organizationId`, which may be a literal or a correlated column reference.
 *
 * Aliases are prefixed so the fragment can be embedded in a query that already names
 * `organizations` or `organization_memberships` without colliding.
 * Inherited access requires an active parent organization; direct access is independent.
 *
 * Soft-deleted organizations are excluded here rather than at each call site:
 * membership rows outlive the organization, so without it a former admin could still
 * reach an export of something the product treats as gone.
 */
export function organizationExportAccess(input: { kiloUserId: string; organizationId: SQL }): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${organizations} AS ${exportAccessOrganization}
    WHERE ${eq(exportAccessOrganization.id, input.organizationId)}
      AND ${liveOrganizationCondition(exportAccessOrganization)}
      AND (
        EXISTS (
          SELECT 1 FROM ${organization_memberships} AS ${exportAccessDirect}
          WHERE ${membershipCondition(
            exportAccessDirect,
            exportAccessOrganization.id,
            input.kiloUserId,
            ORGANIZATION_EXPORT_ROLES
          )}
        )
        OR EXISTS (
          SELECT 1 FROM ${organization_memberships} AS ${exportAccessParentMembership}
          INNER JOIN ${organizations} AS ${exportAccessParentOrganization}
            ON ${eq(
              exportAccessParentOrganization.id,
              exportAccessParentMembership.organization_id
            )}
          WHERE ${inheritedParentMembershipJoinCondition(
            exportAccessParentMembership,
            exportAccessOrganization,
            input.kiloUserId,
            ORGANIZATION_EXPORT_ROLES
          )}
            AND ${liveOrganizationCondition(exportAccessParentOrganization)}
        )
      )
  )`;
}
