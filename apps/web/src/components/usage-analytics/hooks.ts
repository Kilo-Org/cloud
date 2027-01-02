import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import type { ClientUser } from '@/lib/user/client-user';
import { useTRPC } from '@/lib/trpc/utils';
import { getQueryErrorCode, NON_RETRYABLE_QUERY_ERROR_CODES } from '@/lib/trpc/query-error';
import {
  DEFAULT_BREAKDOWN_LIMIT,
  DEFAULT_TABLE_LIMIT,
  MAX_USER_LABEL_LOOKUP_IDS,
  type BreakdownDimension,
  type DashboardErrors,
  type DashboardOutput,
} from '@/routers/usage-analytics-schemas';
import type { Dimension, Granularity, MetricKey, PeriodOption } from './types';
import type { DateRange } from './date-range';
import {
  clearUsageAnalyticsQueries,
  commonFilters,
  USAGE_BREAKDOWN_LIMITS,
  USAGE_TABLE_EXPORT_ROWS,
  withUsageViewerQueryOptions,
  type UsageQueryCommonArgs,
} from './usage-query-inputs';

export { periodToDateRange, type DateRange } from './date-range';
export { defaultGranularityForPeriod } from './dashboard-state';
export { EMPTY_FILTERS, withUsageViewerKey } from './usage-query-inputs';
export type { PersonalScope, UsageFilters, ViewAs } from './usage-query-inputs';

export const USAGE_STALE_TIME_MS = 5 * 60 * 1000;

const peerSignOutListeners = new Set<() => void>();
let peerSignOutListenerInstalled = false;
let peerSignOutEpoch = 0;

function handlePeerSignOutStorage(event: StorageEvent) {
  if (event.storageArea && event.storageArea !== window.localStorage) return;
  if (!isPeerSignOutNotice(event.key, event.newValue)) return;
  // Bumped synchronously so in-flight reads can refuse before React commits the
  // sign-out state update.
  peerSignOutEpoch += 1;
  for (const listener of [...peerSignOutListeners]) listener();
}

function subscribeUsagePeerSignOut(listener: () => void): () => void {
  peerSignOutListeners.add(listener);
  if (!peerSignOutListenerInstalled && typeof window !== 'undefined') {
    window.addEventListener('storage', handlePeerSignOutStorage);
    peerSignOutListenerInstalled = true;
  }
  return () => {
    peerSignOutListeners.delete(listener);
    if (peerSignOutListeners.size === 0 && peerSignOutListenerInstalled) {
      window.removeEventListener('storage', handlePeerSignOutStorage);
      peerSignOutListenerInstalled = false;
    }
  };
}

/**
 * The viewer scope every usage query is keyed by. A peer sign-out notice
 * disables fetching immediately, and the SSR-seeded `['user']` entry is only
 * consulted under the same guards as `useUser`.
 */
