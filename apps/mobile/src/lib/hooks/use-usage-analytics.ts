/* eslint-disable max-lines -- the hook owns the dashboard, trend, table and filter query contracts */
import { useQuery } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { type UsageMetric } from '@/components/usage/usage-format';
import {
  buildUsageTrendSeries,
  type UsageTimeseries,
  type UsageTrendSeries,
} from '@/components/usage/usage-trend';
import {
  toUsageAnalyticsFilterInput,
  type UsageDimension,
  type UsageFilters,
} from '@/components/usage/usage-filters';
import { USAGE_TABLE_ROW_LIMIT } from '@/components/usage/usage-table';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

import {
  clampWindowToCoverage,
  defaultGranularityForPeriod,
  endOfUtcDay,
  isSameUtcDay,
  type UsageCostSource,
  type UsageGranularity,
  type UsageRange,
  usageRangeWindow,
  type UsageWindow,
} from './usage-window';

/** The summary/breakdown table output and row types. */
export type UsageTable = inferRouterOutputs<MobileRouter>['usageAnalytics']['getTable'];
export type UsageTableRow = UsageTable['rows'][number];

/** The grouping dimension for the trend chart, or `none` for an ungrouped series. */
export type UsageSplitBy = UsageDimension | 'none';

type UsageTrendOptions = {
  granularity?: UsageGranularity;
  costSource?: UsageCostSource;
  splitBy?: UsageSplitBy;
};

export type { UsageCostSource, UsageGranularity, UsageMetric };

const COVERAGE_STALE_MS = 5 * 60 * 1000;

const EMPTY_SUGGESTION_KEYS: readonly string[] = [];
const EMPTY_FILTER_INPUT: ReturnType<typeof toUsageAnalyticsFilterInput> = {};

/**
 * Which usage the screen reads. A personal scope is the caller's own usage with
 * no organization behind it; an organization scope is either the whole
 * organization (roles the server accepts as org-wide readers) or the caller's
 * own usage inside it.
 */
export type UsageScope =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string; orgWide: boolean };

function usageTableGrouping(
  groupBy: UsageDimension | 'none' | readonly UsageDimension[]
): UsageDimension | null {
  if (Array.isArray(groupBy)) {
    return groupBy[0] ?? null;
  }
  if (groupBy === 'none') {
    return null;
  }
  // SAFETY: the array and none branches above leave only one UsageDimension.
  return groupBy as UsageDimension;
}

function scopeFilters(scope: UsageScope, window: UsageWindow) {
  // The screen flags missing history itself (`historyPartial`).
  const base = { ...window, allowPartialHistory: true };
  if (scope.kind === 'personal') {
    return base;
  }
  return {
    ...base,
    organizationId: scope.organizationId,
    viewAs: scope.orgWide ? ('org-wide' as const) : ('self' as const),
  };
}

type DashboardWidgetFailure = { code: string; message: string };

/**
 * Wrap a per-widget failure from the consolidated dashboard response in the
 * tRPC client error envelope the usage error selector reads.
 */
function dashboardWidgetError(failure: DashboardWidgetFailure | undefined) {
  if (failure === undefined) {
    return null;
  }
  return { data: { code: failure.code, message: failure.message } };
}

function coverageHistoryPartial(
  window: UsageWindow,
  coverage: { startDate: string | null; historyIncomplete: boolean } | undefined
): boolean {
  return (
    coverage !== undefined &&
    coverage.historyIncomplete &&
    (coverage.startDate === null || window.startDate < coverage.startDate)
  );
}

/**
 * The current time, refreshed when the UTC day rolls over and when the app
 * comes back to the foreground. The analytics window ends at the next whole UTC
 * hour, so a remount within the same hour shares one cached query key.
 *
 * Both edges only move it on a new UTC day: the window is memoized on this
 * value, so a resume that kept the same day would rebuild it, change its
 * `endDate`, and hand all queries keys with no cache.
 */
export function useUsageNow(): Date {
  const { isActive } = useAppLifecycle();
  const [now, setNow] = useState(() => new Date());

  const moveToCurrentDay = useCallback(() => {
    setNow(previous => (isSameUtcDay(previous, new Date()) ? previous : new Date()));
  }, []);

  // A resume can cross the day boundary while the midnight timer was suspended.
  useEffect(() => {
    if (isActive) {
      moveToCurrentDay();
    }
  }, [isActive, moveToCurrentDay]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;

    const scheduleNextMidnight = () => {
      const current = new Date();
      const nextMidnight = new Date(endOfUtcDay(current).getTime() + 1);
      timer = setTimeout(
        () => {
          moveToCurrentDay();
          scheduleNextMidnight();
        },
        nextMidnight.getTime() - current.getTime() + 1_000
      );
    };

    scheduleNextMidnight();

    return () => {
      clearTimeout(timer);
    };
  }, [moveToCurrentDay]);

  return now;
}

