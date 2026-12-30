import { OrganizationUsageScreen } from '@/components/usage/organization-usage-screen';
import { useOrganizationScopedRoute } from '@/lib/hooks/use-organization-scoped-route';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';

/** The path that re-opens this screen above the organization hub. */
const USAGE_PATH = '/(app)/(tabs)/(3_profile)/organization/usage';

export default function OrganizationUsageRoute() {
  // `/organizations/<id>/usage-details` is a universal link, and the org id rides
  // the query the way the credit-activity link carries it: the screen reads the
  // scope from it instead of the persisted selection.
  const { orgIdOverride, stale } = useOrganizationScopedRoute({ path: USAGE_PATH });
  // Usage keeps accruing off-screen, so a returning screen asks again.
  useRouteForegroundRefresh([
    [['usageAnalytics', 'getDashboard']],
    [['computeBilling', 'charges']],
    [['organizations', 'usageDetails', 'getFeatureAdoption']],
    [['organizations', 'usageDetails', 'getAIAdoptionTimeseries']],
  ]);
  if (stale) {
    return null;
  }
  return <OrganizationUsageScreen organizationIdOverride={orgIdOverride} />;
}
