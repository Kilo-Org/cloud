import { OrganizationSetupScreen } from '@/components/organization/setup-checklist-screen';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';
import { ORGANIZATION_SETUP_PATH } from '@/lib/organization-navigation';

export default function OrganizationSetupRoute() {
  // A link or a relaunch restore that arrives without the hub beneath it
  // rebuilds it, so Back returns to the hub instead of leaving the
  // organization tree.
  useRepairOrganizationRouteStack({ self: ORGANIZATION_SETUP_PATH });
  return <OrganizationSetupScreen />;
}
