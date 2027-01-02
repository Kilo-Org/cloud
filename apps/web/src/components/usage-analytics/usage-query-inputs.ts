import {
  createEmptyUsageFilters,
  pickUsageFiltersInput,
  usageFilterKeyFor,
  type UsageFilterKey,
  type UsageFilters,
} from '@kilocode/app-shared/utils';
import type { DataTag, QueryClient, QueryFunction } from '@tanstack/react-query';

import {
  DEFAULT_DASHBOARD_BREAKDOWN_LIMITS,
  MAX_TABLE_LIMIT,
} from '@/routers/usage-analytics-schemas';
import type { DateRange } from './date-range';
import {
  type AccountFilter,
  type CostSource,
  type Dimension,
  type FilterDirection,
  type Granularity,
  type MetricKey,
} from './types';

export type { UsageFilterKey, UsageFilters };

export const EMPTY_FILTERS: UsageFilters = createEmptyUsageFilters();

export const USAGE_ANALYTICS_QUERY_KEY = [['usageAnalytics']] as const;
export const SUB_ORGANIZATION_USAGE_QUERY_KEY = [
  ['organizations', 'subOrganizations', 'usage'],
] as const;

/** Adds the signed-in viewer to a usage query key while keeping its tRPC prefix intact. */
export function withUsageViewerKey<const TKey extends readonly unknown[]>(
  queryKey: TKey,
  viewerKey: string | null | undefined
): readonly [...TKey, string] {
  return [...queryKey, viewerKey ?? 'signed-out'];
}

type ViewerScopedQueryKey<TOptions extends { queryKey: readonly unknown[] }> = DataTag<
  readonly [...TOptions['queryKey'], string],
  TOptions['queryKey'] extends DataTag<unknown, infer TValue, unknown> ? TValue : unknown,
  TOptions['queryKey'] extends DataTag<unknown, unknown, infer TError> ? TError : Error
>;

type ViewerScopedQueryFn<TQueryFn, TKey extends readonly unknown[]> =
  TQueryFn extends QueryFunction<infer TData, never, infer TPageParam>
    ? QueryFunction<TData, TKey, TPageParam>
    : TQueryFn;

type ViewerScopedQueryOptions<TOptions extends { queryKey: readonly unknown[] }> = {
  queryKey: ViewerScopedQueryKey<TOptions>;
} & ('queryFn' extends keyof TOptions
  ? {
      queryFn: ViewerScopedQueryFn<TOptions['queryFn'], ViewerScopedQueryKey<TOptions>>;
    }
  : {}) &
  ('trpc' extends keyof TOptions ? Pick<TOptions, 'trpc'> : {}) &
  ('retryDelay' extends keyof TOptions ? Pick<TOptions, 'retryDelay'> : {});

/**
 * Re-keys tRPC query options with the viewer scope. tRPC's query function uses
 * the key it was created with, so overriding the cache key does not change the
 * request it sends.
 */
export function withUsageViewerQueryOptions<TOptions extends { queryKey: readonly unknown[] }>(
  options: TOptions,
  viewerKey: string | null | undefined
): ViewerScopedQueryOptions<TOptions> {
  return {
    ...options,
    queryKey: withUsageViewerKey(options.queryKey, viewerKey),
  } as unknown as ViewerScopedQueryOptions<TOptions>;
}

export function clearUsageAnalyticsQueries(
  queryClient: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>
): void {
  for (const queryKey of [USAGE_ANALYTICS_QUERY_KEY, SUB_ORGANIZATION_USAGE_QUERY_KEY]) {
    void queryClient.cancelQueries({ queryKey });
    queryClient.removeQueries({ queryKey });
  }
}

/** The filter key a dimension and direction read or write. */
export function filterKeyForDimension(
  dimension: Dimension,
  direction: FilterDirection
): UsageFilterKey {
  return usageFilterKeyFor(dimension, direction);
}

export type PersonalScope = 'personal-only' | 'include-orgs';

export type ViewAs = 'self' | 'org-wide';

export type UsageQueryCommonArgs = {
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
  /** Narrows organization-wide usage to people or bots. */
  accountFilter?: AccountFilter;
};

/** Rows the detailed table shows before the user asks to expand it. */
export const USAGE_TABLE_INITIAL_ROWS = 100;

/** Rows the expanded detailed table can show. */
export const USAGE_TABLE_DISPLAY_ROWS = 500;

/** The most rows one table request can return, which is what a CSV export asks for. */
export const USAGE_TABLE_EXPORT_ROWS = MAX_TABLE_LIMIT;

/** Row limits the dashboard requests from each breakdown and the table. */
export const USAGE_BREAKDOWN_LIMITS = {
  ...DEFAULT_DASHBOARD_BREAKDOWN_LIMITS,
  // One more than shown, to tell whether there are more rows.
  table: USAGE_TABLE_INITIAL_ROWS + 1,
} as const;

/** The API's account type for a filter; undefined when it covers all accounts. */
export function accountTypeOf(filter: AccountFilter | undefined) {
  return filter === undefined || filter === 'all' ? undefined : filter;
}

/** The non-empty filter lists in the shape the usageAnalytics inputs accept. */
export function pickFiltersInput(filters: UsageFilters) {
  return pickUsageFiltersInput(filters);
}

/**
 * Builds the shared usageAnalytics procedure input. Kept free of React and
 * tRPC client imports so the server page prefetch and the client hooks produce
 * byte-identical query keys.
 */
export function commonFilters(args: UsageQueryCommonArgs) {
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
    accountType: accountTypeOf(args.accountFilter),
    allowPartialHistory: args.allowPartialHistory,
    ...pickFiltersInput(args.filters),
  };
}

export type PersonalUsageQueryInputArgs = {
  dateRange: DateRange;
  granularity: Granularity;
  costSource: CostSource;
  filters: UsageFilters;
  chartMetric: MetricKey;
  groupBy: Dimension | 'none';
  personalScope: PersonalScope;
};

/**
 * Inputs the personal usage dashboard requests on its first render. Mirrors
 * the query args in `UsageAnalyticsDashboard` so the server prefetch hydrates
 * the exact keys those hooks read.
 */
export function personalUsageQueryInputs(args: PersonalUsageQueryInputArgs) {
  const common = commonFilters({
    organizationId: null,
    organizationIds: null,
    dateRange: args.dateRange,
    granularity: args.granularity,
    costSource: args.costSource,
    filters: args.filters,
    personalScope: args.personalScope,
    viewAs: 'self',
    allowPartialHistory: true,
  });
  const splitBy = args.groupBy === 'none' ? undefined : args.groupBy;
  const tableGroupBy = args.groupBy === 'none' ? [] : [args.groupBy];
  return {
    dashboard: {
      ...common,
      metric: args.chartMetric,
      splitBy,
      tableGroupBy,
      tableLimit: USAGE_BREAKDOWN_LIMITS.table,
      includeUserBreakdown: false,
      featureLimit: USAGE_BREAKDOWN_LIMITS.feature,
      modelLimit: USAGE_BREAKDOWN_LIMITS.model,
      projectLimit: USAGE_BREAKDOWN_LIMITS.project,
      userLimit: USAGE_BREAKDOWN_LIMITS.user,
    },
  };
}
