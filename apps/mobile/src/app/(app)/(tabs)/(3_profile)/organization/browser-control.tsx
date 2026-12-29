import { OrganizationBrowserControlScreen } from '@/components/organization/browser-control-screen';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';

/** The path that re-opens this screen above the organization hub. */
const BROWSER_CONTROL_PATH = '/(app)/(tabs)/(3_profile)/organization/browser-control' as const;

export default function OrganizationBrowserControlRoute() {
  const stale = useLeaveStaleOrganizationScope();
  useRepairOrganizationRouteStack({ self: BROWSER_CONTROL_PATH });
  if (stale) {
    return null;
  }
  return <OrganizationBrowserControlScreen />;
}
