import 'server-only';

import { kilocode_users, organizations } from '@kilocode/db/schema';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { and, eq, isNull, not, or } from 'drizzle-orm';

import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

type StripeCustomerOwnerClassification = 'personal' | 'organization' | 'ambiguous' | 'unmatched';

export type StripeCustomerOwnerResolution = {
  classification: StripeCustomerOwnerClassification;
  kiloUserId: string | null;
  organizationId: string | null;
  reason: string;
};

type StripeCustomerOwnerReasons = {
  noCustomer: string;
  personal: string;
  organization: string;
  unmatched: string;
  ambiguous: string;
};

export async function resolveStripeCustomerOwner(params: {
  database: DrizzleTransaction;
  customerId: string | null;
  reasons: StripeCustomerOwnerReasons;
  lockOrganization?: boolean;
}): Promise<StripeCustomerOwnerResolution> {
  const { database, customerId, reasons, lockOrganization = false } = params;

  if (!customerId) {
    return {
      classification: 'unmatched',
      kiloUserId: null,
      organizationId: null,
      reason: reasons.noCustomer,
    };
  }

  // Keep the case insert ordered with softDeleteUser's link scrubbing for matched user rows.
  const personalOwners = await database
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(
      and(
        eq(kilocode_users.stripe_customer_id, customerId),
        or(
          isNull(kilocode_users.blocked_reason),
          not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))
        )
      )
    )
    .limit(2)
    .for('update');
  const organizationQuery = database
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.stripe_customer_id, customerId), isNull(organizations.deleted_at)))
    .limit(2);
  const organizationOwners = lockOrganization
    ? await organizationQuery.for('update')
    : await organizationQuery;

  if (personalOwners.length === 1 && organizationOwners.length === 0) {
    return {
      classification: 'personal',
      kiloUserId: personalOwners[0].id,
      organizationId: null,
      reason: reasons.personal,
    };
  }

  if (personalOwners.length === 0 && organizationOwners.length === 1) {
    return {
      classification: 'organization',
      kiloUserId: null,
      organizationId: organizationOwners[0].id,
      reason: reasons.organization,
    };
  }

  if (personalOwners.length === 0 && organizationOwners.length === 0) {
    return {
      classification: 'unmatched',
      kiloUserId: null,
      organizationId: null,
      reason: reasons.unmatched,
    };
  }

  return {
    classification: 'ambiguous',
    kiloUserId: null,
    organizationId: null,
    reason: reasons.ambiguous,
  };
}
