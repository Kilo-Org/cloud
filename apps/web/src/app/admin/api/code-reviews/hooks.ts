'use client';

import { useTRPC } from '@/lib/trpc/utils';
import { useQuery } from '@tanstack/react-query';
import type {
  CodeReviewOwnershipType,
  CodeReviewRetryAccountingMode,
} from '@/lib/code-reviews/admin-contracts';

export type ScopeFilterParams = {
  userId?: string;
  organizationId?: string;
  ownershipType?: CodeReviewOwnershipType;
};

export type FilterParams = ScopeFilterParams & {
  /** Inclusive ISO datetime lower bound for telemetry queries. */
  startDate: string;
  /** Exclusive ISO datetime upper bound for telemetry queries. */
  endDate: string;
  retryAccountingMode?: CodeReviewRetryAccountingMode;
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

export function useCodeReviewOverviewStats(params: FilterParams) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.getOverviewStats.queryOptions(params),
    enabled: Boolean(params.startDate && params.endDate),
    refetchOnWindowFocus: false,
  });
}

export function useCodeReviewDailyStats(params: FilterParams) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.getDailyStats.queryOptions(params),
    enabled: Boolean(params.startDate && params.endDate),
    refetchOnWindowFocus: false,
  });
}

export function useCodeReviewPerformanceStats(params: FilterParams) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.getPerformanceStats.queryOptions(params),
    enabled: Boolean(params.startDate && params.endDate),
    refetchOnWindowFocus: false,
  });
}

export function useCodeReviewWaitTimeStats(params: FilterParams) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.getWaitTimeStats.queryOptions(params),
    enabled: Boolean(params.startDate && params.endDate),
    refetchOnWindowFocus: false,
  });
}

export function useCodeReviewCancellationAnalysis(params: FilterParams) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.getCancellationAnalysis.queryOptions(params),
    enabled: Boolean(params.startDate && params.endDate),
    refetchOnWindowFocus: false,
  });
}

export function useCodeReviewErrorAnalysis(params: FilterParams) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.getErrorAnalysis.queryOptions(params),
    enabled: Boolean(params.startDate && params.endDate),
    refetchOnWindowFocus: false,
  });
}

export function useCodeReviewUserSegmentation(params: FilterParams) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.codeReviews.getUserSegmentation.queryOptions(params),
    enabled: Boolean(params.startDate && params.endDate),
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
