import { and, eq, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  organization_seats_purchases,
  organizations,
  type OrganizationSeatsPurchase,
} from './schema';

export const billingOrganization = alias(organizations, 'billing_organization');

export function billingOrganizationJoin({ includeDeleted = false } = {}) {
  return and(
    eq(
      billingOrganization.id,
      sql`coalesce(${organizations.parent_organization_id}, ${organizations.id})`
    ),
    includeDeleted ? undefined : isNull(billingOrganization.deleted_at)
  );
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
    order by ${organization_seats_purchases.created_at} desc
    limit 1
  )`;
}
