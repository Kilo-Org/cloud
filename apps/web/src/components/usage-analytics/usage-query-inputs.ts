import { DIMENSION_FILTER_FIELDS } from '@/routers/usage-analytics-schemas';
import type { DateRange } from './date-range';
import {
  USAGE_DIMENSIONS,
  type AccountFilter,
  type CostSource,
  type Dimension,
  type FilterDirection,
  type Granularity,
  type MetricKey,
} from './types';

export type UsageFilterKey = {
  [D in Dimension]:
    | (typeof DIMENSION_FILTER_FIELDS)[D]['include']
    | (typeof DIMENSION_FILTER_FIELDS)[D]['exclude'];
}[Dimension];

export type UsageFilters = { [K in UsageFilterKey]: string[] };

export const EMPTY_FILTERS: UsageFilters = Object.fromEntries(
  USAGE_DIMENSIONS.flatMap((dimension): [UsageFilterKey, string[]][] => {
    const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
    return [
      [include, []],
      [exclude, []],
    ];
  })
) as UsageFilters;

/** The filter key a dimension and direction read or write. */
export function filterKeyForDimension(
  dimension: Dimension,
  direction: FilterDirection
): UsageFilterKey {
  const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
  return direction === 'include' ? include : exclude;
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

/** Rows the detailed table shows. */
export const USAGE_TABLE_DISPLAY_ROWS = 500;

/** The most rows one table request can return, which is what a CSV export asks for. */
export const USAGE_TABLE_EXPORT_ROWS = 10_000;

/** Row limits the dashboard requests from each breakdown and the table. */
export const USAGE_BREAKDOWN_LIMITS = {
  feature: 20,
  model: 10,
  project: 10,
  user: 10,
  // One more than shown, to tell whether there are more rows.
  table: USAGE_TABLE_DISPLAY_ROWS + 1,
} as const;

/** The API's account type for a filter; undefined when it covers all accounts. */
export function accountTypeOf(filter: AccountFilter | undefined) {
  return filter === undefined || filter === 'all' ? undefined : filter;
}

/** The non-empty filter lists in the shape the usageAnalytics inputs accept. */
export function pickFiltersInput(filters: UsageFilters) {
  const nonEmpty = (arr: string[]) => (arr.length > 0 ? arr : undefined);
  return Object.fromEntries(
    USAGE_DIMENSIONS.flatMap((dimension): [UsageFilterKey, string[] | undefined][] => {
      const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
      return [
        [include, nonEmpty(filters[include])],
        [exclude, nonEmpty(filters[exclude])],
      ];
    })
  ) as { [K in UsageFilterKey]?: string[] };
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
    summary: common,
    timeseries: { ...common, metric: args.chartMetric, splitBy },
    featureBreakdown: {
      ...common,
      dimension: 'feature' as const,
      metric: 'cost' as const,
      limit: USAGE_BREAKDOWN_LIMITS.feature,
    },
    modelBreakdown: {
      ...common,
      dimension: 'model' as const,
      metric: 'cost' as const,
      limit: USAGE_BREAKDOWN_LIMITS.model,
    },
    projectBreakdown: {
      ...common,
      dimension: 'project' as const,
      metric: 'cost' as const,
      limit: USAGE_BREAKDOWN_LIMITS.project,
    },
    table: { ...common, groupBy: tableGroupBy, limit: USAGE_BREAKDOWN_LIMITS.table },
  };
}