function useUsageFiltersContext(
  scope: UsageScope,
  range: UsageRange,
  activeFilters?: UsageFilters
) {
  const now = useUsageNow();
  // The window is memoized on the range and the moment it was measured: a
  // window rebuilt on every render would change the query key and refetch
  // without end, while a window pinned at mount would keep yesterday as its end.
  const window = useMemo(() => usageRangeWindow(range, now), [range, now]);
  const filters = useMemo(() => {
    const filterInput =
      activeFilters === undefined ? EMPTY_FILTER_INPUT : toUsageAnalyticsFilterInput(activeFilters);
    return { ...scopeFilters(scope, window), ...filterInput };
  }, [scope, window, activeFilters]);
  return { window, filters };
}

function useUsageCoverage(scope: UsageScope, window: UsageWindow, enabled = true) {
  const trpc = useTRPC();
  // The built history is shorter than the longest range. Without it the
  // screen cannot tell a day with no usage from a day that was never built.
  const coverage = useQuery({
    ...trpc.usageAnalytics.getCoverage.queryOptions(
      scope.kind === 'personal' ? undefined : { organizationId: scope.organizationId }
    ),
    ...SETTLE_WHILE_OFFLINE,
    staleTime: COVERAGE_STALE_MS,
    enabled,
  });
  // A coverage read that has not answered, or failed, is unknown: the series
  // keeps only its observed range and no notice shows, as before coverage existed.
  const coverageStart = coverage.data?.startDate ?? null;
  const coverageWindow = useMemo<UsageWindow | null | undefined>(() => {
    if (coverage.data === undefined) {
      return undefined;
    }
    if (coverage.data.startDate === null || coverage.data.endDate === null) {
      return null;
    }
    return { startDate: coverage.data.startDate, endDate: coverage.data.endDate };
  }, [coverage.data]);
  const coveredWindow =
    coverage.data === undefined ? window : clampWindowToCoverage(window, coverageStart);
  const historyPartial = coverageHistoryPartial(window, coverage.data);
  return { coverage, coverageStart, coverageWindow, coveredWindow, historyPartial };
}

/**
 * One request set behind the usage screen: totals and breakdowns, the trend
 * series for the selected metric/granularity/grouping, and available history.
 *
 * The consolidated dashboard carries no metric or grouping, and the trend is
 * its own `getTimeseries` read, so changing the chart metric or grouping does
 * not invalidate the totals and breakdown panels.
 */
// eslint-disable-next-line max-params -- the selector arguments preserve the existing call contract and append chart controls
export function useUsageAnalytics(
  scope: UsageScope,
  range: UsageRange,
  metric: UsageMetric,
  activeFilters?: UsageFilters,
  enabled = true,
  granularity: UsageGranularity | UsageTrendOptions = defaultGranularityForPeriod(range),
  costSource: UsageCostSource = 'cost',
  splitBy: UsageSplitBy = 'none'
) {
  const trpc = useTRPC();
  const { window, filters } = useUsageFiltersContext(scope, range, activeFilters);
  const options: UsageTrendOptions =
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- accepts both the positional selector contract and an options object
    typeof granularity === 'object' ? granularity : { granularity, costSource, splitBy };
  const effectiveGranularity = options.granularity ?? defaultGranularityForPeriod(range);
  const effectiveCostSource = options.costSource ?? 'cost';
  const effectiveSplitBy = options.splitBy ?? 'none';
  const dashboardInput = useMemo(
    () => ({
      ...filters,
      granularity: effectiveGranularity,
      costSource: effectiveCostSource,
      modelLimit: 10,
      featureLimit: 20,
      includeProjectBreakdown: false,
      includeBenchmarkCharges: false,
    }),
    [filters, effectiveGranularity, effectiveCostSource]
  );

  const dashboard = useQuery({
    ...trpc.usageAnalytics.getDashboard.queryOptions(dashboardInput),
    ...SETTLE_WHILE_OFFLINE,
    enabled,
  });

  const timeseriesInput = useMemo(() => {
    const base = {
      ...filters,
      granularity: effectiveGranularity,
      costSource: effectiveCostSource,
      metric,
    };
    return effectiveSplitBy === 'none' ? base : { ...base, splitBy: effectiveSplitBy };
  }, [filters, effectiveGranularity, effectiveCostSource, metric, effectiveSplitBy]);
  const timeseriesQuery = useQuery({
    ...trpc.usageAnalytics.getTimeseries.queryOptions(timeseriesInput),
    ...SETTLE_WHILE_OFFLINE,
    enabled,
  });

  const { coverage, coverageStart, coverageWindow, historyPartial } = useUsageCoverage(
    scope,
    window,
    enabled
  );
  const queries = [dashboard, timeseriesQuery, coverage];
  const data = dashboard.data;
  const errors = data?.errors;
  // A widget that failed carries empty placeholder data in the consolidated
  // response; surface it as absent so each section shows its own error state.
  const summary = errors?.summary === undefined ? data?.summary : undefined;
  const timeseriesData: UsageTimeseries | undefined = timeseriesQuery.data;
  const trend: UsageTrendSeries = useMemo(
    () => buildUsageTrendSeries(timeseriesData, metric, window, coverageWindow),
    [timeseriesData, metric, window, coverageWindow]
  );
  const models = errors?.modelBreakdown === undefined ? data?.modelBreakdown.breakdown : undefined;
  const features =
    errors?.featureBreakdown === undefined ? data?.featureBreakdown.breakdown : undefined;

  return {
    summary,
    timeseries: timeseriesData,
    trend,
    points: timeseriesData === undefined ? undefined : trend.chartData,
    window,
    coverage: coverageWindow,
    effectiveGranularity: timeseriesData?.effectiveGranularity,
    coverageStart,
    historyPartial,
    models,
    features,
    summaryError: dashboard.error ?? dashboardWidgetError(errors?.summary) ?? null,
    seriesError: timeseriesQuery.error ?? null,
    breakdownError:
      dashboard.error ??
      dashboardWidgetError(errors?.modelBreakdown ?? errors?.featureBreakdown) ??
      null,
    isTrendLoading: enabled && timeseriesQuery.isPending,
    isFetching: queries.some(query => query.isFetching),
    refetch: () => {
      for (const query of queries) {
        void query.refetch();
      }
    },
  };
}

