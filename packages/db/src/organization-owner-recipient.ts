import { eq, isNull, sql, type SQL } from 'drizzle-orm';

import { unblockedAccountSql } from './account-blocked';
import { organization_memberships, organizations } from './schema';

/**
 * An active organization owner membership: the membership role is `owner` and
 * the organization has not been soft-deleted.
 */
export function activeOrganizationOwnerSql(): SQL {
  return sql`(${eq(organization_memberships.role, 'owner')} and ${isNull(organizations.deleted_at)})`;
}

/**
 * A notification recipient who may receive an organization's security
 * notifications: an active organization owner whose account is unblocked under
 * the canonical account-blocked rule.
 */
export function unblockedOrganizationOwnerRecipientSql(): SQL {
  return sql`(${activeOrganizationOwnerSql()} and ${unblockedAccountSql()})`;
}
