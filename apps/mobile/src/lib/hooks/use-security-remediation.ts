// Remediation write hooks for a security finding: start, retry, and cancel.
// Split out of `use-security-findings.ts` (which keeps the finding queries and
// the dismiss hook) so each file stays under the max-lines limit.
import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { hashKey, useMutation, useQueryClient } from '@tanstack/react-query';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { i18n } from '@/i18n';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { MUTATE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { announceTrialRefusal } from '@/lib/refusal-toast';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { type SecurityAnalysis } from '@/lib/security-agent';
import { getRemediationUnavailableKey } from '@/lib/security-agent-copy';
import { localizedSecurityMarkerMessage } from '@/lib/security-agent-ledger';
import { useBillingAction, useCanManageBilling } from '@/lib/trial-refusal';
import { trpcClient, useTRPC } from '@/lib/trpc';

async function invalidateRemediationQueries(
  deps: {
    trpc: ReturnType<typeof useTRPC>;
    queryClient: ReturnType<typeof useQueryClient>;
  },
  target: { scope: string; findingId: string }
): Promise<void> {
  const { trpc, queryClient } = deps;
  const { scope, findingId } = target;
  if (isPersonalSecurityScope(scope)) {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.securityAgent.getAnalysis.queryKey({ findingId }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.securityAgent.getFinding.queryKey({ id: findingId }),
      }),
      queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getDashboardStats.queryKey() }),
    ]);
    scheduleCacheMaintenance(() => {
      void reconcileFirstPage(queryClient, trpc.securityAgent.listFindings.queryKey());
    });
    return;
  }
  const ownerInput = { organizationId: scope };
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: trpc.organizations.securityAgent.getAnalysis.queryKey({
        ...ownerInput,
        findingId,
      }),
    }),
    queryClient.invalidateQueries({
      queryKey: trpc.organizations.securityAgent.getFinding.queryKey({
        ...ownerInput,
        id: findingId,
      }),
    }),
    queryClient.invalidateQueries({
      queryKey: trpc.organizations.securityAgent.getDashboardStats.queryKey(ownerInput),
    }),
  ]);
  scheduleCacheMaintenance(() => {
    void reconcileFirstPage(
      queryClient,
      trpc.organizations.securityAgent.listFindings.queryKey(ownerInput)
    );
  });
}

export function useStartSecurityRemediation(scope: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // The scope is the organization id in an organization scope, so the
  // rejection's copy and the step it offers follow this reader's role in the
  // organization the remediation runs under.
  const canManageBilling = useCanManageBilling(scope);
  const billingAction = useBillingAction(scope);
  return useMutation({
    ...MUTATE_WHILE_OFFLINE,
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: Parameters<typeof trpcClient.securityAgent.startRemediation.mutate>[0]) =>
      isPersonalSecurityScope(scope)
        ? trpcClient.securityAgent.startRemediation.mutate(vars)
        : trpcClient.organizations.securityAgent.startRemediation.mutate({
            organizationId: scope,
            ...vars,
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
      if (!result.queued) {
        announcingToast.error(
          i18n.t(
            getRemediationUnavailableKey(result.reason) ?? 'securityAgent.remediation.unavailable'
          )
        );
      } else {
        announcingToast.success(i18n.t('securityAgent.remediation.queued'));
      }
      await invalidateRemediationQueries(
        { trpc, queryClient },
        { scope, findingId: vars.findingId }
      );
    },
  });
}

export function useRetrySecurityRemediation(scope: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // Same scope-as-organization-id role read as the start above.
  const canManageBilling = useCanManageBilling(scope);
  const billingAction = useBillingAction(scope);
  return useMutation({
    ...MUTATE_WHILE_OFFLINE,
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: Parameters<typeof trpcClient.securityAgent.retryRemediation.mutate>[0]) =>
      isPersonalSecurityScope(scope)
        ? trpcClient.securityAgent.retryRemediation.mutate(vars)
        : trpcClient.organizations.securityAgent.retryRemediation.mutate({
            organizationId: scope,
            ...vars,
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
      if (!result.queued) {
        announcingToast.error(
          i18n.t(
            getRemediationUnavailableKey(result.reason) ?? 'securityAgent.remediation.unavailable'
          )
        );
      } else {
        announcingToast.success(i18n.t('securityAgent.remediation.retryQueued'));
      }
      await invalidateRemediationQueries(
        { trpc, queryClient },
        { scope, findingId: vars.findingId }
      );
    },
  });
}

