import { useMemo } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import type { BreakdownDimension } from '@/routers/usage-analytics-schemas';
import type { CostSource, Dimension, Granularity, MetricKey, PeriodOption } from './types';

export type DateRange = {
  startDate: string; // ISO
  endDate: string; // ISO
};

const HOUR_MS = 60 * 60 * 1000;

const MAX_RANGE_MS = 366 * 24 * HOUR_MS;

const USAGE_STALE_TIME_MS = 5 * 60 * 1000;

/**
 * Day buckets are aligned to UTC calendar days, and the server widens day and
 * month windows to whole UTC days and months, so snapping boundaries to UTC
 * midnight keeps the filter window consistent with the buckets the UI will
 * display. Using local midnight would let a negative-offset viewer's "today"
 * span two UTC days.
 *
 * Rolling windows end at the next whole UTC hour (the server rounds live-read
 * bounds up to the hour the same way), so every mount within an hour sends the
 * same query keys and React Query can reuse its cache. The end may therefore be
 * up to an hour in the future; it is a query bound, not a display value. They
 * start an hour before the period would from that end, so they always cover the
 * period back from `now`, as an unrounded window would.
 */
export function periodToDateRange(period: PeriodOption, now: Date = new Date()): DateRange {
  if (period === 'yesterday') {
    const start = new Date(now);
    start.setUTCDate(start.getUTCDate() - 1);
    start.setUTCHours(0, 0, 0, 0);
    const endOfYesterday = new Date(now);
    endOfYesterday.setUTCHours(0, 0, 0, 0);
    return { startDate: start.toISOString(), endDate: endOfYesterday.toISOString() };
  }

  const end = new Date(Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS);
  const start = new Date(end.getTime() - HOUR_MS);
  switch (period) {
    case 'today':
      // Anchored on `now`: the rounded end is tomorrow's midnight in the last hour of the day.
      start.setTime(now.getTime());
      start.setUTCHours(0, 0, 0, 0);
      // Exactly at UTC midnight the end stays put, which would leave today empty.
      if (end.getTime() <= start.getTime()) end.setTime(start.getTime() + HOUR_MS);
      break;
    case '7d':
      start.setUTCDate(start.getUTCDate() - 7);
      break;
    case '30d':
      start.setUTCDate(start.getUTCDate() - 30);
      break;
    case '1y':
      start.setUTCFullYear(start.getUTCFullYear() - 1);
      // Compute charges accept at most 366 days, which the extra hour exceeds across a leap day.
      start.setTime(Math.max(start.getTime(), end.getTime() - MAX_RANGE_MS));
      break;
  }
  return { startDate: start.toISOString(), endDate: end.toISOString() };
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
          : undefined
    ),
    enabled: scope.enabled ?? true,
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
    ...trpc.usageAnalytics.getSummary.queryOptions(commonFilters(args)),
    enabled: args.enabled ?? true,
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
    ...trpc.usageAnalytics.getTimeseries.queryOptions({
      ...commonFilters(args),
      metric: args.metric,
      splitBy: args.splitBy,
    }),
    enabled: args.enabled ?? true,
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
    ...trpc.usageAnalytics.getBreakdown.queryOptions({
      ...commonFilters(args),
      dimension: args.dimension,
      metric: args.metric,
      limit: args.limit ?? 15,
    }),
    enabled: args.enabled ?? true,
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
    ...trpc.usageAnalytics.getTable.queryOptions({
      ...commonFilters(args),
      groupBy: args.groupBy,
      limit: args.limit ?? 1000,
    }),
    enabled: args.enabled ?? true,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useBenchmarkCharges(args: CommonArgs & { enabled?: boolean }) {
  const trpc = useTRPC();
  // Every sidebar filter applies, including the project filter. A project
  // filter that names a real workspace therefore leaves this view empty
  // instead of showing pools that the filter excluded.
  return useQuery({
    ...trpc.usageAnalytics.getBenchmarkCharges.queryOptions(commonFilters(args)),
    enabled: args.enabled ?? true,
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
  return useQuery(
    trpc.usageAnalytics.resolveOrgUsers.queryOptions(
      dedupedOrgIds.length > 0 && dedupedIds.length > 0
        ? { organizationIds: dedupedOrgIds, userIds: dedupedIds }
        : skipToken
    )
  );
}
