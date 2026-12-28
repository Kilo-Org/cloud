import type { Organization } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readCachedOrganizationEntitlement } from './organization-entitlement-cache';

/**
 * Whether the organization is on the enterprise plan and past its trial: it has
 * a paid seat purchase or another trial bypass, so it is shown as subscribed.
 * Derived from the canonical cached organization entitlement so entitlement
 * writes invalidate this answer through `invalidateOrganizationEntitlementCache`.
 */
export async function isNonTrialEnterpriseOrganization(
  organizationId: Organization['id'],
  fromDb: typeof db = db
): Promise<boolean> {
  const entitlement = await readCachedOrganizationEntitlement(organizationId, fromDb);
  if (!entitlement || !entitlement.billingOrganization) return false;
  return (
    entitlement.billingOrganization.plan === 'enterprise' &&
    entitlement.displayStatus === 'subscribed'
  );
}
