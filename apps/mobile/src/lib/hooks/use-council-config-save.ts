import { useEffect } from 'react';
import { hashKey, useMutation, useQueryClient } from '@tanstack/react-query';

import { i18n } from '@/i18n';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  type CouncilConfig,
  type ReviewConfigData,
  type ReviewerPlatform,
} from '@/lib/code-reviewer-config';
import { defaultCouncilConfig } from '@/lib/code-reviewer-council';
import { chainAccountSave } from '@/lib/hooks/account-save-chain';
import {
  type CouncilSaveState,
  type CouncilSaveVars,
  getCouncilSaveSender,
  isCouncilSaveEpochCurrent,
  projectedCouncilState,
  reconcilePendingCouncilSave,
  releaseCouncilSave,
  sameCouncilState,
  scheduleCouncilSend,
} from '@/lib/hooks/council-save-senders';
import { notifyReviewConfigSaveState } from '@/lib/hooks/review-config-save-senders';
import { settleReviewerWrite } from '@/lib/hooks/reviewer-settled-refresh';
import { useReviewerBillingRefusal } from '@/lib/hooks/reviewer-refusal';
import { trpcClient } from '@/lib/trpc';

import {
  announceReviewerSaveFailure,
  useReviewConfigCacheReader,
  useReviewConfigQueryKey,
} from './use-code-reviewer';

type CouncilSaveResult = Awaited<
  ReturnType<typeof trpcClient.organizations.reviewAgent.patchReviewConfig.mutate>
>;

// Reservations made synchronously when a council save is dispatched, keyed by
// the dispatched vars so the mutation pipeline can await the already-registered
// save-chain slot instead of registering a second one behind a reviewer toggle.
const councilChainReservations = new WeakMap<CouncilSaveVars, Promise<CouncilSaveResult>>();

function useSaveCouncilConfig(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  const senderKey = `${scope}:${platform}`;
  const refusal = useReviewerBillingRefusal(scope);

  const sendCouncil = async (vars: CouncilSaveVars) => {
    if (!isCouncilSaveEpochCurrent(vars.authEpoch)) {
      throw new Error('Council save belongs to an inactive account');
    }
    const result = await trpcClient.organizations.reviewAgent.patchReviewConfig.mutate({
      organizationId: scope,
      platform,
      ...vars.patch,
    });
    if (!isCouncilSaveEpochCurrent(vars.authEpoch)) {
      throw new Error('Council save belongs to an inactive account');
    }
    if (!result.success) {
      throw new Error(i18n.t('codeReviewer.configSaveFailed'));
    }
    return result;
  };

  const reserveChain = (vars: CouncilSaveVars) => {
    if (councilChainReservations.has(vars)) {
      return;
    }
    const reservation = chainAccountSave(senderKey, () => sendCouncil(vars));
    councilChainReservations.set(vars, reservation);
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
    mutationFn: (vars: CouncilSaveVars) => {
      const reservation = councilChainReservations.get(vars);
      if (reservation !== undefined) {
        return reservation;
      }
      return chainAccountSave(senderKey, () => sendCouncil(vars));
    },
    onError: (error, vars) => {
      if (!isCouncilSaveEpochCurrent(vars.authEpoch)) {
        return;
      }
      const sender = getCouncilSaveSender(senderKey, vars.authEpoch);
      releaseCouncilSave(sender, vars, false);
      // Roll back only when no newer toggle superseded this failed save and no
      // later save is still in flight. Otherwise keep the pending intent and
      // let it fill in any field the failed patch carried that a later in-flight
      // save did not resend, so the mutation chain can reach the intended state.
      if (
        sender.inFlight.length === 0 &&
        sender.pendingState !== null &&
        sameCouncilState(sender.pendingState, vars.optimisticState)
      ) {
        const serverState = sender.serverState;
        if (serverState !== null) {
          queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
            old
              ? {
                  ...old,
                  council: serverState.storedCouncil,
                  councilEnabledRepositoryIds: serverState.councilEnabledRepositoryIds,
                }
              : old
          );
        }
        sender.pendingState = null;
        notifyReviewConfigSaveState();
      } else {
        reconcilePendingCouncilSave(sender);
      }
      // Same reason as the full config save: the server's sentence is English
      // and may name a refusal the app explains itself.
      announceReviewerSaveFailure(error, i18n.t('codeReviewer.configSaveFailed'), refusal);
    },
    onSuccess: (_result, vars) => {
      if (!isCouncilSaveEpochCurrent(vars.authEpoch)) {
        return;
      }
      const sender = getCouncilSaveSender(senderKey, vars.authEpoch);
      releaseCouncilSave(sender, vars, true);
      // Clear the pending intent only when the confirmed server state matches
      // it and no later save is still in flight; a newer toggle, an earlier
      // failed field the later save did not resend, or an older in-flight
      // response keeps its own pending send alive.
      reconcilePendingCouncilSave(sender);
    },
    onSettled: async (_data, _error, vars) => {
      if (!isCouncilSaveEpochCurrent(vars.authEpoch)) {
        return;
      }
      await settleReviewerWrite(queryClient, scope, queryKey);
    },
  });
  return { mutation, reserveChain };
}

