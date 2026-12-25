import {
  getNextSecurityFindingsOffset,
  isActiveRemediationStatus,
  isPersonalSecurityScope,
} from '@kilocode/app-shared/security-agent';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { trackSecurityAgentCommand } from '@/lib/hooks/use-security-agent-commands';
import { announceTrialRefusal } from '@/lib/refusal-toast';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import {
  localizedSecurityMarkerMessage,
  mapSecurityDismissOperationError,
  securityRetainsOperationKey,
} from '@/lib/security-agent-ledger';
import { useHoistedOperationKey } from '@/lib/operation-key';
import {
  reconcileFirstPage,
  tagInfiniteQueryPageError,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { usePausedReadRetry } from '@/lib/query/retry-paused-read';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { MUTATE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { type SecurityAnalysis } from '@/lib/security-agent';
import { useBillingAction, useCanManageBilling } from '@/lib/trial-refusal';
import { trpcClient, useTRPC } from '@/lib/trpc';

// Personal and org procedures resolve to nominally distinct tRPC option
// types even when structurally identical, so we always call both hooks (one
// disabled) and return whichever is active. See use-code-reviewer.ts:32.

export type ListFindingsFilters = Parameters<typeof trpcClient.securityAgent.listFindings.query>[0];

type SecurityFindingsPage = Awaited<ReturnType<typeof trpcClient.securityAgent.listFindings.query>>;

export function buildSecurityFindingsQueryKey(
  trpc: ReturnType<typeof useTRPC>,
  scope: string,
  filters: ListFindingsFilters
) {
  const isPersonal = isPersonalSecurityScope(scope);
  const baseQueryKey = isPersonal
    ? trpc.securityAgent.listFindings.queryKey()
    : trpc.organizations.securityAgent.listFindings.queryKey({ organizationId: scope });
  return [...baseQueryKey, filters];
}

/**
 * Build the findings-list infinite-query options. Kept as a pure builder so
 * the retention bound is testable without mounting the hook.
 */
export function buildSecurityFindingsQueryOptions(
  trpc: ReturnType<typeof useTRPC>,
  scope: string,
  filters: ListFindingsFilters
) {
  const isPersonal = isPersonalSecurityScope(scope);

  return withInfiniteRetention({
    queryKey: buildSecurityFindingsQueryKey(trpc, scope, filters),
    initialPageParam: filters.offset ?? 0,
    queryFn: async ({ pageParam }: { pageParam: number }) => {
      try {
        return isPersonal
          ? await trpcClient.securityAgent.listFindings.query({ ...filters, offset: pageParam })
          : await trpcClient.organizations.securityAgent.listFindings.query({
              organizationId: scope,
              ...filters,
              offset: pageParam,
            });
      } catch (error) {
        throw tagInfiniteQueryPageError(error, pageParam);
      }
    },
    // Derive the next offset from the last page's own offset, not by summing
    // the retained `pages` array. `maxPages` trims the oldest page once the
    // bound is exceeded, so summing `pages` undercounts and would repeat the
    // same offset forever. `lastPageParam` is monotonic and trim-safe.
    getNextPageParam: (
      lastPage: SecurityFindingsPage,
      _pages: SecurityFindingsPage[],
      lastPageParam: number
    ) =>
      getNextSecurityFindingsOffset(lastPageParam, lastPage.findings.length, lastPage.totalCount),
  });
}

export function useSecurityFindings(scope: string, filters: ListFindingsFilters) {
  const trpc = useTRPC();

  return useInfiniteQuery(buildSecurityFindingsQueryOptions(trpc, scope, filters));
}

/**
 * Refresh only page one of this list through the shared reconcile path, keeping
 * the retained pages on screen until page one arrives. Reconciles only this
 * exact filter key so a retry cannot invalidate cached sibling filter variants.
 */
export function useSecurityFindingsFirstPageRefetch(scope: string, filters: ListFindingsFilters) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const queryKey = useMemo(
    () => buildSecurityFindingsQueryKey(trpc, scope, filters),
    [trpc, scope, filters]
  );
  return useCallback(
    () => reconcileFirstPage(queryClient, queryKey, { exact: true }),
    [queryClient, queryKey]
  );
}

export function useSecurityFinding(scope: string, id: string) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getFinding.queryOptions({ id }),
    enabled: isPersonalSecurityScope(scope),
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getFinding.queryOptions({ organizationId: scope, id }),
    enabled: !isPersonalSecurityScope(scope),
  });
  return isPersonalSecurityScope(scope) ? personal : organization;
}

/** Deliberate retry for the one paused finding read, keyed exactly as above. */
export function useRetrySecurityFinding(scope: string, id: string) {
  const trpc = useTRPC();
  const queryKey = isPersonalSecurityScope(scope)
    ? trpc.securityAgent.getFinding.queryKey({ id })
    : trpc.organizations.securityAgent.getFinding.queryKey({ organizationId: scope, id });
  return usePausedReadRetry(queryKey);
}

/** Deliberate retry for the one paused analysis read, keyed exactly as below. */
export function useRetrySecurityAnalysis(scope: string, findingId: string) {
  const trpc = useTRPC();
  const queryKey = isPersonalSecurityScope(scope)
    ? trpc.securityAgent.getAnalysis.queryKey({ findingId })
    : trpc.organizations.securityAgent.getAnalysis.queryKey({ organizationId: scope, findingId });
  return usePausedReadRetry(queryKey);
}

const ANALYSIS_POLL_INTERVAL_MS = 3000;

