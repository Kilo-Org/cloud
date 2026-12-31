import { OrganizationRequestLogsScreen } from '@/components/organization/request-logs-screen';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';

export default function OrganizationRequestLogsRoute() {
  // The request logs belong to the account they were opened under; a switch
  // to another account returns to that account's hub.
  const stale = useLeaveStaleOrganizationScope();
  // A link or a relaunch restore that arrives without the hub beneath it
  // rebuilds it, so Back returns to the hub instead of leaving the
  // organization tree.
  useRepairOrganizationRouteStack({ self: '/(app)/(tabs)/(3_profile)/organization/request-logs' });
  if (stale) {
    return null;
  }
  return <OrganizationRequestLogsScreen />;
}
