'use client';

import { useEffect, useReducer, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ExternalLink } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  isStatusImplyingOutcome,
  type SecurityFindingSortBy,
} from '@kilocode/app-shared/security-agent';
import { useTRPC } from '@/lib/trpc/utils';
import {
  OutcomeFilterSchema,
  SecurityFindingStatusSchema,
  SecuritySeveritySchema,
} from '@/lib/security-agent/core/schemas';
import { DismissFindingDialog, type DismissReason } from './DismissFindingDialog';
import { FindingDetailDialog } from './FindingDetailDialog';
import { SecurityFindingsCard } from './SecurityFindingsCard';
import type { SecurityFindingWithRemediation } from '@/lib/security-agent/db/security-remediation';
import { useSecurityAgent } from './SecurityAgentContext';
import {
  countOptimisticAdditionalAnalyses,
  tryReserveManualAnalysisCapacity,
} from './manual-analysis-admission-copy';
import {
  getActiveVisibleFindingIds,
  useScopedFindingStatusPolling,
} from './security-findings-polling';
import { DEFAULT_SECURITY_CONFIG_VALUES } from './security-config-types';

const PAGE_SIZE = 10;
const CAPACITY_POLL_INTERVAL_MS = 5000;
const CAPACITY_QUERY_PARAMS = { status: 'open' as const, limit: 1, offset: 0 };
const EMPTY_FINDINGS: SecurityFindingWithRemediation[] = [];

type Filters = {
  status?: string;
  severity?: string;
  repoFullName?: string;
  outcomeFilter?: string;
  overdue?: boolean;
};

type PageState = {
  page: number;
  filters: Filters;
  sortBy: SecurityFindingSortBy;
  selectedFinding: SecurityFindingWithRemediation | null;
  detailDialogOpen: boolean;
  dismissDialogOpen: boolean;
  closedDeepLinkId: string | null;
};

type PageAction =
  | { type: 'set-page'; page: number }
  | { type: 'set-filters'; filters: Filters }
  | { type: 'set-sort'; sortBy: SecurityFindingSortBy }
  | { type: 'open-detail'; finding: SecurityFindingWithRemediation }
  | { type: 'open-deep-link' }
  | { type: 'set-detail-open'; open: boolean }
  | { type: 'open-dismiss'; finding: SecurityFindingWithRemediation }
  | { type: 'set-dismiss-open'; open: boolean }
  | { type: 'close-deep-link'; findingId: string }
  | { type: 'finish-dismiss' };

type SearchParamsReader = {
  get: (name: string) => string | null;
};

function createInitialPageState(searchParams: SearchParamsReader): PageState {
  const statusParam = searchParams.get('status') ?? undefined;
  const outcomeFilter = searchParams.get('outcomeFilter') ?? undefined;
  const overdue = searchParams.get('overdue') === 'true';
  const outcomeImpliesStatus = isStatusImplyingOutcome(outcomeFilter);

  return {
    page: 1,
    filters: {
      status: overdue ? 'open' : outcomeImpliesStatus ? undefined : (statusParam ?? 'open'),
      severity: searchParams.get('severity') ?? undefined,
      repoFullName: searchParams.get('repoFullName') ?? undefined,
      outcomeFilter,
      overdue: overdue || undefined,
    },
    sortBy: overdue ? 'sla_due_at_asc' : 'severity_desc',
    selectedFinding: null,
    detailDialogOpen: false,
    dismissDialogOpen: false,
    closedDeepLinkId: null,
  };
}

function pageReducer(state: PageState, action: PageAction): PageState {
  switch (action.type) {
    case 'set-page':
      return { ...state, page: action.page };
    case 'set-filters':
      return { ...state, filters: action.filters, page: 1 };
    case 'set-sort':
      return { ...state, sortBy: action.sortBy, page: 1 };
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
  const [state, dispatch] = useReducer(pageReducer, searchParams, createInitialPageState);
  const localAnalysisReservationIdsRef = useRef<Set<string> | null>(null);
  const findingsEnabled = isEnabled === true;
  const slaEnabled = configData?.slaEnabled ?? DEFAULT_SECURITY_CONFIG_VALUES.slaEnabled;
  const effectiveSortBy = slaEnabled ? state.sortBy : 'severity_desc';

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

  const parsedStatus = SecurityFindingStatusSchema.safeParse(state.filters.status);
  const parsedSeverity = SecuritySeveritySchema.safeParse(state.filters.severity);
  const parsedOutcome = OutcomeFilterSchema.safeParse(state.filters.outcomeFilter);
  const findingsQueryParams = {
    status: parsedStatus.success ? parsedStatus.data : undefined,
    severity: parsedSeverity.success ? parsedSeverity.data : undefined,
    outcomeFilter: parsedOutcome.success ? parsedOutcome.data : undefined,
    overdue: slaEnabled ? state.filters.overdue : undefined,
    sortBy: effectiveSortBy,
    repoFullName: state.filters.repoFullName,
    limit: PAGE_SIZE,
    offset: (state.page - 1) * PAGE_SIZE,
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
          repoFullName: state.filters.repoFullName,
        })
      : trpc.securityAgent.getLastSyncTime.queryOptions({
          repoFullName: state.filters.repoFullName,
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
    onInvalidate: invalidation => {
      if (isOrg) {
        const ownerInput = { organizationId: organizationId ?? '' };
        if (invalidation.listFindings) {
          void queryClient.invalidateQueries({
            queryKey: trpc.organizations.securityAgent.listFindings.queryKey(ownerInput),
          });
        }
        if (invalidation.stats) {
          void queryClient.invalidateQueries({
            queryKey: trpc.organizations.securityAgent.getStats.queryKey(ownerInput),
          });
        }
        return;
      }
      if (invalidation.listFindings) {
        void queryClient.invalidateQueries({
          queryKey: trpc.securityAgent.listFindings.queryKey(),
        });
      }
      if (invalidation.stats) {
        void queryClient.invalidateQueries({
          queryKey: trpc.securityAgent.getStats.queryKey(),
        });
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

  const handleFiltersChange = (filters: Filters) => {
    trackUiInteraction('findings_filtered');
    dispatch({ type: 'set-filters', filters });
  };

  const handleSortByChange = (sortBy: SecurityFindingSortBy) => {
    trackUiInteraction('findings_filtered');
    dispatch({ type: 'set-sort', sortBy });
  };

  const basePath = isOrg ? `/organizations/${organizationId}/security-agent` : '/security-agent';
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

  const stats = statsData ?? {
    total: 0,
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    open: 0,
    fixed: 0,
    ignored: 0,
  };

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
        page={state.page}
        pageSize={PAGE_SIZE}
        onPageChange={page => dispatch({ type: 'set-page', page })}
        onFindingClick={finding => dispatch({ type: 'open-detail', finding })}
        onSync={handleSync}
        state={{
          isSyncing,
          isLoading: isLoadingFindings,
          isEnabled: isEnabled ?? false,
          hasIntegration,
        }}
        filters={state.filters}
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
