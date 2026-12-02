import type { MaintenanceWindowAudience } from '@kilocode/db/schema-types';

/**
 * Audience rule shared by the web banner/query and the extension/CLI
 * notification generator: an 'all' window is for every signed-in user, while
 * an 'enterprise' window is only for members of an enterprise-plan org.
 */
export function isMaintenanceWindowVisibleToPlans(
  audience: MaintenanceWindowAudience,
  organizationPlans: readonly string[]
): boolean {
  return audience === 'all' || organizationPlans.includes('enterprise');
}
