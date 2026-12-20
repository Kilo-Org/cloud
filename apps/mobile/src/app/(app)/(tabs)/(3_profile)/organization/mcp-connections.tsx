import { OrganizationMcpConnectionsScreen } from '@/components/organization/mcp-connections-screen';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';

/** The path that re-opens this screen above the organization hub. */
const MCP_CONNECTIONS_PATH = '/(app)/(tabs)/(3_profile)/organization/mcp-connections' as const;

export default function OrganizationMcpConnectionsRoute() {
  // A link or a relaunch restore that arrives without the hub beneath it
  // rebuilds it, so Back returns to the hub instead of leaving the
  // organization tree.
  useRepairOrganizationRouteStack({ self: MCP_CONNECTIONS_PATH });
  return <OrganizationMcpConnectionsScreen />;
}
