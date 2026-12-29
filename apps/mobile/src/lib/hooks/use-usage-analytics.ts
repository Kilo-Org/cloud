/* eslint-disable max-lines -- the usage hook owns dashboard, coverage, timeseries and filter-suggestion reads. */
import { useQuery } from '@tanstack/react-query';
import {
  type inferRouterInputs,
  type inferRouterOutputs,
  type MobileRouter,
} from '@kilocode/trpc/mobile';
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  toUsageAnalyticsFilterInput,
  type UsageDimension,
  type UsageFilters,
} from '@/components/usage/usage-filters';
import {
  scopeIncludesUserDimension,
  type UsageScope,
  usageScopeCoverageInput,
  usageScopeQueryInput,
} from '@/components/usage/usage-scope';
import { USAGE_TABLE_ROW_LIMIT } from '@/components/usage/usage-table';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

import {
  clampWindowToCoverage,
  endOfUtcDay,
  fillDailySeries,
  isSameUtcDay,
  type UsagePeriodOrRange,
  usagePeriodWindow,
  type UsageRange,
  usageRangeWindow,
  type UsageWindow,
} from './usage-window';

/** The table rows the detailed breakdown reads for one scope and window. */
export type UsageTable = inferRouterOutputs<MobileRouter>['usageAnalytics']['getTable'];
export type UsageTableRow = UsageTable['rows'][number];

type UsageTimeseriesInput = inferRouterInputs<MobileRouter>['usageAnalytics']['getTimeseries'];

/** The twelve trend measures, derived from the procedure input so they cannot drift. */
export type UsageMetric = UsageTimeseriesInput['metric'];
export type UsageGranularity = UsageTimeseriesInput['granularity'];
export type UsageCostSource = NonNullable<UsageTimeseriesInput['costSource']>;
export type UsageTimeseries = inferRouterOutputs<MobileRouter>['usageAnalytics']['getTimeseries'];

type UsageAnalyticsOptions = {
  granularity?: UsageGranularity;
  costSource?: UsageCostSource;
  splitBy?: UsageDimension | 'none';
};

const COVERAGE_STALE_MS = 5 * 60 * 1000;

const EMPTY_SUGGESTION_KEYS: readonly string[] = [];
const EMPTY_FILTER_INPUT: ReturnType<typeof toUsageAnalyticsFilterInput> = {};

/**
 * Which usage the screen reads: personal usage (optionally including
 * organizations), one organization (whole-org or self), or the all-organizations
 * aggregate. The selection contracts and clamping live in `usage-scope.ts`.
 */
export type { UsageScope };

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

