import { ServiceAccountsScreen } from '@/components/organization/service-accounts-screen';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';

export default function OrganizationServiceAccountsRoute() {
  useRepairOrganizationRouteStack({
    self: '/(app)/(tabs)/(3_profile)/organization/service-accounts',
  });
  return <ServiceAccountsScreen />;
}
