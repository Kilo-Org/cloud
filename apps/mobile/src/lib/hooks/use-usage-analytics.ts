/* eslint-disable max-lines -- the shared window queries, breakdown sections and filter suggestions form one hook module */
import { useQuery } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useCallback, useEffect, useMemo, useState } from 'react';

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
  fillDailySeries,
  isSameUtcDay,
  type UsageRange,
  usageRangeWindow,
  type UsageWindow,
} from './usage-window';

/** The table rows the detailed breakdown reads for one scope and window. */
export type UsageTable = inferRouterOutputs<MobileRouter>['usageAnalytics']['getTable'];
export type UsageTableRow = UsageTable['rows'][number];

/** One ranked row from a usage breakdown query. */
type UsageBreakdownRow =
  inferRouterOutputs<MobileRouter>['usageAnalytics']['getBreakdown']['breakdown'][number];

/** The independent loading, error and retry state for one breakdown section. */
export type UsageBreakdownSection = {
  rows: UsageBreakdownRow[] | undefined;
  error: unknown;
  isPending: boolean;
  isFetching: boolean;
  refetch: () => void;
};

/** The three metrics the screen charts; the summary covers the rest. */
export type UsageMetric = 'cost' | 'requests' | 'tokens';

const COVERAGE_STALE_MS = 5 * 60 * 1000;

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
  const base = { ...window, granularity: 'day' as const, allowPartialHistory: true };
  if (scope.kind === 'personal') {
    return base;
  }
  return {
    ...base,
    organizationId: scope.organizationId,
    viewAs: scope.orgWide ? ('org-wide' as const) : ('self' as const),
  };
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

/**
 * One request set behind the usage screen: totals, the daily series for the
 * selected metric, and the cost leaders by model and by feature. Every call
 * shares the window and scope, so the screen presents them as one read.
 *
 * `historyPartial` is true when usage before `coverageStart` (null when nothing
 * is built yet) is likely missing from the totals; the daily series then leaves
 * the uncovered days out instead of filling them with zero.
 */
// eslint-disable-next-line max-params -- the optional fourth activeFilters argument preserves the existing call contract
export function useUsageAnalytics(
  scope: UsageScope,
  range: UsageRange,
  metric: UsageMetric,
  activeFilters?: UsageFilters
) {
  const trpc = useTRPC();
  const now = useUsageNow();
  // The window is memoized on the range and the moment it was measured: a
  // window rebuilt on every render would change the query key and refetch
  // without end, while a window pinned at mount would keep yesterday as its end.
  const window = useMemo(() => usageRangeWindow(range, now), [range, now]);
  const filterInput = useMemo(
    () => (activeFilters === undefined ? {} : toUsageAnalyticsFilterInput(activeFilters)),
    [activeFilters]
  );
  const filters = useMemo(
    () => ({ ...scopeFilters(scope, window), ...filterInput }),
    [scope, window, filterInput]
  );

  const summary = useQuery({
    ...trpc.usageAnalytics.getSummary.queryOptions(filters),
    ...SETTLE_WHILE_OFFLINE,
  });
  const timeseries = useQuery({
    ...trpc.usageAnalytics.getTimeseries.queryOptions({ ...filters, metric }),
    ...SETTLE_WHILE_OFFLINE,
  });
  const models = useQuery({
    ...trpc.usageAnalytics.getBreakdown.queryOptions({
      ...filters,
      dimension: 'model',
      metric: 'cost',
      limit: 10,
    }),
    ...SETTLE_WHILE_OFFLINE,
  });
  const features = useQuery({
    ...trpc.usageAnalytics.getBreakdown.queryOptions({
      ...filters,
      dimension: 'feature',
      metric: 'cost',
      limit: 20,
    }),
    ...SETTLE_WHILE_OFFLINE,
  });
  const projects = useQuery({
    ...trpc.usageAnalytics.getBreakdown.queryOptions({
      ...filters,
      dimension: 'project',
      metric: 'cost',
      limit: 10,
    }),
    ...SETTLE_WHILE_OFFLINE,
  });
  const orgWide = scope.kind === 'organization' && scope.orgWide;
  const users = useQuery({
    ...trpc.usageAnalytics.getBreakdown.queryOptions({
      ...filters,
      dimension: 'user',
      metric: 'cost',
      limit: 10,
    }),
    ...SETTLE_WHILE_OFFLINE,
    enabled: orgWide,
  });

  // The built history is shorter than the longest range. Without it the
  // screen cannot tell a day with no usage from a day that was never built.
  const coverage = useQuery({
    ...trpc.usageAnalytics.getCoverage.queryOptions(
      scope.kind === 'personal' ? undefined : { organizationId: scope.organizationId }
    ),
    ...SETTLE_WHILE_OFFLINE,
    staleTime: COVERAGE_STALE_MS,
  });

  const queries = [
    summary,
    timeseries,
    models,
    features,
    projects,
    ...(orgWide ? [users] : []),
    coverage,
  ];

  // A coverage read that has not answered, or failed, is unknown: the series
  // keeps the whole window and no notice shows, as before coverage existed.
  const coverageStart = coverage.data?.startDate ?? null;
  const coveredWindow =
    coverage.data === undefined ? window : clampWindowToCoverage(window, coverageStart);
  const historyPartial = coverageHistoryPartial(window, coverage.data);

  const section = (query: typeof models): UsageBreakdownSection => ({
    rows: query.data?.breakdown,
    error: query.error ?? null,
    isPending: query.isPending,
    isFetching: query.isFetching,
    refetch: () => {
      void query.refetch();
    },
  });

  return {
    summary: summary.data,
    // The chart reports on its own, and each breakdown section keeps its own
    // loading, error and retry so one failure never hides a sibling list.
    points:
      timeseries.data &&
      (coveredWindow === null ? [] : fillDailySeries(coveredWindow, timeseries.data.timeseries)),
    coverageStart,
    historyPartial,
    breakdowns: {
      models: section(models),
      features: section(features),
      projects: section(projects),
      users: {
        rows: users.data?.breakdown,
        error: users.error ?? null,
        isPending: orgWide && users.isPending,
        isFetching: users.isFetching,
        refetch: () => {
          if (orgWide) {
            void users.refetch();
          }
        },
      },
    },
    summaryError: summary.error,
    seriesError: timeseries.error,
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
  const now = useUsageNow();
  const window = useMemo(() => usageRangeWindow(range, now), [range, now]);
  const filterInput = useMemo(
    () => (activeFilters === undefined ? {} : toUsageAnalyticsFilterInput(activeFilters)),
    [activeFilters]
  );
  const filters = useMemo(
    () => ({ ...scopeFilters(scope, window), ...filterInput }),
    [scope, window, filterInput]
  );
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
  const coverage = useQuery({
    ...trpc.usageAnalytics.getCoverage.queryOptions(
      scope.kind === 'personal' ? undefined : { organizationId: scope.organizationId }
    ),
    ...SETTLE_WHILE_OFFLINE,
    staleTime: COVERAGE_STALE_MS,
  });
  const coverageStart = coverage.data?.startDate ?? null;
  const historyPartial = coverageHistoryPartial(window, coverage.data);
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
  const now = useUsageNow();
  const window = useMemo(() => usageRangeWindow(range, now), [range, now]);
  const filters = useMemo(() => scopeFilters(scope, window), [scope, window]);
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
  return {
    keys: query.data?.breakdown.filter(row => row.key.length > 0).map(row => row.key) ?? [],
    isLoading: query.isPending,
    isFetching: query.isFetching,
    error: query.error ?? null,
    refetch: () => {
      void query.refetch();
    },
  };
}
