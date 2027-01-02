'use client';

import { useTRPC } from '@/lib/trpc/utils';
import { useQuery } from '@tanstack/react-query';
import type { OwnershipType, RetryAccountingMode } from './contracts';

export type ScopeFilterParams = {
  userId?: string;
  organizationId?: string;
  ownershipType?: OwnershipType;
};

export type FilterParams = ScopeFilterParams & {
  /** Inclusive ISO datetime lower bound for telemetry queries. */
  startDate: string;
  /** Exclusive ISO datetime upper bound for telemetry queries. */
  endDate: string;
  retryAccountingMode?: RetryAccountingMode;
};

export type DashboardStatsParams = FilterParams & {
  includeQueueHealth?: boolean;
};

export function useCodeReviewDashboardStats(params: DashboardStatsParams) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.getDashboardStats.queryOptions(params),
    enabled: Boolean(params.startDate && params.endDate),
    refetchOnWindowFocus: false,
  });
}

export function useCodeReviewQueueHealthStats(
  params: ScopeFilterParams &
    Partial<Pick<FilterParams, 'startDate' | 'endDate' | 'retryAccountingMode'>>
) {
  const trpc = useTRPC();
  const scopeParams = {
    userId: params.userId,
    organizationId: params.organizationId,
    ownershipType: params.ownershipType ?? 'all',
  } satisfies ScopeFilterParams;
  return useQuery({
    ...trpc.admin.codeReviews.getQueueHealthStats.queryOptions(scopeParams),
    enabled: true,
    refetchOnWindowFocus: false,
  });
}

export function useCodeReviewErrorSessions(params: FilterParams & { errorMessage: string | null }) {
  const trpc = useTRPC();
  const { errorMessage, ...filterParams } = params;
  return useQuery({
    ...trpc.admin.codeReviews.getErrorSessions.queryOptions({
      ...filterParams,
      errorMessage: errorMessage ?? '',
    }),
    enabled: Boolean(params.startDate && params.endDate && errorMessage),
    refetchOnWindowFocus: false,
  });
}

export function useSearchUsers(query: string, enabled: boolean = true) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.searchUsers.queryOptions({ query }),
    enabled: enabled && query.length >= 1,
    refetchOnWindowFocus: false,
  });
}

export function useSearchOrganizations(query: string, enabled: boolean = true) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.searchOrganizations.queryOptions({ query }),
    enabled: enabled && query.length >= 1,
    refetchOnWindowFocus: false,
  });
}
