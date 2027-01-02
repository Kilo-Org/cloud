import { useEffect } from 'react';
import { hashKey, useMutation, useQueryClient } from '@tanstack/react-query';

import { i18n } from '@/i18n';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { type ReviewConfigData, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import {
  getRepoSelectionSender,
  isRepoSelectionEpochCurrent,
  reconcilePendingRepoSelection,
  releaseRepoSelectionSave,
  type RepoSelectionSaveVars,
  sameSelection,
  scheduleSend,
} from '@/lib/hooks/repo-selection-senders';
import { notifyReviewConfigSaveState } from '@/lib/hooks/review-config-save-senders';
import { useReviewerBillingRefusal } from '@/lib/hooks/reviewer-refusal';
import { chainAccountSave } from '@/lib/hooks/account-save-chain';
import { settleReviewerWrite } from '@/lib/hooks/reviewer-settled-refresh';
import { trpcClient } from '@/lib/trpc';

import {
  announceReviewerSaveFailure,
  gitLabWebhookWarningQueryKey,
  isPersonal,
  reconcileGitLabSkippedRepositories,
  toNumericRepositoryIds,
  toPersonalPlatform,
  useReviewConfigCacheReader,
  useReviewConfigQueryKey,
} from './use-code-reviewer';

type RepoSelectionSaveResult =
  | Awaited<ReturnType<typeof trpcClient.personalReviewAgent.patchReviewConfig.mutate>>
  | Awaited<ReturnType<typeof trpcClient.organizations.reviewAgent.patchReviewConfig.mutate>>;

// Reservations made synchronously when a repo delta is dispatched, keyed by
// the dispatched vars so the mutation pipeline can await the already-registered
// save-chain slot instead of registering a second one behind a reviewer toggle.
const repoSelectionChainReservations = new WeakMap<
  RepoSelectionSaveVars,
  Promise<RepoSelectionSaveResult>
>();

/**
 * Sends a `selectedRepositoryDelta` patch without touching the optimistic
 * cache: the delta is a diff, not a config field, so it must never be merged
 * into the cached `ReviewConfigData` the way a full-array `ConfigPatch` is.
 */
function useSaveReviewConfigDelta(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  const webhookWarningQueryKey = gitLabWebhookWarningQueryKey(scope, platform);
  const saveChainKey = `${scope}:${platform}`;
  const refusal = useReviewerBillingRefusal(scope);

  const sendDelta = async (vars: RepoSelectionSaveVars) => {
    // The personal schema only accepts numeric repository IDs (bitbucket,
    // the only string-ID platform, is org-only). Same narrowing as
    // useSaveReviewConfig's full-array path.
    if (!isRepoSelectionEpochCurrent(vars.authEpoch)) {
      throw new Error('Repository selection save belongs to an inactive account');
    }
    const gitlabAutoConfigure =
      platform === 'gitlab' ? ({ autoConfigureWebhooks: true } as const) : ({} as const);
    const result = isPersonal(scope)
      ? await trpcClient.personalReviewAgent.patchReviewConfig.mutate({
          platform: toPersonalPlatform(platform),
          selectedRepositoryDelta: {
            add: toNumericRepositoryIds(vars.add),
            remove: toNumericRepositoryIds(vars.remove),
          },
          ...gitlabAutoConfigure,
        })
      : await trpcClient.organizations.reviewAgent.patchReviewConfig.mutate({
          organizationId: scope,
          platform,
          selectedRepositoryDelta: { add: vars.add, remove: vars.remove },
          ...gitlabAutoConfigure,
        });
    if (!isRepoSelectionEpochCurrent(vars.authEpoch)) {
      throw new Error('Repository selection save belongs to an inactive account');
    }
    if (!result.success) {
      throw new Error(i18n.t('codeReviewer.configSaveFailed'));
    }
    // Same rule as the full selection save: the flag records a sync
    // outcome, so a skipped sync (`webhookSync: null`) leaves the stored
    // warning alone.
    if (platform === 'gitlab' && result.webhookSync !== null) {
      queryClient.setQueryData<boolean>(
        webhookWarningQueryKey,
        result.webhookSync.errors.length > 0
      );
    }
    // Added repositories are selected again, so any skipped-repository
    // notice for them is stale after this save.
    reconcileGitLabSkippedRepositories(queryClient, {
      scope,
      platform,
      selection: { selectedRepositoryIds: vars.add },
    });
    return result;
  };

  const reserveChain = (vars: RepoSelectionSaveVars) => {
    if (repoSelectionChainReservations.has(vars)) {
      return;
    }
    const reservation = chainAccountSave(saveChainKey, () => sendDelta(vars));
    repoSelectionChainReservations.set(vars, reservation);
    // The mutation pipeline normally awaits this reservation; keep an early
    // rejection handled if the mutation never runs its mutationFn.
    void (async () => {
      try {
        await reservation;
      } catch {
        // Reported by the mutation pipeline when it runs.
      }
    })();
  };

  const mutation = useMutation({
    networkMode: 'always',
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: RepoSelectionSaveVars) => {
      const reservation = repoSelectionChainReservations.get(vars);
      if (reservation !== undefined) {
        return reservation;
      }
      return chainAccountSave(saveChainKey, () => sendDelta(vars));
    },
    onError: (error, vars) => {
      if (!isCurrentAuthEpoch(vars.authEpoch)) {
        return;
      }
      const sender = getRepoSelectionSender(saveChainKey, vars.authEpoch);
      // Always drop the settled entry, even while a sign-out attempt is in
      // flight; a failed sign-out keeps this account's sender alive.
      releaseRepoSelectionSave(sender, vars, false);
      const saveActive = isRepoSelectionEpochCurrent(vars.authEpoch);
      // Roll back only when no newer toggle superseded this failed save and no
      // later save is still in flight. A newer toggle's own debounced send
      // reconciles against the unchanged server state, so clobbering it here
      // would lose that selection.
      if (
        saveActive &&
        sender.inFlight.length === 0 &&
        sender.pendingSelection !== null &&
        sameSelection(sender.pendingSelection, vars.optimisticSelection)
      ) {
        const serverSelection = sender.serverSelection;
        if (serverSelection !== null) {
          queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
            old ? { ...old, selectedRepositoryIds: serverSelection } : old
          );
        }
        sender.pendingSelection = null;
        notifyReviewConfigSaveState();
      } else {
        reconcilePendingRepoSelection(sender);
      }
      if (!saveActive) {
        return;
      }
      // Same reason as the full config save: the server's sentence is English
      // and may name a refusal the app explains itself.
      announceReviewerSaveFailure(error, i18n.t('codeReviewer.configSaveFailed'), refusal);
    },
    onSuccess: (_result, vars) => {
      if (!isCurrentAuthEpoch(vars.authEpoch)) {
        return;
      }
      const sender = getRepoSelectionSender(saveChainKey, vars.authEpoch);
      releaseRepoSelectionSave(sender, vars, true);
      // Clear the pending intent only when the confirmed server state matches
      // it and no later save is still in flight; a newer toggle keeps its own
      // pending send alive and a failed earlier delta is resent.
      reconcilePendingRepoSelection(sender);
    },
    onSettled: async (_data, _error, vars) => {
      // The refresh runs only while the save's epoch is current.
      if (!isRepoSelectionEpochCurrent(vars.authEpoch)) {
        return;
      }
      await settleReviewerWrite(queryClient, scope, queryKey);
    },
  });
  return { mutation, reserveChain };
}

