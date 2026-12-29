import { LocalSessionSyncScreen } from '@/components/organization/local-session-sync-screen';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';

/** The path that re-opens this screen above the organization hub. */
const LOCAL_SESSION_SYNC_PATH =
  '/(app)/(tabs)/(3_profile)/organization/local-session-sync' as const;

export default function OrganizationLocalSessionSyncRoute() {
  // The policy belongs to the organization it was opened under: a switch away
  // leaves it off screen until the route exits to the current hub.
  const stale = useLeaveStaleOrganizationScope();
  // A link or a relaunch restore that arrives without the hub beneath it
  // rebuilds it, so Back returns to the hub instead of leaving the
  // organization tree.
  useRepairOrganizationRouteStack({ self: LOCAL_SESSION_SYNC_PATH });
  if (stale) {
    return null;
  }
  return <LocalSessionSyncScreen />;
}
