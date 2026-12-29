/* eslint-disable max-lines -- the dashboard, timeseries and table query contracts share one hook module */
import { useQuery } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  toUsageAnalyticsFilterInput,
  type UsageDimension,
  type UsageFilters,
} from '@/components/usage/usage-filters';
import { type UsageMetric } from '@/components/usage/usage-trend-data';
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
  DEFAULT_USAGE_RANGE,
  endOfUtcDay,
  fillDailySeries,
  isSameUtcDay,
  type UsageCostSource,
  type UsageGranularity,
  type UsageRange,
  usageRangeWindow,
  type UsageWindow,
} from './usage-window';

/** The table rows the detailed breakdown reads for one scope and window. */
export type UsageTable = inferRouterOutputs<MobileRouter>['usageAnalytics']['getTable'];
export type UsageTableRow = UsageTable['rows'][number];

export type { UsageMetric };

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

// eslint-disable-next-line max-params -- the optional granularity and cost source stay positional for existing callers
function scopeFilters(
  scope: UsageScope,
  window: UsageWindow,
  granularity: UsageGranularity = 'day',
  costSource: UsageCostSource = 'cost'
) {
  // The screen flags missing history itself (`historyPartial`).
  return {
    ...window,
    granularity,
    costSource,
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

// eslint-disable-next-line max-params -- the optional filters, granularity and cost source preserve the hook call contract
function useUsageFiltersContext(
  scope: UsageScope,
  range: UsageRange,
  activeFilters?: UsageFilters,
  granularity: UsageGranularity = 'day',
  costSource: UsageCostSource = 'cost'
) {
  const now = useUsageNow();
  // The window is memoized on the range and the moment it was measured: a
  // window rebuilt on every render would change the query key and refetch
  // without end, while a window pinned at mount would keep yesterday as its end.
  const window = useMemo(() => usageRangeWindow(range, now), [range, now]);
  const filters = useMemo(() => {
    const filterInput =
      activeFilters === undefined ? EMPTY_FILTER_INPUT : toUsageAnalyticsFilterInput(activeFilters);
    return { ...scopeFilters(scope, window, granularity, costSource), ...filterInput };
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
  return { coverage, coverageData: coverage.data, coverageStart, coveredWindow, historyPartial };
}

/**
 * One request set behind the usage screen: totals, the daily series for the
 * selected metric, and the cost leaders by model, feature and project — plus
 * per user for a single org-wide organization scope. Every call shares the
 * window and scope, so the screen presents them as one read.
 *
 * `historyPartial` is true when usage before `coverageStart` (null when nothing
 * is built yet) is likely missing from the totals; the daily series then leaves
 * the uncovered days out instead of filling them with zero.
 */
// eslint-disable-next-line max-params -- the optional activeFilters and enabled arguments preserve the existing call contract
export function useUsageAnalytics(
  scope: UsageScope,
  range: UsageRange,
  _metric: UsageMetric,
  activeFilters?: UsageFilters,
  enabled = true,
  costSource: UsageCostSource = 'cost'
) {
  const trpc = useTRPC();
  const { window, filters } = useUsageFiltersContext(
    scope,
    range,
    activeFilters,
    'day',
    costSource
  );

  const includesUsers = scopeIncludesUserDimension(scope);
  const dashboard = useQuery({
    ...trpc.usageAnalytics.getDashboard.queryOptions({
      ...filters,
      // The summary and breakdowns stay pinned to billed cost per day so
      // changing the trend metric, granularity or grouping never refetches them.
      metric: 'cost',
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

  const { coverage, coverageData, coverageStart, coveredWindow, historyPartial } = useUsageCoverage(
    scope,
    window,
    enabled
  );
  const queries = [dashboard, coverage];
  const data = dashboard.data;
  const errors = data?.errors;
  // A widget that failed carries empty placeholder data in the consolidated
  // response; surface it as absent so each section shows its own error state.
  const summary = errors?.summary === undefined ? data?.summary : undefined;
  const timeseries = errors?.timeseries === undefined ? data?.timeseries : undefined;
  const models = errors?.modelBreakdown === undefined ? data?.modelBreakdown.breakdown : undefined;
  const features =
    errors?.featureBreakdown === undefined ? data?.featureBreakdown.breakdown : undefined;
  const projects =
    errors?.projectBreakdown === undefined ? data?.projectBreakdown.breakdown : undefined;
  const users =
    includesUsers && errors?.userBreakdown === undefined
      ? data?.userBreakdown?.breakdown
      : undefined;

  return {
    summary,
    // Every widget reports independently: a screen whose totals loaded can
    // still name which section failed, and one failed section keeps its
    // siblings' data on screen.
    points:
      timeseries &&
      (coveredWindow === null ? [] : fillDailySeries(coveredWindow, timeseries.timeseries)),
    coverage: coverageData,
    coverageStart,
    historyPartial,
    models,
    features,
    projects,
    users,
    isLoading: dashboard.isPending,
    summaryError: dashboard.error ?? dashboardWidgetError(errors?.summary) ?? null,
    seriesError: dashboard.error ?? dashboardWidgetError(errors?.timeseries) ?? null,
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

type UsageTimeseriesInput = Readonly<{
  scope: UsageScope;
  range: UsageRange;
  granularity: UsageGranularity;
  metric: UsageMetric;
  costSource?: UsageCostSource;
  splitBy?: UsageDimension | 'none' | null;
  activeFilters?: UsageFilters;
  enabled?: boolean;
}>;

function isUsageGranularity(
  value: UsageGranularity | UsageMetric | undefined
): value is UsageGranularity {
  return value === 'hour' || value === 'day' || value === 'week' || value === 'month';
}

/**
 * The trend series for one scope, period, granularity and metric. Kept separate
 * from the consolidated dashboard read so changing the chart's metric,
 * granularity or group-by only refetches the timeseries.
 */
// eslint-disable-next-line max-params -- the positional overloads preserve the existing hook call contract
export function useUsageTimeseries(
  first: UsageTimeseriesInput | UsageScope,
  range?: UsageRange,
  third?: UsageGranularity | UsageMetric,
  fourth?: UsageGranularity | UsageMetric,
  costSource: UsageCostSource = 'cost',
  splitBy?: UsageDimension | 'none' | null,
  activeFilters?: UsageFilters,
  enabled = true
) {
  const thirdIsGranularity = isUsageGranularity(third);
  const fourthIsGranularity = isUsageGranularity(fourth);
  let positionalGranularity: UsageGranularity = 'day';
  if (thirdIsGranularity) {
    positionalGranularity = third;
  } else if (fourthIsGranularity) {
    positionalGranularity = fourth;
  }
  let positionalMetric: UsageMetric = 'cost';
  if (third !== undefined && !thirdIsGranularity) {
    positionalMetric = third;
  } else if (fourth !== undefined && !fourthIsGranularity) {
    positionalMetric = fourth;
  }
  const args: UsageTimeseriesInput =
    'scope' in first
      ? first
      : {
          scope: first,
          range: range ?? DEFAULT_USAGE_RANGE,
          granularity: positionalGranularity,
          metric: positionalMetric,
          costSource,
          splitBy,
          activeFilters,
          enabled,
        };
  const trpc = useTRPC();
  const { window, filters } = useUsageFiltersContext(
    args.scope,
    args.range,
    args.activeFilters,
    args.granularity,
    args.costSource ?? 'cost'
  );
  const resolvedSplitBy =
    args.splitBy === undefined || args.splitBy === null || args.splitBy === 'none'
      ? undefined
      : args.splitBy;
  const query = useQuery({
    ...trpc.usageAnalytics.getTimeseries.queryOptions({
      ...filters,
      metric: args.metric,
      ...(resolvedSplitBy === undefined ? {} : { splitBy: resolvedSplitBy }),
    }),
    ...SETTLE_WHILE_OFFLINE,
    enabled: args.enabled ?? true,
  });
  const coverage = useUsageCoverage(args.scope, window, args.enabled ?? true);
  return {
    data: query.data,
    timeseries: query.data?.timeseries,
    effectiveGranularity: query.data?.effectiveGranularity,
    coverage: coverage.coverageData,
    window,
    error: query.error ?? null,
    isLoading: query.isPending,
    isFetching: query.isFetching,
    refetch: () => {
      void query.refetch();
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