/**
 * The detailed breakdown table for one scope and window. Personal reads the
 * caller's own usage; an organization scope sends its organization and the
 * role's viewAs, and the active dimension filters ride the same request.
 */
// eslint-disable-next-line max-params -- the scope, range, grouping and optional active filters are independent query inputs
export function useUsageTable(
  scope: UsageScope,
  range: UsageRange,
  groupBy: UsageDimension | 'none' | readonly UsageDimension[],
  activeFilters?: UsageFilters
) {
  const trpc = useTRPC();
  const { window, filters } = useUsageFiltersContext(scope, range, activeFilters);
  const dimension = usageTableGrouping(groupBy);
  const grouping = useMemo(() => (dimension === null ? [] : [dimension]), [dimension]);
  const query = useQuery({
    ...trpc.usageAnalytics.getTable.queryOptions({
      ...filters,
      granularity: 'day',
      groupBy: grouping,
      limit: USAGE_TABLE_ROW_LIMIT,
    }),
    ...SETTLE_WHILE_OFFLINE,
  });
  const { coverage, coverageStart, historyPartial } = useUsageCoverage(scope, window);
  const rows = query.data?.rows;
  return {
    data: query.data,
    rows,
    error: query.error,
    isFetching: query.isFetching || coverage.isFetching,
    coverageStart,
    historyPartial,
    truncated: rows !== undefined && rows.length >= USAGE_TABLE_ROW_LIMIT,
    refetch: () => {
      void query.refetch();
      void coverage.refetch();
    },
  };
}

/**
 * Suggestion values for one filter dimension, ranked by cost. The query runs
 * only while the filter sheet is open and deliberately leaves the active
 * dimension filters off the input so sibling values remain selectable.
 */
// eslint-disable-next-line max-params -- the scope, range, dimension and enabled flag are independent query inputs
export function useUsageFilterSuggestions(
  scope: UsageScope,
  range: UsageRange,
  dimension: UsageDimension,
  enabled: boolean
) {
  const trpc = useTRPC();
  const { filters } = useUsageFiltersContext(scope, range);
  const query = useQuery({
    ...trpc.usageAnalytics.getBreakdown.queryOptions({
      ...filters,
      granularity: 'day',
      dimension,
      metric: 'cost',
      limit: 100,
    }),
    ...SETTLE_WHILE_OFFLINE,
    enabled,
  });
  const breakdown = query.data?.breakdown;
  const keys = useMemo(
    () => breakdown?.filter(row => row.key.length > 0).map(row => row.key) ?? EMPTY_SUGGESTION_KEYS,
    [breakdown]
  );
  return {
    keys,
    isLoading: query.isPending,
    isFetching: query.isFetching,
    error: query.error ?? null,
    refetch: () => {
      void query.refetch();
    },
  };
}