export function useUsageViewerScope(): {
  viewerId: string | null;
  viewerIdentityKey: string | null;
  active: boolean;
  peerSignedOut: boolean;
} {
  const utsStatus = useUtsBrowserStatus();
  const viewer = useBrowserViewer();
  const queryClient = useQueryClient();
  const [peerSignedOut, setPeerSignedOut] = useState(false);
  const clearedAfterPeerNoticeRef = useRef(false);
  const peerNoticeIdentityRef = useRef<string | null | undefined>(undefined);
  const resolvedViewerId = viewer.kiloUserId ?? viewer.id;
  const hasAuthenticatedViewer = viewer.status === 'authenticated' && Boolean(resolvedViewerId);
  const viewerIdentityKey = hasAuthenticatedViewer
    ? `${resolvedViewerId}:${utsStatus?.viewerSession ?? 'none'}:${utsStatus?.identityReset ?? 0}`
    : null;
  const currentViewerIdentityRef = useRef<string | null>(null);
  currentViewerIdentityRef.current = viewerIdentityKey;
  useEffect(() => {
    return subscribeUsagePeerSignOut(() => {
      clearUsageAnalyticsQueries(queryClient);
      peerNoticeIdentityRef.current = currentViewerIdentityRef.current;
      setPeerSignedOut(true);
    });
  }, [queryClient]);
  useEffect(() => {
    if (!peerSignedOut) {
      clearedAfterPeerNoticeRef.current = false;
      return;
    }
    if (!hasAuthenticatedViewer) {
      clearedAfterPeerNoticeRef.current = true;
      return;
    }
    if (clearedAfterPeerNoticeRef.current || peerNoticeIdentityRef.current !== viewerIdentityKey) {
      peerNoticeIdentityRef.current = undefined;
      clearedAfterPeerNoticeRef.current = false;
      setPeerSignedOut(false);
    }
  }, [peerSignedOut, hasAuthenticatedViewer, viewerIdentityKey]);
  const seedVisible =
    !peerSignedOut &&
    utsStatus?.seedRetired !== true &&
    (utsStatus?.checkSettled === false ||
      (utsStatus?.status === 'authenticated' && utsStatus?.viewerRetained !== false));
  const subscribeSeedUser = useCallback(
    (onStoreChange: () => void) => queryClient.getQueryCache().subscribe(onStoreChange),
    [queryClient]
  );
  const getSeedUserSnapshot = useCallback(
    () => queryClient.getQueryData<ClientUser | null>(['user']),
    [queryClient]
  );
  const seedUser = useSyncExternalStore(
    subscribeSeedUser,
    getSeedUserSnapshot,
    getSeedUserSnapshot
  );
  const seedViewerId = seedVisible ? (seedUser?.id ?? null) : null;
  const authenticatedViewerId =
    !peerSignedOut && hasAuthenticatedViewer ? (resolvedViewerId ?? null) : null;
  const viewerId = authenticatedViewerId ?? (peerSignedOut ? null : seedViewerId);
  return {
    viewerId,
    viewerIdentityKey,
    active: !peerSignedOut && viewerId !== null,
    peerSignedOut,
  };
}

/**
 * Usage analytics queries stay out of tRPC batches: each procedure carries its
 * own bounded read-plan and should not share a request with unrelated calls.
 */
export const USAGE_QUERY_TRPC_OPTIONS = {
  trpc: { context: { skipBatch: true } },
};

type UsageQueryErrorData = {
  data?: { code?: string; httpStatus?: number; stepUp?: unknown };
  shape?: { data?: { code?: string; httpStatus?: number; stepUp?: unknown } };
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
  const dataStatus =
    data?.httpStatus ??
    (typeof error === 'object' && error !== null
      ? (error as UsageQueryErrorData).shape?.data?.httpStatus
      : undefined);
  if (typeof dataStatus === 'number' && Number.isFinite(dataStatus)) return dataStatus;
  return usageQueryResponseStatus(error);
}

