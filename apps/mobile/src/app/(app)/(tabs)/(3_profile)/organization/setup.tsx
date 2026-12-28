import { OrganizationSetupScreen } from '@/components/organization/organization-setup-screen';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';

const SETUP_PATH = '/(app)/(tabs)/(3_profile)/organization/setup' as const;

export default function OrganizationSetupRoute() {
  // The previous account's setup screen belongs to that account: once the
  // reader switches away, this route returns to the current account's hub.
  const stale = useLeaveStaleOrganizationScope();
  // A link or a relaunch restore that arrives without the hub beneath it
  // rebuilds it, so Back returns to the hub instead of leaving the tree.
  useRepairOrganizationRouteStack({ self: SETUP_PATH });
  if (stale) {
    return null;
  }
  return <OrganizationSetupScreen />;
}