// Poll only while there's something in flight: analysis still running, or a
// remediation attempt still active. Mirrors FindingDetailDialog.tsx's
// pollWhileActive and use-code-reviews.ts's refetchInterval convention.
function isSecurityAnalysisActive(data: SecurityAnalysis | undefined): boolean {
  if (!data) {
    return false;
  }
  if (data.status === 'pending' || data.status === 'running') {
    return true;
  }
  return data.remediationAttempts.some(attempt => isActiveRemediationStatus(attempt.status));
}

/**
 * The finding's analysis. Pass `enabled: false` while no surface reads it: the
 * query polls every `ANALYSIS_POLL_INTERVAL_MS` while a run is active, so an
 * idle tab must not keep it awake.
 */
export function useSecurityAnalysis(scope: string, findingId: string, enabled = true) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getAnalysis.queryOptions({ findingId }),
    enabled: enabled && isPersonalSecurityScope(scope),
    refetchInterval: query =>
      isSecurityAnalysisActive(query.state.data) ? ANALYSIS_POLL_INTERVAL_MS : false,
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getAnalysis.queryOptions({
      organizationId: scope,
      findingId,
    }),
    enabled: enabled && !isPersonalSecurityScope(scope),
    refetchInterval: query =>
      isSecurityAnalysisActive(query.state.data) ? ANALYSIS_POLL_INTERVAL_MS : false,
  });
  return isPersonalSecurityScope(scope) ? personal : organization;
}

// No hook-level onError toast: dismiss-finding-screen.tsx is the sole caller
// and is a form sheet that stays open on failure — it renders
// `dismissFinding.isError` inline above the confirm button instead (P2).

/**
 * Intent fingerprint for a finding dismissal (P1-A-08e): a form edit or a
 * scope change is a new intent.
 */
export function dismissFindingIntentFingerprint(
  scope: string,
  vars: Parameters<typeof trpcClient.securityAgent.dismissFinding.mutate>[0]
): string {
  return JSON.stringify({
    resource: [scope],
    findingId: vars.findingId,
    reason: vars.reason,
    comment: vars.comment,
  });
}

export function useDismissSecurityFinding(scope: string) {
  const queryClient = useQueryClient();
  const { getKey, rotateKey } = useHoistedOperationKey();
  // The scope is the organization id for an organization scope, so the
  // dismissal's copy follows this reader's role in the organization it acts on.
  const canManageBilling = useCanManageBilling(scope);
  return useMutation({
    ...MUTATE_WHILE_OFFLINE,
    mutationFn: async (
      vars: Parameters<typeof trpcClient.securityAgent.dismissFinding.mutate>[0]
    ) => {
      const operationKey = getKey(dismissFindingIntentFingerprint(scope, vars));
      try {
        const result = isPersonalSecurityScope(scope)
          ? await trpcClient.securityAgent.dismissFinding.mutate({ ...vars, operationKey })
          : await trpcClient.organizations.securityAgent.dismissFinding.mutate({
              organizationId: scope,
              ...vars,
              operationKey,
            });
        rotateKey();
        return result;
      } catch (error) {
        if (!securityRetainsOperationKey(error)) {
          rotateKey();
        }
        // Map the raw `operation_in_progress` CONFLICT marker onto retryable
        // dismissal copy before the form renders it inline (P2).
        throw mapSecurityDismissOperationError(error, canManageBilling);
      }
    },
    onSuccess: result => {
      if (result.commandId) {
        trackSecurityAgentCommand(queryClient, scope, result.commandId);
      }
    },
  });
}

export function useStartSecurityAnalysis(scope: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // The scope is the organization id in an organization scope, so the
  // rejection's copy and the step it offers follow this reader's role in the
  // organization the analysis runs under.
  const canManageBilling = useCanManageBilling(scope);
  const billingAction = useBillingAction(scope);
  return useMutation({
    ...MUTATE_WHILE_OFFLINE,
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: Parameters<typeof trpcClient.securityAgent.startAnalysis.mutate>[0]) =>
      isPersonalSecurityScope(scope)
        ? trpcClient.securityAgent.startAnalysis.mutate({ ...vars, forceSandbox: true })
        : trpcClient.organizations.securityAgent.startAnalysis.mutate({
            organizationId: scope,
            ...vars,
            forceSandbox: true,
          }),
    onError: error => {
      // The marker copy already follows this reader; only the trial refusal
      // adds the plan step, and only for a role that can take it.
      announceTrialRefusal(
        localizedSecurityMarkerMessage(error, canManageBilling) ?? error.message,
        billingAction,
        isTrialExpiredRefusal(error)
      );
    },
    onSuccess: async (result, vars) => {
      if (result.commandId) {
        trackSecurityAgentCommand(queryClient, scope, result.commandId);
      }
      if (isPersonalSecurityScope(scope)) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.securityAgent.getAnalysis.queryKey({ findingId: vars.findingId }),
          }),
          queryClient.invalidateQueries({
            queryKey: trpc.securityAgent.getFinding.queryKey({ id: vars.findingId }),
          }),
        ]);
        scheduleCacheMaintenance(() => {
          void reconcileFirstPage(queryClient, trpc.securityAgent.listFindings.queryKey());
        });
        return;
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getAnalysis.queryKey({
            organizationId: scope,
            findingId: vars.findingId,
          }),
        }),
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getFinding.queryKey({
            organizationId: scope,
            id: vars.findingId,
          }),
        }),
      ]);
      scheduleCacheMaintenance(() => {
        void reconcileFirstPage(
          queryClient,
          trpc.organizations.securityAgent.listFindings.queryKey({ organizationId: scope })
        );
      });
    },
  });
}
