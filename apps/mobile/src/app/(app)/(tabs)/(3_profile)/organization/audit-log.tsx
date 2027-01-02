import { OrganizationAuditLogScreen } from '@/components/organization/audit-log-screen';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';

export default function OrganizationAuditLogRoute() {
  // The account this route shows is the one it was opened under; switching
  // away hides it until it exits to the current account's hub.
  const stale = useLeaveStaleOrganizationScope();
  // A link or a relaunch restore that arrives without the hub beneath it
  // rebuilds it, so Back returns to the hub instead of leaving the
  // organization tree.
  useRepairOrganizationRouteStack({ self: '/(app)/(tabs)/(3_profile)/organization/audit-log' });
  if (stale) {
    return null;
  }
  return <OrganizationAuditLogScreen />;
}
