import { useMemo } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import type { BreakdownDimension } from '@/routers/usage-analytics-schemas';
import type { CostSource, Dimension, Granularity, MetricKey, PeriodOption } from './types';
import type { DateRange } from './date-range';

export { periodToDateRange, type DateRange } from './date-range';

const USAGE_STALE_TIME_MS = 5 * 60 * 1000;

/**
 * The usage dashboard fires many independent usageAnalytics queries at once.
 * Keeping each query in its own request avoids bundling them into one serverless
 * invocation that executes all of them concurrently against the shared read DB
 * pool.
 */
const USAGE_QUERY_TRPC_OPTIONS = {
  trpc: { context: { skipBatch: true } },
};

type UsageQueryErrorData = {
  data?: { code?: string; httpStatus?: number; stepUp?: unknown };
  meta?: { response?: { status?: unknown } | null } | null;
};

function usageQueryErrorData(error: unknown): UsageQueryErrorData['data'] {
  if (typeof error !== 'object' || error === null || !('data' in error)) return undefined;
  const data = (error as UsageQueryErrorData).data;
  return typeof data === 'object' && data !== null ? data : undefined;
}

function usageQueryResponseStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const response = (error as UsageQueryErrorData).meta?.response;
  if (typeof response !== 'object' || response === null) return undefined;
  const status = response.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

function isTransientUsageHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function usageQueryHttpStatus(
  error: unknown,
  data: UsageQueryErrorData['data']
): number | undefined {
  const dataStatus = data?.httpStatus;
  if (typeof dataStatus === 'number' && Number.isFinite(dataStatus)) return dataStatus;
  return usageQueryResponseStatus(error);
}

const RETRYABLE_USAGE_ERROR_CODES = new Set([
  'INTERNAL_SERVER_ERROR',
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
]);

const NON_RETRYABLE_USAGE_ERROR_CODES = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'BAD_REQUEST',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
]);

/**
 * Retry transient usage query failures (a bounded 2 retries) so a momentary
 * read-pool contention blip recovers without showing the error state, while
 * auth, validation, and step-up failures fail fast.
 */
export function shouldRetryUsageQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  const data = usageQueryErrorData(error);
  if (data?.stepUp != null) return false;
  const code = data?.code;
  if (code !== undefined) {
    if (NON_RETRYABLE_USAGE_ERROR_CODES.has(code)) return false;
    if (RETRYABLE_USAGE_ERROR_CODES.has(code)) return true;
    // Unknown explicit error codes are not known to be transient.
    const status = usageQueryHttpStatus(error, data);
    return status !== undefined && isTransientUsageHttpStatus(status);
  }
  const status = usageQueryHttpStatus(error, data);
  if (status !== undefined) return isTransientUsageHttpStatus(status);
  // No structured tRPC error data or HTTP response status means a transport/network failure.
  return true;
}

/** The window of available usage history, which the server clamps every query to. */
export type UsageCoverage = DateRange;

/**
 * Whether a window starts before available usage history does, so part of it
 * is not shown. With no history at all, every window does.
 */
export function rangeStartsBeforeCoverage(
  range: DateRange,
  coverage: UsageCoverage | null
): boolean {
  if (!coverage) return true;
  return Date.parse(range.startDate) < Date.parse(coverage.startDate);
}

export type UsageCoverageState = {
  coverage: UsageCoverage | null;
  /** The scope existed before coverage starts, so earlier usage is likely not built yet. */
  historyIncomplete: boolean;
};

/**
 * Available usage history for the dashboard's scope: the caller's account, one
 * organization, or the "All Organizations" aggregate.
 */