/**
 * Returns council write helpers that apply optimistic cache updates immediately
 * and coalesce rapid edits into one trailing-edge debounced PATCH keyed on
 * scope+platform.
 */
export function useCouncilConfigSave(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  const senderKey = `${scope}:${platform}`;
  const readConfig = useReviewConfigCacheReader(scope, platform);
  const { mutation: save, reserveChain } = useSaveCouncilConfig(scope, platform);
  const epoch = currentAuthEpoch();

  // The mutate trigger is published only while the mount's epoch is current.
  if (isCouncilSaveEpochCurrent(epoch)) {
    const sender = getCouncilSaveSender(senderKey, epoch);
    sender.mutate = vars => {
      reserveChain(vars);
      save.mutate(vars);
    };
    sender.mutateAsync = async vars => {
      reserveChain(vars);
      await save.mutateAsync(vars);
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
      const fetched = event.action.data as ReviewConfigData | undefined;
      if (fetched === undefined) {
        return;
      }
      if (!isCouncilSaveEpochCurrent(epoch)) {
        return;
      }
      const sender = getCouncilSaveSender(senderKey, epoch);
      const storedCouncil = fetched.council ?? null;
      const effectiveCouncil = storedCouncil ?? defaultCouncilConfig();
      const fetchedIds = fetched.councilEnabledRepositoryIds;
      const fetchedState: CouncilSaveState = {
        council: effectiveCouncil,
        councilEnabledRepositoryIds: fetchedIds,
      };
      sender.serverState = {
        council: effectiveCouncil,
        storedCouncil,
        councilEnabledRepositoryIds: fetchedIds,
      };
      notifyReviewConfigSaveState();
      const pending = sender.pendingState;
      if (pending === null) {
        return;
      }
      if (!sameCouncilState(pending, fetchedState)) {
        // Re-apply the user's pending intent over the refetched snapshot so the
        // edit stays visible until it reaches the server.
        queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
          old
            ? {
                ...old,
                council: pending.council,
                councilEnabledRepositoryIds: pending.councilEnabledRepositoryIds,
              }
            : old
        );
      }
      // A refetch is a confirmed snapshot, but in-flight saves will move the
      // server past it; compare the intent against that projected target so a
      // revert made while a save is pending is not cleared against the old
      // snapshot.
      const expected = projectedCouncilState(sender) ?? fetchedState;
      if (!sameCouncilState(pending, expected)) {
        // The projected target differs from the intent; reschedule the send so
        // the edit reaches the server after the in-flight saves settle.
        scheduleCouncilSend(sender);
      } else if (sender.inFlight.length === 0) {
        // The intent now matches the confirmed snapshot and nothing is in
        // flight, so clear it rather than mistaking it for live user intent.
        sender.pendingState = null;
        notifyReviewConfigSaveState();
      }
    });
    // eslint-disable-next-line react/exhaustive-deps -- queryKey is derived from queryKeyHash; re-subscribing on every render would churn the cache listener
  }, [queryClient, queryKeyHash, senderKey, epoch]);

  const commit = (next: CouncilSaveState) => {
    if (!isCouncilSaveEpochCurrent(epoch)) {
      return;
    }
    const sender = getCouncilSaveSender(senderKey, epoch);
    if (sender.serverState === null) {
      const current = readConfig();
      const storedCouncil = current?.council ?? null;
      sender.serverState = {
        council: storedCouncil ?? defaultCouncilConfig(),
        storedCouncil,
        councilEnabledRepositoryIds: current?.councilEnabledRepositoryIds ?? [],
      };
    }
    sender.pendingState = next;
    notifyReviewConfigSaveState();
    queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
      old
        ? {
            ...old,
            council: next.council,
            councilEnabledRepositoryIds: next.councilEnabledRepositoryIds,
          }
        : old
    );
    scheduleCouncilSend(sender);
  };

  const writeCouncil = (next: CouncilConfig) => {
    const current = readConfig();
    commit({
      council: next,
      councilEnabledRepositoryIds: current?.councilEnabledRepositoryIds ?? [],
    });
  };

  const setCouncilEnabled = (value: boolean) => {
    const current = readConfig();
    const council = current?.council ?? defaultCouncilConfig();
    commit({
      council: { ...council, enabled: value },
      // Turning council off clears the opt-in list in the same patch: keeping
      // the ids would reactivate every repository the user had opted in when
      // the switch went back on.
      councilEnabledRepositoryIds: value ? (current?.councilEnabledRepositoryIds ?? []) : [],
    });
  };

  const setRepositoryEnabled = (repositoryId: number | string, value: boolean) => {
    const current = readConfig();
    const storedCouncil = current?.council ?? null;
    const council = storedCouncil ?? defaultCouncilConfig();
    const ids = current?.councilEnabledRepositoryIds ?? [];
    const nextIds = value
      ? [...new Set([...ids, repositoryId])]
      : ids.filter(existing => existing !== repositoryId);
    commit({
      // An opt-in only runs against a stored council, so the write that adds
      // one while no council is stored also carries an enabled council config.
      council: storedCouncil === null ? { ...council, enabled: true } : council,
      councilEnabledRepositoryIds: nextIds,
    });
  };

  return { writeCouncil, setCouncilEnabled, setRepositoryEnabled };
}
