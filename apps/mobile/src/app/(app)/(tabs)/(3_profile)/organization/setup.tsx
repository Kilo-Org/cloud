import { OrganizationSetupScreen } from '@/components/organization/organization-setup-screen';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';
import { ORGANIZATION_SETUP_PATH } from '@/lib/organization-navigation';

export default function OrganizationSetupRoute() {
  // The checklist belongs to the organization it was opened under: a switch
  // away returns to the current account's hub before the next read fires.
  const stale = useLeaveStaleOrganizationScope();
  // A link or a relaunch restore that arrives without the hub beneath it
  // rebuilds it, so Back returns to the hub instead of leaving the
  // organization tree.
  useRepairOrganizationRouteStack({ self: ORGANIZATION_SETUP_PATH });
  if (stale) {
    return null;
  }
  return <OrganizationSetupScreen />;
}
