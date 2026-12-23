import { type Href, useLocalSearchParams } from 'expo-router';

import { OrganizationUsageBreakdownScreen } from '@/components/usage/usage-breakdown-screen';
import {
  ORGANIZATION_USAGE_BREAKDOWN_PATH,
  parseUsageBreakdownQuery,
  serializeUsageBreakdownQuery,
} from '@/components/usage/usage-table';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { normalizeOrgQueryParam } from '@/lib/org-deep-link';

export default function OrganizationUsageBreakdownRoute() {
  const {
    org: rawOrg,
    range,
    dimension,
    filters,
  } = useLocalSearchParams<{
    org?: string | string[];
    range?: string | string[];
    dimension?: string | string[];
    filters?: string | string[];
  }>();
  const orgIdOverride = normalizeOrgQueryParam(rawOrg);
  const parsed = parseUsageBreakdownQuery({ range, dimension, filters });
  const stale = useLeaveStaleOrganizationScope({
    namesOwnOrganization: orgIdOverride !== undefined,
  });
  const orgQuery = orgIdOverride !== undefined ? `&org=${encodeURIComponent(orgIdOverride)}` : '';
  const self: Href = `${ORGANIZATION_USAGE_BREAKDOWN_PATH}?${serializeUsageBreakdownQuery(parsed)}${orgQuery}`;
  useRepairOrganizationRouteStack({ self });
  useRouteForegroundRefresh([[['usageAnalytics', 'getTable']]]);
  if (stale) {
    return null;
  }
  return (
    <OrganizationUsageBreakdownScreen organizationIdOverride={orgIdOverride} initial={parsed} />
  );
}
