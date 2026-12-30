'use client';

import { useEffect, useReducer, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ExternalLink } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  parseSecurityFindingFilters,
  SORT_OPTIONS,
  toSecurityFindingParams,
  type SecurityFindingFilters,
  type SecurityFindingRouteParams,
  type SecurityFindingSortBy,
} from '@kilocode/app-shared/security-agent';
import { useTRPC } from '@/lib/trpc/utils';
import { EMPTY_SECURITY_FINDINGS_SUMMARY } from '@/lib/security-agent/core/types';
import { DismissFindingDialog, type DismissReason } from './DismissFindingDialog';
import { FindingDetailDialog } from './FindingDetailDialog';
import { SecurityFindingsCard } from './SecurityFindingsCard';
import type { SecurityFindingWithRemediation } from '@/lib/security-agent/db/security-remediation';
import { useSecurityAgent } from './SecurityAgentContext';
import { getSecurityAgentBasePath } from './security-agent-setup-state';
import {
  countOptimisticAdditionalAnalyses,
  tryReserveManualAnalysisCapacity,
} from './manual-analysis-admission-copy';
import {
  getActiveVisibleFindingIds,
  patchFindingsWithStatusDeltas,
  useScopedFindingStatusPolling,
  type FindingStatusSnapshot,
  type FindingStatusTransitionResult,
} from './security-findings-polling';

const PAGE_SIZE = 10;
const CAPACITY_POLL_INTERVAL_MS = 5000;
const CAPACITY_QUERY_PARAMS = { status: 'open' as const, limit: 1, offset: 0 };
const EMPTY_FINDINGS: SecurityFindingWithRemediation[] = [];

function shouldPatchListFindings(transition: FindingStatusTransitionResult): boolean {
  return (
    !transition.lifecycleChanged &&
    transition.removedIds.length === 0 &&
    transition.changedSnapshots.length > 0
  );
}

function patchCachedFindingsData(
  data: unknown,
  changedSnapshots: readonly FindingStatusSnapshot[]
): { data: unknown; needsRefetch: boolean } {
  if (
    data === null ||
    typeof data !== 'object' ||
    !Array.isArray((data as { findings?: unknown }).findings)
  ) {
    return { data, needsRefetch: false };
  }
  const listData = data as { findings: SecurityFindingWithRemediation[] };
  const { findings, needsRefetch } = patchFindingsWithStatusDeltas(
    listData.findings,
    changedSnapshots
  );
  if (findings === listData.findings) return { data, needsRefetch };
  return { data: { ...listData, findings }, needsRefetch };
}

type CardFilters = {
  status?: string;
  severity?: string;
  repoFullName?: string;
  outcomeFilter?: string;
  overdue?: boolean;
};

const FILTER_URL_KEYS = [
  'status',
  'severity',
  'outcomeFilter',
  'repoFullName',
  'sortBy',
  'overdue',
] as const;

type PageState = {
  page: number;
  filterKey: string | null;
  selectedFinding: SecurityFindingWithRemediation | null;
  detailDialogOpen: boolean;
  dismissDialogOpen: boolean;
  closedDeepLinkId: string | null;
};

type PageAction =
  | { type: 'set-page'; page: number; filterKey: string }
  | { type: 'sync-filter-key'; filterKey: string }
  | { type: 'open-detail'; finding: SecurityFindingWithRemediation }
  | { type: 'open-deep-link' }
  | { type: 'set-detail-open'; open: boolean }
  | { type: 'open-dismiss'; finding: SecurityFindingWithRemediation }
  | { type: 'set-dismiss-open'; open: boolean }
  | { type: 'close-deep-link'; findingId: string }
  | { type: 'finish-dismiss' };

function createInitialPageState(): PageState {
  return {
    page: 1,
    filterKey: null,
    selectedFinding: null,
    detailDialogOpen: false,
    dismissDialogOpen: false,
    closedDeepLinkId: null,
  };
}