const RETRYABLE_USAGE_ERROR_CODES = new Set([
  'INTERNAL_SERVER_ERROR',
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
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
  const code = getQueryErrorCode(error);
  if (code !== undefined) {
    if (NON_RETRYABLE_QUERY_ERROR_CODES.has(code) || code === 'PRECONDITION_FAILED') {
      return false;
    }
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
  const viewerScope = useUsageViewerScope();
  const organizationIds =
    scope.organizationIds && scope.organizationIds.length > 0 ? scope.organizationIds : undefined;
  const options = trpc.usageAnalytics.getCoverage.queryOptions(
    organizationIds
      ? { organizationIds }
      : scope.organizationId
        ? { organizationId: scope.organizationId }
        : undefined,
    USAGE_QUERY_TRPC_OPTIONS
  );
  return useQuery({
    ...withUsageViewerQueryOptions(options, viewerScope.viewerId),
    enabled: (scope.enabled ?? true) && viewerScope.active,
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

type CommonArgs = UsageQueryCommonArgs;

export function useUsageSummary(args: CommonArgs & { enabled?: boolean }) {
  const trpc = useTRPC();
  const viewerScope = useUsageViewerScope();
  const options = trpc.usageAnalytics.getSummary.queryOptions(
    commonFilters(args),
    USAGE_QUERY_TRPC_OPTIONS
  );
  return useQuery({
    ...withUsageViewerQueryOptions(options, viewerScope.viewerId),
    enabled: (args.enabled ?? true) && viewerScope.active,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useUsageTimeseries(
  args: CommonArgs & {
    metric: MetricKey;
    splitBy?: Dimension;
    /**
     * Resolve user labels on the server. The dashboard resolves labels from
     * getDashboard and the member preload, so it opts out by default.
     */
    includeUserLabels?: boolean;
    enabled?: boolean;
  }
) {
  const trpc = useTRPC();
  const viewerScope = useUsageViewerScope();
  const options = trpc.usageAnalytics.getTimeseries.queryOptions(
    {
      ...commonFilters(args),
      metric: args.metric,
      splitBy: args.splitBy,
      includeUserLabels: args.includeUserLabels ?? false,
    },
    USAGE_QUERY_TRPC_OPTIONS
  );
  return useQuery({
    ...withUsageViewerQueryOptions(options, viewerScope.viewerId),
    enabled: (args.enabled ?? true) && viewerScope.active,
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
  const viewerScope = useUsageViewerScope();
  const options = trpc.usageAnalytics.getBreakdown.queryOptions(
    {
      ...commonFilters(args),
      dimension: args.dimension,
      metric: args.metric,
      limit: args.limit ?? DEFAULT_BREAKDOWN_LIMIT,
    },
    USAGE_QUERY_TRPC_OPTIONS
  );
  return useQuery({
    ...withUsageViewerQueryOptions(options, viewerScope.viewerId),
    enabled: (args.enabled ?? true) && viewerScope.active,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useSubOrganizationUsage(args: {
  organizationId: string;
  dateRange: DateRange;
  granularity: Granularity;
  enabled?: boolean;
}) {
  const trpc = useTRPC();
  const viewerScope = useUsageViewerScope();
  const options = trpc.organizations.subOrganizations.usage.queryOptions(
    {
      organizationId: args.organizationId,
      startDate: args.dateRange.startDate,
      endDate: args.dateRange.endDate,
      granularity: args.granularity,
    },
    USAGE_QUERY_TRPC_OPTIONS
  );
  return useQuery({
    ...withUsageViewerQueryOptions(options, viewerScope.viewerId),
    enabled: (args.enabled ?? true) && viewerScope.active,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useUsageTable(
  args: CommonArgs & {
    groupBy: Dimension[];
    limit?: number;
    /**
     * Resolve user labels on the server. The dashboard resolves labels from
     * getDashboard and the member preload, so it opts out by default.
     */
    includeUserLabels?: boolean;
    enabled?: boolean;
  }
) {
  const trpc = useTRPC();
  const viewerScope = useUsageViewerScope();
  const options = trpc.usageAnalytics.getTable.queryOptions(
    {
      ...commonFilters(args),
      groupBy: args.groupBy,
      limit: args.limit ?? DEFAULT_TABLE_LIMIT,
      includeUserLabels: args.includeUserLabels ?? false,
    },
    USAGE_QUERY_TRPC_OPTIONS
  );
  return useQuery({
    ...withUsageViewerQueryOptions(options, viewerScope.viewerId),
    enabled: (args.enabled ?? true) && viewerScope.active,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

/**
 * Loads the rows of a CSV export, up to `USAGE_TABLE_EXPORT_ROWS`, and the users
 * they name that neither `isKnownUser` nor the inline table labels cover.
 */
export function useLoadUsageExport(
  args: CommonArgs & {
    groupBy: Dimension[];
    userOrganizationIds: string[];
    isKnownUser: (userId: string) => boolean;
  }
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const viewerScope = useUsageViewerScope();
  const viewerScopeRef = useRef(viewerScope);
  viewerScopeRef.current = viewerScope;
  return useCallback(async () => {
    if (!viewerScope.active || viewerScope.viewerId === null) {
      throw new Error('Usage export requires an active viewer session');
    }
    const viewerId = viewerScope.viewerId;
    const viewerIdentityKey = viewerScope.viewerIdentityKey;
    const peerSignOutEpochAtStart = peerSignOutEpoch;
    const isViewerScopeStale = () => {
      const latestScope = viewerScopeRef.current;
      const identityKeyChanged =
        viewerIdentityKey !== null &&
        latestScope.viewerIdentityKey !== null &&
        latestScope.viewerIdentityKey !== viewerIdentityKey;
      return (
        peerSignOutEpoch !== peerSignOutEpochAtStart ||
        !latestScope.active ||
        latestScope.viewerId !== viewerId ||
        identityKeyChanged
      );
    };
    const tableOptions = trpc.usageAnalytics.getTable.queryOptions(
      { ...commonFilters(args), groupBy: args.groupBy, limit: USAGE_TABLE_EXPORT_ROWS },
      USAGE_QUERY_TRPC_OPTIONS
    );
    const { rows, users: tableUsers } = await queryClient.query({
      ...withUsageViewerQueryOptions(tableOptions, viewerId),
      retry: shouldRetryUsageQuery,
      staleTime: USAGE_STALE_TIME_MS,
    });
    if (isViewerScopeStale()) {
      throw new Error('Usage export requires an active viewer session');
    }
    const inlineUsers = tableUsers ?? [];
    const inlineUserIds = new Set(inlineUsers.map(user => user.id));
    const userIds = [...new Set(rows.flatMap(row => row.dimensions.user || []))]
      .filter(id => !args.isKnownUser(id) && !inlineUserIds.has(id))
      .slice(0, MAX_USER_LABEL_LOOKUP_IDS);
    if (userIds.length === 0 || args.userOrganizationIds.length === 0) {
      return { rows, users: inlineUsers };
    }
    const resolveOptions = trpc.usageAnalytics.resolveOrgUsers.queryOptions(
      { organizationIds: args.userOrganizationIds, userIds },
      USAGE_QUERY_TRPC_OPTIONS
    );
    const { users } = await queryClient.query({
      ...withUsageViewerQueryOptions(resolveOptions, viewerId),
      retry: shouldRetryUsageQuery,
      staleTime: USAGE_STALE_TIME_MS,
    });
    if (isViewerScopeStale()) {
      throw new Error('Usage export requires an active viewer session');
    }
    return { rows, users: [...inlineUsers, ...users] };
  }, [
    trpc,
    queryClient,
    args,
    viewerScope.active,
    viewerScope.viewerId,
    viewerScope.viewerIdentityKey,
  ]);
}

function firstRetryableDashboardWidgetError(
  errors: DashboardErrors | undefined
): DashboardErrors[keyof DashboardErrors] {
  if (!errors) return undefined;
  for (const error of Object.values(errors)) {
    if (error !== undefined && shouldRetryUsageQuery(0, { data: { code: error.code } })) {
      return error;
    }
  }
  return undefined;
}

export function hasRetryableUsageDashboardWidgetError(
  data: Pick<DashboardOutput, 'errors'> | undefined
): boolean {
  return firstRetryableDashboardWidgetError(data?.errors) !== undefined;
}

const USAGE_DASHBOARD_WIDGET_RETRY_BASE_DELAY_MS = 1_000;
const USAGE_DASHBOARD_WIDGET_RETRY_MAX_DELAY_MS = 30_000;

function usageDashboardWidgetRetryDelayMs(failureCount: number): number {
  return Math.min(
    USAGE_DASHBOARD_WIDGET_RETRY_BASE_DELAY_MS * 2 ** failureCount,
    USAGE_DASHBOARD_WIDGET_RETRY_MAX_DELAY_MS
  );
}

function usageDashboardAbortError(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    Object.assign(new Error('Usage dashboard request aborted'), { name: 'AbortError' })
  );
}

function waitForUsageDashboardRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(usageDashboardAbortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(usageDashboardAbortError(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function useUsageDashboard(
  args: CommonArgs & {
    includeUserBreakdown: boolean;
    featureLimit?: number;
    modelLimit?: number;
    projectLimit?: number;
    userLimit?: number;
    metric?: MetricKey;
    splitBy?: Dimension;
    tableGroupBy?: Dimension[];
    tableLimit?: number;
    enabled?: boolean;
  }
) {
  const trpc = useTRPC();
  const viewerScope = useUsageViewerScope();
  const baseQueryOptions = trpc.usageAnalytics.getDashboard.queryOptions(
    {
      ...commonFilters(args),
      metric: args.metric,
      splitBy: args.splitBy,
      tableGroupBy: args.tableGroupBy,
      tableLimit: args.tableLimit ?? USAGE_BREAKDOWN_LIMITS.table,
      includeUserBreakdown: args.includeUserBreakdown,
      featureLimit: args.featureLimit ?? USAGE_BREAKDOWN_LIMITS.feature,
      modelLimit: args.modelLimit ?? USAGE_BREAKDOWN_LIMITS.model,
      projectLimit: args.projectLimit ?? USAGE_BREAKDOWN_LIMITS.project,
      userLimit: args.userLimit ?? USAGE_BREAKDOWN_LIMITS.user,
    },
    USAGE_QUERY_TRPC_OPTIONS
  );
  const scopedQueryOptions = withUsageViewerQueryOptions(baseQueryOptions, viewerScope.viewerId);
  const fetchDashboard = scopedQueryOptions.queryFn;
  return useQuery({
    ...scopedQueryOptions,
    // Per-widget failures arrive inside a successful dashboard response, so
    // handle transport and widget retries in one bounded budget here instead
    // of letting React Query start a fresh budget after a transport failure.
    queryFn: async context => {
      if (!viewerScope.active || viewerScope.viewerId === null) {
        throw new Error('Usage dashboard requires an active viewer session');
      }
      if (typeof fetchDashboard !== 'function') {
        throw new Error('Dashboard query function is unavailable');
      }
      const { signal } = context;
      if (signal?.aborted) {
        throw usageDashboardAbortError(signal);
      }
      let data: DashboardOutput | undefined;
      let failureCount = 0;
      for (;;) {
        let current: DashboardOutput | undefined;
        let pendingError: unknown;
        try {
          current = await fetchDashboard(context);
          data = current;
        } catch (error) {
          if (signal?.aborted) throw error;
          pendingError = error;
        }
        if (current !== undefined) {
          const retryableError = firstRetryableDashboardWidgetError(current.errors);
          if (!retryableError) return current;
          pendingError = { data: { code: retryableError.code } };
        }
        // Initial transport failures, retry transport failures, and widget
        // failures all share one bounded attempt budget. Non-retryable failures
        // fail fast; only an exhausted budget falls back to the last partial
        // dashboard.
        if (!shouldRetryUsageQuery(0, pendingError)) throw pendingError;
        if (!shouldRetryUsageQuery(failureCount, pendingError)) {
          if (data === undefined) throw pendingError;
          return data;
        }
        await waitForUsageDashboardRetry(usageDashboardWidgetRetryDelayMs(failureCount), signal);
        if (signal?.aborted) {
          throw usageDashboardAbortError(signal);
        }
        failureCount += 1;
      }
    },
    enabled: (args.enabled ?? true) && viewerScope.active,
    retry: false,
    staleTime: query =>
      hasRetryableUsageDashboardWidgetError(query.state.data) ? 0 : USAGE_STALE_TIME_MS,
  });
}

export function useBenchmarkCharges(args: CommonArgs & { enabled?: boolean }) {
  const trpc = useTRPC();
  const viewerScope = useUsageViewerScope();
  // Every sidebar filter applies, including the project filter. A project
  // filter that names a real workspace therefore leaves this view empty
  // instead of showing pools that the filter excluded.
  const options = trpc.usageAnalytics.getBenchmarkCharges.queryOptions(
    commonFilters(args),
    USAGE_QUERY_TRPC_OPTIONS
  );
  return useQuery({
    ...withUsageViewerQueryOptions(options, viewerScope.viewerId),
    enabled: (args.enabled ?? true) && viewerScope.active,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

export function useResolveOrgUsers(
  organizationIds: string[],
  userIds?: string[],
  options?: { enabled?: boolean }
) {
  const trpc = useTRPC();
  const viewerScope = useUsageViewerScope();
  const dedupedIds = useMemo(
    () => (userIds === undefined ? undefined : Array.from(new Set(userIds)).sort()),
    [userIds]
  );
  const dedupedOrgIds = useMemo(
    () => Array.from(new Set(organizationIds)).sort(),
    [organizationIds]
  );
  const enabled = (options?.enabled ?? true) && viewerScope.active;
  // Pass the real input only when we have a legitimate org scope and a
  // non-empty id list (or an explicit request to preload all visible members).
  // Using `skipToken` (instead of a placeholder UUID + `enabled: false`)
  // guarantees the server never receives a sentinel id even if future call
  // sites drop the `enabled` gate.
  const input =
    enabled && dedupedOrgIds.length > 0 && (dedupedIds === undefined || dedupedIds.length > 0)
      ? dedupedIds === undefined
        ? { organizationIds: dedupedOrgIds }
        : { organizationIds: dedupedOrgIds, userIds: dedupedIds }
      : skipToken;
  const queryOptions = trpc.usageAnalytics.resolveOrgUsers.queryOptions(
    input,
    USAGE_QUERY_TRPC_OPTIONS
  );
  return useQuery({
    ...withUsageViewerQueryOptions(queryOptions, viewerScope.viewerId),
    enabled,
    retry: shouldRetryUsageQuery,
    staleTime: USAGE_STALE_TIME_MS,
  });
}
