import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

import { useUsageNow } from './use-usage-analytics';
import { type UsageRange, usageRangeWindow } from './usage-window';

/**
 * The enterprise AI adoption report for one organization and range. The query
 * runs only while the AI adoption tab is active, so opening the usage tab never
 * starts this read.
 */
export function useAIAdoption(organizationId: string, range: UsageRange, enabled = true) {
  const trpc = useTRPC();
  const now = useUsageNow();
  const window = useMemo(() => usageRangeWindow(range, now), [range, now]);
  const input = useMemo(
    () => ({
      organizationId,
      startDate: window.startDate,
      endDate: window.endDate,
    }),
    [organizationId, window]
  );
  const query = useQuery({
    ...trpc.organizations.usageDetails.getAIAdoptionTimeseries.queryOptions(input),
    ...SETTLE_WHILE_OFFLINE,
    enabled,
  });
  return {
    data: query.data,
    error: query.error,
    isFetching: query.isFetching,
    refetch: () => {
      void query.refetch();
    },
  };
}
