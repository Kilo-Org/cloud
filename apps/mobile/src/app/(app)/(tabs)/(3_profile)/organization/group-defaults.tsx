import { GroupDefaultPolicyScreen } from '@/components/organization/group-default-policy-screen';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';

export default function OrganizationGroupDefaultsRoute() {
  useRepairOrganizationRouteStack({
    self: '/(app)/(tabs)/(3_profile)/organization/group-defaults',
  });
  return <GroupDefaultPolicyScreen />;
}