function pageReducer(state: PageState, action: PageAction): PageState {
  switch (action.type) {
    case 'set-page':
      return { ...state, page: action.page, filterKey: action.filterKey };
    case 'sync-filter-key':
      if (state.filterKey === action.filterKey) return state;
      return { ...state, filterKey: action.filterKey, page: 1 };
    case 'open-detail':
      return { ...state, selectedFinding: action.finding, detailDialogOpen: true };
    case 'open-deep-link':
      return {
        ...state,
        selectedFinding: null,
        detailDialogOpen: false,
        closedDeepLinkId: null,
      };
    case 'set-detail-open':
      return {
        ...state,
        detailDialogOpen: action.open,
        selectedFinding: action.open ? state.selectedFinding : null,
      };
    case 'open-dismiss':
      return {
        ...state,
        selectedFinding: action.finding,
        detailDialogOpen: false,
        dismissDialogOpen: true,
      };
    case 'set-dismiss-open':
      return {
        ...state,
        dismissDialogOpen: action.open,
        selectedFinding: action.open ? state.selectedFinding : null,
      };
    case 'close-deep-link':
      return { ...state, closedDeepLinkId: action.findingId };
    case 'finish-dismiss':
      return {
        ...state,
        selectedFinding: null,
        detailDialogOpen: false,
        dismissDialogOpen: false,
      };
  }
}

