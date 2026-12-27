import { useLocalSearchParams } from 'expo-router';

import { OrganizationUsageBreakdownScreen } from '@/components/usage/usage-breakdown-screen';
import {
  ORGANIZATION_USAGE_BREAKDOWN_PATH,
  parseUsageBreakdownQuery,
  serializeUsageBreakdownQuery,
} from '@/components/usage/usage-table';
import { useOrganizationScopedRoute } from '@/lib/hooks/use-organization-scoped-route';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';

export default function OrganizationUsageBreakdownRoute() {
  const { range, dimension, filters, scope } = useLocalSearchParams<{
    range?: string | string[];
    dimension?: string | string[];
    filters?: string | string[];
    scope?: string | string[];
  }>();
  const parsed = parseUsageBreakdownQuery({ range, dimension, filters, scope });
  const { orgIdOverride, stale } = useOrganizationScopedRoute({
    path: ORGANIZATION_USAGE_BREAKDOWN_PATH,
    query: serializeUsageBreakdownQuery(parsed),
  });
  useRouteForegroundRefresh([[['usageAnalytics', 'getTable']]]);
  if (stale) {
    return null;
  }
  return (
    <OrganizationUsageBreakdownScreen organizationIdOverride={orgIdOverride} initial={parsed} />
  );
}
