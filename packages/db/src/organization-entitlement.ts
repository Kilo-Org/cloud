import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  organization_seats_purchases,
  organizations,
  type OrganizationSeatsPurchase,
} from './schema';

export const billingOrganization = alias(organizations, 'billing_organization');

/**
 * The canonical SQL expression for an organization's family root: its parent
 * when it has one, otherwise itself.
 */
export function organizationRootIdSql(
  parentOrganizationId: AnyPgColumn | SQL = organizations.parent_organization_id,
  organizationId: AnyPgColumn | SQL = organizations.id
): SQL {
  return sql`coalesce(${parentOrganizationId}, ${organizationId})`;
}

/**
 * The canonical TypeScript resolver for an organization's family root: its
 * parent when it has one, otherwise itself.
 */
export function resolveOrganizationRootId(organization: {
  id: string;
  parent_organization_id: string | null;
}): string {
  return organization.parent_organization_id ?? organization.id;
}

export function billingOrganizationJoin({ includeDeleted = false } = {}): SQL {
  const rootMatch = eq(billingOrganization.id, organizationRootIdSql());
  if (includeDeleted) {
    return rootMatch;
  }
  return and(rootMatch, isNull(billingOrganization.deleted_at)) ?? rootMatch;
}

export function billingOrganizationEntitlementFields() {
  return {
    created_at: billingOrganization.created_at,
    free_trial_end_at: billingOrganization.free_trial_end_at,
    require_seats: billingOrganization.require_seats,
    settings: billingOrganization.settings,
  };
}

export function latestBillingOrganizationSeatPurchaseStatus() {
  return sql<OrganizationSeatsPurchase['subscription_status'] | null>`(
    select ${organization_seats_purchases.subscription_status}
    from ${organization_seats_purchases}
    where ${organization_seats_purchases.organization_id} = ${billingOrganization.id}
    order by ${organization_seats_purchases.created_at} desc, ${organization_seats_purchases.id} desc
    limit 1
  )`;
}