export function SecurityFindingsPage() {
  const {
    organizationId,
    isOrg,
    configData,
    hasIntegration,
    isEnabled,
    filteredRepositories,
    trackUiInteraction,
    handleSync,
    handleDismiss,
    handleStartAnalysis,
    handleStartRemediation,
    handleRetryRemediation,
    handleCancelRemediation,
    isSyncing,
    isDismissing,
    startingAnalysisIds,
    startingRemediationIds,
    cancellingRemediationAttemptIds,
    gitHubError,
  } = useSecurityAgent();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [state, dispatch] = useReducer(pageReducer, undefined, createInitialPageState);
  const localAnalysisReservationIdsRef = useRef<Set<string> | null>(null);
  const findingsEnabled = isEnabled === true;
  const slaEnabled = configData?.slaEnabled ?? true;

  const overdueParam = searchParams.get('overdue') ?? undefined;
  const rawSortBy = searchParams.get('sortBy');
  const validRawSortBy =
    rawSortBy && (SORT_OPTIONS as readonly string[]).includes(rawSortBy) ? rawSortBy : undefined;
  const filters = parseSecurityFindingFilters({
    status: searchParams.get('status') ?? undefined,
    severity: searchParams.get('severity') ?? undefined,
    outcomeFilter: searchParams.get('outcomeFilter') ?? undefined,
    repoFullName: searchParams.get('repoFullName') ?? undefined,
    sortBy: validRawSortBy ?? (overdueParam === 'true' ? 'sla_due_at_asc' : undefined),
    overdue: overdueParam,
  });
  const effectiveSortBy = slaEnabled ? filters.sortBy : 'severity_desc';
  const filterKey = JSON.stringify([
    filters.status,
    filters.severity,
    filters.outcome,
    filters.repoFullName,
    effectiveSortBy,
    filters.overdue ?? false,
  ]);
  const page = state.filterKey === filterKey ? state.page : 1;

  useEffect(() => {
    if (state.filterKey !== filterKey) {
      dispatch({ type: 'sync-filter-key', filterKey });
    }
  }, [state.filterKey, filterKey]);

  const findingIdParam = searchParams.get('findingId');
  const { data: deepLinkedFinding } = useQuery({
    ...(isOrg
      ? trpc.organizations.securityAgent.getFinding.queryOptions({
          organizationId: organizationId ?? '',
          id: findingIdParam ?? '',
        })
      : trpc.securityAgent.getFinding.queryOptions({ id: findingIdParam ?? '' })),
    enabled: findingsEnabled && Boolean(findingIdParam),
  });

  const findingsQueryParams = {
    status: filters.status === 'all' ? undefined : filters.status,
    severity: filters.severity === 'all' ? undefined : filters.severity,
    outcomeFilter: filters.outcome === 'all' ? undefined : filters.outcome,
    overdue: slaEnabled ? filters.overdue : undefined,
    sortBy: effectiveSortBy,
    repoFullName: filters.repoFullName ?? undefined,
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  };

  const {
    data: findingsData,
    dataUpdatedAt: findingsUpdatedAt,
    isLoading: isLoadingFindings,
  } = useQuery({
    ...(isOrg
      ? trpc.organizations.securityAgent.listFindings.queryOptions({
          organizationId: organizationId ?? '',
          ...findingsQueryParams,
        })
      : trpc.securityAgent.listFindings.queryOptions(findingsQueryParams)),
    enabled: findingsEnabled,
  });

  const { data: statsData } = useQuery({
    ...(isOrg
      ? trpc.organizations.securityAgent.getStats.queryOptions({
          organizationId: organizationId ?? '',
        })
      : trpc.securityAgent.getStats.queryOptions()),
    enabled: findingsEnabled,
  });
  const { data: lastSyncData } = useQuery({
    ...(isOrg
      ? trpc.organizations.securityAgent.getLastSyncTime.queryOptions({
          organizationId: organizationId ?? '',
          repoFullName: filters.repoFullName ?? undefined,
        })
      : trpc.securityAgent.getLastSyncTime.queryOptions({
          repoFullName: filters.repoFullName ?? undefined,
        })),
    enabled: findingsEnabled,
  });

  const findings = findingsData?.findings ?? EMPTY_FINDINGS;
  const activeVisibleFindingIds = getActiveVisibleFindingIds(findings);
  const findingStatusesQueryOptions =
    activeVisibleFindingIds.length > 0
      ? isOrg
        ? trpc.organizations.securityAgent.getFindingStatuses.queryOptions({
            organizationId: organizationId ?? '',
            findingIds: activeVisibleFindingIds,
          })
        : trpc.securityAgent.getFindingStatuses.queryOptions({
            findingIds: activeVisibleFindingIds,
          })
      : null;

  useScopedFindingStatusPolling({
    activeIds: activeVisibleFindingIds,
    findings,
    enabled: findingsEnabled,
    queryOptions: findingStatusesQueryOptions,
    onInvalidate: (invalidation, transition) => {
      const ownerInput = { organizationId: organizationId ?? '' };
      const listFindingsQueryKey = isOrg
        ? trpc.organizations.securityAgent.listFindings.queryKey(ownerInput)
        : trpc.securityAgent.listFindings.queryKey();
      const statsQueryKey = isOrg
        ? trpc.organizations.securityAgent.getStats.queryKey(ownerInput)
        : trpc.securityAgent.getStats.queryKey();
      const capacityQueryKey = isOrg
        ? trpc.organizations.securityAgent.listFindings.queryKey({
            organizationId: organizationId ?? '',
            ...CAPACITY_QUERY_PARAMS,
          })
        : trpc.securityAgent.listFindings.queryKey(CAPACITY_QUERY_PARAMS);

      if (invalidation.listFindings) {
        if (shouldPatchListFindings(transition)) {
          let needsRefetch = false;
          queryClient.setQueriesData({ queryKey: listFindingsQueryKey }, data => {
            const patched = patchCachedFindingsData(data, transition.changedSnapshots);
            if (patched.needsRefetch) needsRefetch = true;
            return patched.data;
          });
          if (needsRefetch) {
            void queryClient.invalidateQueries({ queryKey: listFindingsQueryKey });
          } else {
            // The row patch bumps the list's updatedAt; refresh the cached
            // capacity response so its counters stay authoritative.
            void queryClient.invalidateQueries({ queryKey: capacityQueryKey, exact: true });
          }
        } else {
          void queryClient.invalidateQueries({ queryKey: listFindingsQueryKey });
        }
      }
      if (invalidation.stats) {
        void queryClient.invalidateQueries({ queryKey: statsQueryKey });
      }
    },
  });

  const findingsById = new Map(findings.map(finding => [finding.id, finding]));
  const mainRunningCount = findingsData?.runningCount ?? 0;
  const mainConcurrencyLimit = findingsData?.concurrencyLimit ?? 3;
  const mainOptimisticAdditional = countOptimisticAdditionalAnalyses({
    startingAnalysisIds,
    findingsById,
  });
  // Keep owner-wide analysis capacity fresh with a one-row read while any
  // analysis is running, without polling the visible findings page itself.
  const capacityQueryEnabled = findingsEnabled && mainRunningCount + mainOptimisticAdditional > 0;
  const { data: capacityData, dataUpdatedAt: capacityUpdatedAt } = useQuery({
    ...(isOrg
      ? trpc.organizations.securityAgent.listFindings.queryOptions({
          organizationId: organizationId ?? '',
          ...CAPACITY_QUERY_PARAMS,
        })
      : trpc.securityAgent.listFindings.queryOptions(CAPACITY_QUERY_PARAMS)),
    enabled: capacityQueryEnabled,
    staleTime: 0,
    refetchInterval: query => {
      const running = query.state.data?.runningCount;
      return typeof running === 'number' && running > 0 ? CAPACITY_POLL_INTERVAL_MS : false;
    },
  });
  const authoritativeCapacityData =
    capacityQueryEnabled &&
    capacityData !== undefined &&
    Array.isArray(capacityData.activeAnalysisFindingIds) &&
    capacityUpdatedAt >= findingsUpdatedAt
      ? capacityData
      : undefined;
  const serverRunningCount = authoritativeCapacityData?.runningCount ?? mainRunningCount;
  const concurrencyLimit = authoritativeCapacityData?.concurrencyLimit ?? mainConcurrencyLimit;
  const authoritativeActiveFindingIds = authoritativeCapacityData
    ? authoritativeCapacityData.activeAnalysisFindingIds
    : Array.isArray(findingsData?.activeAnalysisFindingIds)
      ? findingsData.activeAnalysisFindingIds
      : undefined;
  const optimisticAdditional = countOptimisticAdditionalAnalyses({
    startingAnalysisIds,
    findingsById,
    authoritativeActiveFindingIds,
  });
  const runningCount = serverRunningCount + optimisticAdditional;
  const analysisAtCapacity = runningCount >= concurrencyLimit;

  useEffect(() => {
    const localAnalysisReservationIds = localAnalysisReservationIdsRef.current;
    if (!localAnalysisReservationIds) return;
    for (const findingId of startingAnalysisIds) {
      localAnalysisReservationIds.delete(findingId);
    }
  }, [startingAnalysisIds]);

  const handleStartAnalysisWithinCapacity = (
    findingId: string,
    options?: { forceSandbox?: boolean; retrySandboxOnly?: boolean }
  ) => {
    const localAnalysisReservationIds = localAnalysisReservationIdsRef.current ?? new Set<string>();
    localAnalysisReservationIdsRef.current = localAnalysisReservationIds;
    const reserved = tryReserveManualAnalysisCapacity({
      findingId,
      runningCount,
      concurrencyLimit,
      startingAnalysisIds,
      localReservationIds: localAnalysisReservationIds,
    });
    if (!reserved) return;
    handleStartAnalysis(findingId, options);
  };

  const deepLinkIsOpen = Boolean(
    deepLinkedFinding && !state.selectedFinding && state.closedDeepLinkId !== deepLinkedFinding.id
  );
  const activeFinding =
    state.selectedFinding ?? (deepLinkIsOpen ? (deepLinkedFinding ?? null) : null);
  const detailDialogOpen = state.detailDialogOpen || deepLinkIsOpen;

  const handleDetailOpenChange = (open: boolean) => {
    if (!open && deepLinkIsOpen && deepLinkedFinding) {
      dispatch({ type: 'close-deep-link', findingId: deepLinkedFinding.id });
      return;
    }
    dispatch({ type: 'set-detail-open', open });
  };

  const handleDismissSubmit = (reason: DismissReason, comment?: string) => {
    if (!activeFinding) return;
    handleDismiss(activeFinding, reason, comment, () => dispatch({ type: 'finish-dismiss' }));
  };

  const basePath = getSecurityAgentBasePath(isOrg, organizationId);

  const replaceFindingsUrl = (nextFilters: SecurityFindingFilters) => {
    const params = new URLSearchParams(searchParams.toString());
    const serialized: SecurityFindingRouteParams = toSecurityFindingParams(nextFilters);
    // An overdue deep link defaults to the SLA sort when no sortBy parameter is
    // present, so switching to severity_desc has to persist it explicitly or it
    // would snap back to the SLA default on the next render.
    if (nextFilters.overdue && nextFilters.sortBy === 'severity_desc') {
      serialized.sortBy = 'severity_desc';
    }
    for (const key of FILTER_URL_KEYS) {
      const value = serialized[key];
      if (value === undefined) {
        params.delete(key);
      } else {
        params.set(key, value);
      }
    }
    const query = params.toString();
    router.replace(query ? `${basePath}/findings?${query}` : `${basePath}/findings`, {
      scroll: false,
    });
  };

  const handleFiltersChange = (next: CardFilters) => {
    trackUiInteraction('findings_filtered');
    replaceFindingsUrl(
      parseSecurityFindingFilters({
        status: next.status ?? 'all',
        severity: next.severity ?? 'all',
        outcomeFilter: next.outcomeFilter ?? 'all',
        repoFullName: next.repoFullName,
        sortBy: filters.sortBy,
        overdue: next.overdue ? 'true' : undefined,
      })
    );
  };

  const handleSortByChange = (sortBy: SecurityFindingSortBy) => {
    trackUiInteraction('findings_filtered');
    replaceFindingsUrl({ ...filters, sortBy });
  };

  const handleOpenFinding = (findingId: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('findingId', findingId);
    dispatch({ type: 'open-deep-link' });
    router.replace(`${basePath}/findings?${params.toString()}`);
  };
  const installUrl = isOrg
    ? `/organizations/${organizationId}/integrations`
    : '/integrations/github';

  if (isEnabled === false) {
    return (
      <Alert>
        <AlertTriangle className="size-4" aria-hidden="true" />
        <AlertTitle>Security Agent is off</AlertTitle>
        <AlertDescription className="space-y-3">
          <p>Turn on Security Agent before viewing findings.</p>
          <Button variant="outline" size="sm" asChild>
            <Link href={`${basePath}/config`}>Open settings</Link>
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  const stats = statsData ?? EMPTY_SECURITY_FINDINGS_SUMMARY;

  return (
    <>
      {gitHubError && (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertTitle>GitHub integration error</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>Security Agent cannot access GitHub. {gitHubError}</p>
            <p className="text-sm">
              Check GitHub App installation and repository permissions, then retry.
            </p>
            <Button variant="outline" size="sm" asChild>
              <Link
                href={isOrg ? `/organizations/${organizationId}/integrations` : '/integrations'}
              >
                View integrations
                <ExternalLink className="ml-2 size-3" aria-hidden="true" />
              </Link>
            </Button>
          </AlertDescription>
        </Alert>
      )}

      <SecurityFindingsCard
        findings={findings}
        repositories={filteredRepositories}
        stats={stats}
        totalCount={findingsData?.totalCount ?? 0}
        page={page}
        pageSize={PAGE_SIZE}
        onPageChange={nextPage => dispatch({ type: 'set-page', page: nextPage, filterKey })}
        onFindingClick={finding => dispatch({ type: 'open-detail', finding })}
        onSync={handleSync}
        state={{
          isSyncing,
          isLoading: isLoadingFindings,
          isEnabled: isEnabled ?? false,
          hasIntegration,
        }}
        filters={{
          status: filters.status === 'all' ? undefined : filters.status,
          severity: filters.severity === 'all' ? undefined : filters.severity,
          outcomeFilter: filters.outcome === 'all' ? undefined : filters.outcome,
          repoFullName: filters.repoFullName ?? undefined,
          overdue: filters.overdue,
        }}
        onFiltersChange={handleFiltersChange}
        installUrl={installUrl}
        onEnableClick={() => router.push(`${basePath}/config`)}
        lastSyncTime={lastSyncData?.lastSyncTime}
        onStartAnalysis={handleStartAnalysisWithinCapacity}
        startingAnalysisIds={startingAnalysisIds}
        onStartRemediation={handleStartRemediation}
        onRetryRemediation={handleRetryRemediation}
        onCancelRemediation={handleCancelRemediation}
        startingRemediationIds={startingRemediationIds}
        cancellingRemediationAttemptIds={cancellingRemediationAttemptIds}
        sortBy={effectiveSortBy}
        onSortByChange={handleSortByChange}
        showSla={slaEnabled}
        runningCount={runningCount}
        concurrencyLimit={concurrencyLimit}
      />

      <FindingDetailDialog
        finding={activeFinding}
        open={detailDialogOpen}
        onStartAnalysis={handleStartAnalysisWithinCapacity}
        analysisAtCapacity={analysisAtCapacity}
        onOpenChange={handleDetailOpenChange}
        onDismiss={analysis => {
          if (activeFinding) {
            dispatch({ type: 'open-dismiss', finding: { ...activeFinding, analysis } });
          }
        }}
        canDismiss={activeFinding?.status === 'open'}
        onOpenFinding={handleOpenFinding}
        organizationId={organizationId}
        showSla={slaEnabled}
      />

      <DismissFindingDialog
        key={`${state.selectedFinding?.id ?? 'none'}:${state.selectedFinding?.analysis?.analyzedAt ?? 'none'}`}
        finding={state.selectedFinding}
        open={state.dismissDialogOpen}
        onOpenChange={open => dispatch({ type: 'set-dismiss-open', open })}
        onDismiss={handleDismissSubmit}
        isLoading={isDismissing}
      />
    </>
  );
}