/**
 * Returns a `toggleRepo` that applies the optimistic cache update immediately
 * and schedules a trailing-edge 500ms debounced delta send keyed on
 * scope+platform. The delta is computed at send time against the last
 * server-confirmed selection, so no intermediate rapid toggle is lost.
 */
export function useRepoSelectionToggle(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  const senderKey = `${scope}:${platform}`;
  const readConfig = useReviewConfigCacheReader(scope, platform);
  const { mutation: deltaSave, reserveChain } = useSaveReviewConfigDelta(scope, platform);
  const epoch = currentAuthEpoch();

  // The mutate trigger is published only while the mount's epoch is current.
  if (isRepoSelectionEpochCurrent(epoch)) {
    const sender = getRepoSelectionSender(senderKey, epoch);
    sender.mutate = vars => {
      reserveChain(vars);
      deltaSave.mutate(vars);
    };
    sender.mutateAsync = async vars => {
      reserveChain(vars);
      await deltaSave.mutateAsync(vars);
    };
  }
  const queryKeyHash = hashKey(queryKey);

  useEffect(() => {
    const queryCache = queryClient.getQueryCache();
    return queryCache.subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'success') {
        return;
      }
      // Our own optimistic setQueryData also dispatches a success action with
      // `manual: true`; only a real fetch (refetch) resyncs the baseline.
      if (event.action.manual) {
        return;
      }
      if (event.query.queryHash !== queryKeyHash) {
        return;
      }
      const fetched = (event.action.data as ReviewConfigData | undefined)?.selectedRepositoryIds;
      if (fetched === undefined) {
        return;
      }
      // The resync runs only while the mount's epoch is current.
      if (!isRepoSelectionEpochCurrent(epoch)) {
        return;
      }
      // Resync the baseline with the refetched server selection. If a user
      // toggle is still pending and differs from the fetched state, re-apply
      // it to the cache and re-schedule the send so the toggle reaches the
      // server and stays visible.
      const refetchedSender = getRepoSelectionSender(senderKey, epoch);
      refetchedSender.serverSelection = fetched;
      notifyReviewConfigSaveState();
      const pending = refetchedSender.pendingSelection;
      if (pending !== null && !sameSelection(pending, fetched)) {
        queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
          old ? { ...old, selectedRepositoryIds: pending } : old
        );
        scheduleSend(refetchedSender);
      }
    });
    // eslint-disable-next-line react/exhaustive-deps -- queryKey is derived from queryKeyHash; re-subscribing on every render would churn the cache listener
  }, [queryClient, queryKeyHash, senderKey, epoch]);

  return (id: number | string) => {
    // The toggle writes only while its epoch is current.
    if (!isRepoSelectionEpochCurrent(epoch)) {
      return;
    }
    const current = readConfig()?.selectedRepositoryIds ?? [];
    const next = current.includes(id)
      ? current.filter(existing => existing !== id)
      : [...current, id];

    const currentSender = getRepoSelectionSender(senderKey, epoch);
    // First toggle: the pre-optimistic cache is the server-confirmed value.
    currentSender.serverSelection ??= current;
    currentSender.pendingSelection = next;
    notifyReviewConfigSaveState();

    queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
      old ? { ...old, selectedRepositoryIds: next } : old
    );

    scheduleSend(currentSender);
  };
}