export function useUsageCoverage(scope: {
  organizationId: string | null;
  organizationIds: string[] | null;
  enabled?: boolean;
}) {
  const trpc = useTRPC();
  const organizationIds =
    scope.organizationIds && scope.organizationIds.length > 0 ? scope.organizationIds : undefined;
  return useQuery({
    ...trpc.usageAnalytics.getCoverage.queryOptions(
      organizationIds
        ? { organizationIds }
        : scope.organizationId
          ? { organizationId: scope.organizationId }
          : undefined,
      USAGE_QUERY_TRPC_OPTIONS
    ),
    enabled: scope.enabled ?? true,
    retry: shouldRetryUsageQuery,
    // The coverage start only moves as the backfill grows, and its end is the current hour.
    staleTime: USAGE_STALE_TIME_MS,
    select: (data): UsageCoverageState => ({
      coverage:
        data.startDate && data.endDate
          ? { startDate: data.startDate, endDate: data.endDate }
          : null,
      historyIncomplete: data.historyIncomplete,
    }),
  });
}

/**
 * Default granularity for the given period. Used to initialize the granularity
 * selector when the period changes.
 */
export function defaultGranularityForPeriod(period: PeriodOption): Granularity {
  switch (period) {
    case 'today':
    case 'yesterday':
    case '7d':
      return 'hour';
    case '30d':
      return 'day';
    case '1y':
      return 'month';
  }
}

/**
 * Available granularity choices for the given period.
 * - today / yesterday / past week → hourly or daily
 * - past month / past year → daily, weekly, or monthly
 */
export function granularityOptionsForPeriod(period: PeriodOption): Granularity[] {
  switch (period) {
    case 'today':
    case 'yesterday':
    case '7d':
      return ['hour', 'day'];
    case '30d':
    case '1y':
      return ['day', 'week', 'month'];
  }
}

export type UsageFilters = {
  features: string[];
  excludedFeatures: string[];
  models: string[];
  excludedModels: string[];
  modes: string[];
  excludedModes: string[];
  userIds: string[];
  excludedUserIds: string[];
  providers: string[];
  excludedProviders: string[];
  projects: string[];
  excludedProjects: string[];
};

export const EMPTY_FILTERS: UsageFilters = {
  features: [],
  excludedFeatures: [],
  models: [],
  excludedModels: [],
  modes: [],
  excludedModes: [],
  userIds: [],
  excludedUserIds: [],
  providers: [],
  excludedProviders: [],
  projects: [],
  excludedProjects: [],
};

export type PersonalScope = 'personal-only' | 'include-orgs';

export type ViewAs = 'self' | 'org-wide';

type CommonArgs = {
  organizationId: string | null;
  /**
   * Multi-org aggregate ("All Organizations"). When set and non-empty, the
   * server aggregates org-wide usage across these orgs and ignores
   * `organizationId` / `viewAs`.
   */
  organizationIds?: string[] | null;
  dateRange: DateRange;
  granularity: Granularity;
  costSource: CostSource;
  filters: UsageFilters;
  /** Personal-context narrowing; ignored when `organizationId` is set. */
  personalScope?: PersonalScope;
  /**
   * Accept totals that leave out history not built yet. Only for views that
   * say so themselves, such as the dashboard's backfill notice; without it a
   * range starting before built history fails instead of looking complete.
   */
  allowPartialHistory?: boolean;
  /** Org-scope narrowing; ignored when `organizationId` is not set. */
  viewAs?: ViewAs;
};

function pickFiltersInput(filters: UsageFilters) {
  const nonEmpty = (arr: string[]) => (arr.length > 0 ? arr : undefined);
  return {
    features: nonEmpty(filters.features),
    models: nonEmpty(filters.models),
    modes: nonEmpty(filters.modes),
    providers: nonEmpty(filters.providers),
    projects: nonEmpty(filters.projects),
    userIds: nonEmpty(filters.userIds),
    excludedFeatures: nonEmpty(filters.excludedFeatures),
    excludedModels: nonEmpty(filters.excludedModels),
    excludedModes: nonEmpty(filters.excludedModes),
    excludedProviders: nonEmpty(filters.excludedProviders),
    excludedProjects: nonEmpty(filters.excludedProjects),
    excludedUserIds: nonEmpty(filters.excludedUserIds),
  };
}

