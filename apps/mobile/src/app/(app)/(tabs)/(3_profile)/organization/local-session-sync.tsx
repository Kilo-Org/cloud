import { OrganizationLocalSessionSyncScreen } from '@/components/organization/local-session-sync-screen';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';

/** The path that re-opens this screen above the organization hub. */
const LOCAL_SESSION_SYNC_PATH =
  '/(app)/(tabs)/(3_profile)/organization/local-session-sync' as const;

export default function OrganizationLocalSessionSyncRoute() {
  const stale = useLeaveStaleOrganizationScope();
  useRepairOrganizationRouteStack({ self: LOCAL_SESSION_SYNC_PATH });
  if (stale) {
    return null;
  }
  return <OrganizationLocalSessionSyncScreen />;
}
