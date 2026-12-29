import { useQuery } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useMemo } from 'react';

import { type SingleOrganizationUsageScope } from '@/components/usage/usage-scope';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

import { useUsageNow } from './use-usage-analytics';
import { type UsagePeriodOrRange, usagePeriodWindow, type UsageWindow } from './usage-window';

/** What the compute-billing router records for one charges read. */
export type ComputeCharges = inferRouterOutputs<MobileRouter>['computeBilling']['charges'];

/** The grouping the server applies to a compute charges page. */
export type ComputeChargesGroupBy = 'day' | 'session';

type ComputeChargesInput = {
  organizationId?: string;
  view: 'self' | 'all';
  startDate: string;
  endDate: string;
  groupBy: ComputeChargesGroupBy;
  page: number;
};

/**
 * The charges request for one usage scope. Personal usage reads the caller's
 * own charges; an organization owner or billing manager reads the whole
 * organization; every other member reads only their own charges inside it.
 */
export function buildComputeChargesInput({
  scope,
  window,
  groupBy,
  page,
}: {
  scope: SingleOrganizationUsageScope;
  window: UsageWindow;
  groupBy: ComputeChargesGroupBy;
  page: number;
}): ComputeChargesInput {
  const base = {
    startDate: window.startDate,
    endDate: window.endDate,
    groupBy,
    page,
  };
  if (scope.kind === 'personal') {
    return {
      ...base,
      view: 'self',
      ...(scope.organizationId === undefined ? {} : { organizationId: scope.organizationId }),
    };
  }
  return {
    ...base,
    organizationId: scope.organizationId,
    view: scope.orgWide ? 'all' : 'self',
  };
}

/**
 * One page of compute charges for the selected scope and window. The query
 * asks only while the compute charges view is mounted, so opening the usage
 * tab never starts a charges read.
 */
export function useComputeCharges({
  scope,
  range,
  groupBy,
  page,
}: {
  scope: SingleOrganizationUsageScope;
  range: UsagePeriodOrRange;
  groupBy: ComputeChargesGroupBy;
  page: number;
}) {
  const trpc = useTRPC();
  const now = useUsageNow();
  const window = useMemo(() => usagePeriodWindow(range, now), [range, now]);
  const input = useMemo(
    () => buildComputeChargesInput({ scope, window, groupBy, page }),
    [scope, window, groupBy, page]
  );
  const query = useQuery({
    ...trpc.computeBilling.charges.queryOptions(input),
    ...SETTLE_WHILE_OFFLINE,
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