function commonFilters(args: CommonArgs) {
  const organizationIds =
    args.organizationIds && args.organizationIds.length > 0 ? args.organizationIds : undefined;
  return {
    startDate: args.dateRange.startDate,
    endDate: args.dateRange.endDate,
    granularity: args.granularity,
    costSource: args.costSource,
    // In multi-org aggregate mode the server keys off `organizationIds`; don't
    // also send a single `organizationId` (they are mutually exclusive).
    organizationId: organizationIds ? undefined : (args.organizationId ?? undefined),
    organizationIds,
    personalScope: args.personalScope ?? 'personal-only',
    viewAs: args.viewAs ?? 'self',
    allowPartialHistory: args.allowPartialHistory,
    ...pickFiltersInput(args.filters),
  };
}

export function useUsageSummary(args: CommonArgs & { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.usageAnalytics.getSummary.queryOptions(commonFilters(args), USAGE_QUERY_TRPC_OPTIONS),
    enabled: args.enabled ?? true,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useUsageTimeseries(
  args: CommonArgs & {
    metric: MetricKey;
    splitBy?: Dimension;
    enabled?: boolean;
  }
) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.usageAnalytics.getTimeseries.queryOptions(
      {
        ...commonFilters(args),
        metric: args.metric,
        splitBy: args.splitBy,
      },
      USAGE_QUERY_TRPC_OPTIONS
    ),
    enabled: args.enabled ?? true,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useUsageBreakdown(
  args: CommonArgs & {
    dimension: BreakdownDimension;
    metric: 'cost' | 'requests' | 'tokens';
    limit?: number;
    enabled?: boolean;
  }
) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.usageAnalytics.getBreakdown.queryOptions(
      {
        ...commonFilters(args),
        dimension: args.dimension,
        metric: args.metric,
        limit: args.limit ?? 15,
      },
      USAGE_QUERY_TRPC_OPTIONS
    ),
    enabled: args.enabled ?? true,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useUsageTable(
  args: CommonArgs & {
    groupBy: Dimension[];
    limit?: number;
    enabled?: boolean;
  }
) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.usageAnalytics.getTable.queryOptions(
      {
        ...commonFilters(args),
        groupBy: args.groupBy,
        limit: args.limit ?? 1000,
      },
      USAGE_QUERY_TRPC_OPTIONS
    ),
    enabled: args.enabled ?? true,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useBenchmarkCharges(args: CommonArgs & { enabled?: boolean }) {
  const trpc = useTRPC();
  // Every sidebar filter applies, including the project filter. A project
  // filter that names a real workspace therefore leaves this view empty
  // instead of showing pools that the filter excluded.
  return useQuery({
    ...trpc.usageAnalytics.getBenchmarkCharges.queryOptions(
      commonFilters(args),
      USAGE_QUERY_TRPC_OPTIONS
    ),
    enabled: args.enabled ?? true,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useResolveOrgUsers(organizationIds: string[], userIds: string[]) {
  const trpc = useTRPC();
  const dedupedIds = useMemo(() => Array.from(new Set(userIds)).sort(), [userIds]);
  const dedupedOrgIds = useMemo(
    () => Array.from(new Set(organizationIds)).sort(),
    [organizationIds]
  );
  // Pass the real input only when we have a legitimate org scope and a
  // non-empty id list. Using `skipToken` (instead of a placeholder UUID +
  // `enabled: false`) guarantees the server never receives a sentinel id
  // even if future call sites drop the `enabled` gate.
  return useQuery({
    ...trpc.usageAnalytics.resolveOrgUsers.queryOptions(
      dedupedOrgIds.length > 0 && dedupedIds.length > 0
        ? { organizationIds: dedupedOrgIds, userIds: dedupedIds }
        : skipToken,
      USAGE_QUERY_TRPC_OPTIONS
    ),
    retry: shouldRetryUsageQuery,
  });
}
