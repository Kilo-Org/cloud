import { type Href, useLocalSearchParams } from 'expo-router';

import { OrganizationServiceAccountFormScreen } from '@/components/organization/service-account-form-screen';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';
import { parseParam } from '@/lib/route-params';

/** The path that re-opens this screen above the organization hub. */
const SERVICE_ACCOUNT_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/service-account-form';

export default function OrganizationServiceAccountFormRoute() {
  const { serviceAccountId } = useLocalSearchParams<{
    serviceAccountId?: string | string[];
  }>();
  const serviceAccountIdParam = parseParam(serviceAccountId);
  const self: Href =
    serviceAccountIdParam !== null
      ? `${SERVICE_ACCOUNT_FORM_PATH}?serviceAccountId=${encodeURIComponent(serviceAccountIdParam)}`
      : SERVICE_ACCOUNT_FORM_PATH;
  useRepairOrganizationRouteStack({ self });
  return <OrganizationServiceAccountFormScreen />;
}