function scopeFilters(
  scope: UsageScope,
  window: UsageWindow,
  options: { granularity: UsageGranularity; costSource: UsageCostSource }
) {
  // The screen flags missing history itself (`historyPartial`).
  return {
    ...window,
    ...options,
    allowPartialHistory: true,
    ...usageScopeQueryInput(scope),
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
 * comes back to the foreground. The analytics window ends "now", so a screen
 * left mounted overnight would otherwise keep asking for yesterday's last
 * bucket.
 *
 * Both edges only move it on a new UTC day: the window is memoized on this
 * value, so a resume that kept the same day would rebuild it, change its
 * `endDate`, and hand all four queries keys with no cache — the dashboard would
 * drop to its skeleton and start four reads the route's foreground refresh is
 * already doing in place.
 */
export function useUsageNow(): Date {
  const { isActive } = useAppLifecycle();
  const [now, setNow] = useState(() => endOfUtcDay(new Date()));

  const moveToCurrentDay = useCallback(() => {
    setNow(previous => (isSameUtcDay(previous, new Date()) ? previous : endOfUtcDay(new Date())));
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
      const nextMidnight = new Date(current);
      nextMidnight.setUTCHours(24, 0, 0, 0);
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
  range: UsagePeriodOrRange,
  options: {
    activeFilters: UsageFilters | undefined;
    granularity: UsageGranularity;
    costSource: UsageCostSource;
  }
) {
  const { activeFilters, granularity, costSource } = options;
  const now = useUsageNow();
  // The window is memoized on the range and the moment it was measured: a
  // window rebuilt on every render would change the query key and refetch
  // without end, while a window pinned at mount would keep yesterday as its end.
  const window = useMemo(
    () => (range === '90d' ? usageRangeWindow(range, now) : usagePeriodWindow(range, now)),
    [range, now]
  );
  const filters = useMemo(() => {
    const filterInput =
      activeFilters === undefined ? EMPTY_FILTER_INPUT : toUsageAnalyticsFilterInput(activeFilters);
    return {
      ...scopeFilters(scope, window, { granularity, costSource }),
      ...filterInput,
    };
  }, [scope, window, activeFilters, granularity, costSource]);
  return { window, filters };
}

function useUsageCoverage(scope: UsageScope, window: UsageWindow, enabled = true) {
  const trpc = useTRPC();
  // The built history is shorter than the longest range. Without it the
  // screen cannot tell a day with no usage from a day that was never built.
  const coverage = useQuery({
    ...trpc.usageAnalytics.getCoverage.queryOptions(usageScopeCoverageInput(scope)),
    ...SETTLE_WHILE_OFFLINE,
    staleTime: COVERAGE_STALE_MS,
    enabled,
  });
  // A coverage read that has not answered, or failed, is unknown: the series
  // keeps the whole window and no notice shows, as before coverage existed.
  const coverageStart = coverage.data?.startDate ?? null;
  const coveredWindow =
    coverage.data === undefined ? window : clampWindowToCoverage(window, coverageStart);
  const historyPartial = coverageHistoryPartial(window, coverage.data);
  return { coverage, coverageStart, coveredWindow, historyPartial };
}

/**
 * One request set behind the usage screen: totals and leaders from the
 * consolidated dashboard, plus an independent timeseries query for the chart.
 * The dashboard omits metric and splitBy, so changing the chart metric or
 * grouping only refetches the series and leaves summary and breakdown panels
 * cached. Every call shares the window, granularity, cost basis and scope.
 *
 * `historyPartial` is true when usage before `coverageStart` (null when nothing
 * is built yet) is likely missing from the totals; the daily series then leaves
 * the uncovered days out instead of filling them with zero.
 */
// eslint-disable-next-line max-params -- the optional filters, enabled flag and trend options preserve the existing positional call contract
export function useUsageAnalytics(
  scope: UsageScope,
  range: UsagePeriodOrRange,
  metric: UsageMetric,
  activeFilters?: UsageFilters,
  enabled = true,
  options?: UsageAnalyticsOptions
) {
  const trpc = useTRPC();
  const granularity = options?.granularity ?? 'day';
  const costSource = options?.costSource ?? 'cost';
  const { window, filters } = useUsageFiltersContext(scope, range, {
    activeFilters,
    granularity,
    costSource,
  });

  const includesUsers = scopeIncludesUserDimension(scope);
  const requestedSplitByValue = options?.splitBy;
  const requestedSplitBy =
    requestedSplitByValue === undefined || requestedSplitByValue === 'none'
      ? undefined
      : requestedSplitByValue;
  // A user grouping only exists inside a single organization-wide view; strip
  // it here as the last line of defense even if a caller forgot to clamp.
  const splitBy = requestedSplitBy === 'user' && !includesUsers ? undefined : requestedSplitBy;

  const dashboard = useQuery({
    ...trpc.usageAnalytics.getDashboard.queryOptions({
      ...filters,
      modelLimit: 10,
      featureLimit: 20,
      projectLimit: 10,
      userLimit: 10,
      includeProjectBreakdown: true,
      includeUserBreakdown: includesUsers,
      includeBenchmarkCharges: false,
    }),
    ...SETTLE_WHILE_OFFLINE,
    enabled,
  });

  const timeseriesQuery = useQuery({
    ...trpc.usageAnalytics.getTimeseries.queryOptions({
      ...filters,
      metric,
      ...(splitBy === undefined ? {} : { splitBy }),
    }),
    ...SETTLE_WHILE_OFFLINE,
    enabled,
  });

  const { coverage, coverageStart, coveredWindow, historyPartial } = useUsageCoverage(
    scope,
    window,
    enabled
  );
  const queries = [dashboard, coverage, timeseriesQuery];
  const data = dashboard.data;
  const errors = data?.errors;
  // A widget that failed carries empty placeholder data in the consolidated
  // response; surface it as absent so each section shows its own error state.
  const summary = errors?.summary === undefined ? data?.summary : undefined;
  const models = errors?.modelBreakdown === undefined ? data?.modelBreakdown.breakdown : undefined;
  const features =
    errors?.featureBreakdown === undefined ? data?.featureBreakdown.breakdown : undefined;
  const projects =
    errors?.projectBreakdown === undefined ? data?.projectBreakdown.breakdown : undefined;
  const users =
    includesUsers && errors?.userBreakdown === undefined
      ? data?.userBreakdown?.breakdown
      : undefined;
  const series = timeseriesQuery.data;
  let points: { datetime: string; value: number }[] | undefined = undefined;
  if (series === undefined) {
    points = undefined;
  } else if (coveredWindow === null) {
    points = [];
  } else {
    points = fillDailySeries(coveredWindow, series.timeseries);
  }

  return {
    summary,
    // Backward-compatible daily points for older chart consumers. The trend
    // chart reads the raw series and effective granularity instead.
    points,
    series,
    seriesLoading: timeseriesQuery.isPending,
    effectiveGranularity: series?.effectiveGranularity ?? granularity,
    window,
    coveredWindow,
    coverageStart,
    historyPartial,
    models,
    features,
    projects,
    users,
    isLoading: dashboard.isPending,
    summaryError: dashboard.error ?? dashboardWidgetError(errors?.summary) ?? null,
    seriesError: timeseriesQuery.error ?? null,
    modelsError: dashboard.error ?? dashboardWidgetError(errors?.modelBreakdown) ?? null,
    featuresError: dashboard.error ?? dashboardWidgetError(errors?.featureBreakdown) ?? null,
    projectsError: dashboard.error ?? dashboardWidgetError(errors?.projectBreakdown) ?? null,
    usersError: includesUsers
      ? (dashboard.error ?? dashboardWidgetError(errors?.userBreakdown) ?? null)
      : null,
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
  const { window, filters } = useUsageFiltersContext(scope, range, {
    activeFilters,
    granularity: 'day',
    costSource: 'cost',
  });
  const dimension = usageTableGrouping(groupBy);
  const grouping = useMemo(() => (dimension === null ? [] : [dimension]), [dimension]);
  const query = useQuery({
    ...trpc.usageAnalytics.getTable.queryOptions({
      ...filters,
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
  range: UsagePeriodOrRange,
  dimension: UsageDimension,
  enabled: boolean,
  options?: Pick<UsageAnalyticsOptions, 'granularity' | 'costSource'>
) {
  const trpc = useTRPC();
  const { filters } = useUsageFiltersContext(scope, range, {
    activeFilters: undefined,
    granularity: options?.granularity ?? 'day',
    costSource: options?.costSource ?? 'cost',
  });
  const query = useQuery({
    ...trpc.usageAnalytics.getBreakdown.queryOptions({
      ...filters,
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