function getSecurityAnalysisQueryKey(
  trpc: ReturnType<typeof useTRPC>,
  scope: string,
  findingId: string
) {
  return isPersonalSecurityScope(scope)
    ? trpc.securityAgent.getAnalysis.queryKey({ findingId })
    : trpc.organizations.securityAgent.getAnalysis.queryKey({ organizationId: scope, findingId });
}

// cancelRemediation resolves synchronously (no background command to track),
// so — unlike start/retry — we invalidate the affected queries ourselves
// once the immediate result comes back. Reuses invalidateRemediationQueries
// (the same helper start/retry use) so the analysis query — the one that
// actually owns remediationAttempts — is never left stale, which the
// hand-rolled invalidation list here used to miss.
export function useCancelSecurityRemediation(scope: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // Same scope-as-organization-id role read as start/retry above: the
  // rejection's copy and the step it offers follow this reader's role in the
  // organization the cancel runs under.
  const canManageBilling = useCanManageBilling(scope);
  const billingAction = useBillingAction(scope);
  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and report the failure through the same refusal toast as start/retry, so
  // an unrelated failure keeps its own copy and no step.
  return useMutation({
    ...MUTATE_WHILE_OFFLINE,
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { attemptId: string; findingId: string }) =>
      isPersonalSecurityScope(scope)
        ? trpcClient.securityAgent.cancelRemediation.mutate({ attemptId: vars.attemptId })
        : trpcClient.organizations.securityAgent.cancelRemediation.mutate({
            organizationId: scope,
            attemptId: vars.attemptId,
          }),
    onMutate: async vars => {
      const analysisQueryKey = getSecurityAnalysisQueryKey(trpc, scope, vars.findingId);
      await queryClient.cancelQueries({ queryKey: analysisQueryKey });
      const generation = nextMutationGeneration(hashKey(analysisQueryKey));
      const previous = queryClient.getQueryData<SecurityAnalysis>(analysisQueryKey);
      queryClient.setQueryData<SecurityAnalysis>(analysisQueryKey, old =>
        old
          ? {
              ...old,
              remediationAttempts: old.remediationAttempts.map(attempt =>
                attempt.id === vars.attemptId
                  ? { ...attempt, cancellationRequestedAt: new Date().toISOString() }
                  : attempt
              ),
            }
          : old
      );
      return { previous, analysisQueryKey, generation };
    },
    onError: (error, _vars, context) => {
      if (
        context?.previous &&
        isLatestMutationGeneration(hashKey(context.analysisQueryKey), context.generation)
      ) {
        queryClient.setQueryData(context.analysisQueryKey, context.previous);
      }
      // The marker copy already follows this reader; only the trial refusal
      // adds the plan step, and only for a role that can take it.
      announceTrialRefusal(
        localizedSecurityMarkerMessage(error, canManageBilling) ?? error.message,
        billingAction,
        isTrialExpiredRefusal(error)
      );
    },
    onSuccess: result => {
      // 'cancellation_requested' means the attempt was already running and
      // was only asked to stop — it may still finish and produce a PR.
      announcingToast.success(
        result.status === 'cancellation_requested'
          ? i18n.t('securityAgent.remediation.cancellationRequested')
          : i18n.t('securityAgent.remediation.cancelled')
      );
    },
    onSettled: async (_result, _error, vars) => {
      await invalidateRemediationQueries(
        { trpc, queryClient },
        { scope, findingId: vars.findingId }
      );
    },
  });
}
