import { eq, sql, type SQL } from 'drizzle-orm';

import { billingOrganization } from '@kilocode/db/organization-entitlement';
import type { MaintenanceWindowAudience } from '@kilocode/db/schema-types';

export const ENTERPRISE_AUDIENCE_PLAN = 'enterprise' as const;

/**
 * Plan a maintenance window audience requires of the viewer's billing
 * organization, or null when the audience is unrestricted.
 */
export function maintenanceAudienceRequiredPlan(
  audience: MaintenanceWindowAudience
): typeof ENTERPRISE_AUDIENCE_PLAN | null {
  return audience === 'enterprise' ? ENTERPRISE_AUDIENCE_PLAN : null;
}

/**
 * Audience rule shared by the web banner/query, extension/CLI notification
 * generator, and maintenance email notices: an 'all' window is for every
 * signed-in user, while an 'enterprise' window is only for members of an
 * enterprise-plan billing organization.
 */
export function isMaintenanceWindowVisibleToPlans(
  audience: MaintenanceWindowAudience,
  organizationPlans: readonly string[]
): boolean {
  const requiredPlan = maintenanceAudienceRequiredPlan(audience);
  return requiredPlan === null || organizationPlans.includes(requiredPlan);
}

/**
 * SQL form of the audience rule for queries that join the billing
 * organization via billingOrganizationJoin and exclude soft-deleted
 * membership organizations. An 'all' window matches every row.
 */
export function maintenanceWindowAudienceSql(audience: MaintenanceWindowAudience): SQL {
  const requiredPlan = maintenanceAudienceRequiredPlan(audience);
  return requiredPlan === null ? sql`true` : eq(billingOrganization.plan, requiredPlan);
}
