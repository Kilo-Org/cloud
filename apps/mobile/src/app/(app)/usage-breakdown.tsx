import { useLocalSearchParams } from 'expo-router';

import { PersonalUsageBreakdownScreen } from '@/components/usage/usage-breakdown-screen';
import { parseUsageBreakdownQuery } from '@/components/usage/usage-table';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';

export default function UsageBreakdownRoute() {
  const params = useLocalSearchParams<{
    range?: string | string[];
    dimension?: string | string[];
    filters?: string | string[];
    scope?: string | string[];
  }>();
  const initial = parseUsageBreakdownQuery(params);
  useRouteForegroundRefresh([[['usageAnalytics', 'getTable']]]);
  return <PersonalUsageBreakdownScreen initial={initial} />;
}
