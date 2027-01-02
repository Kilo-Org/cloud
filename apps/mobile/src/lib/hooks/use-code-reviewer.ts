/* eslint-disable max-lines -- config save and reviewer toggle hooks share optimistic rollback, audit settle, and auth-epoch fences in one module */
import { useEffect, useSyncExternalStore } from 'react';
import {
  hashKey,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';

import { isPersonalReviewPlatform } from '@kilocode/app-shared/code-review';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  type ConfigPatch,
  isPersonal,
  PERSONAL_SCOPE,
  type ReviewConfigData,
  type ReviewerPlatform,
  toPersonalPlatform,
} from '@/lib/code-reviewer-config';
import { reviewerSaveFailure } from '@/lib/code-reviewer-save-error';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import {
  organizationGitLabStatusQueryOptions,
  personalGitLabStatusQueryOptions,
  providerStatusOrganizationId,
} from '@/lib/hooks/provider-status-query';
import {
  type ReviewerBillingRefusal,
  useReviewerBillingRefusal,
} from '@/lib/hooks/reviewer-refusal';
import { AccountChangedError, chainAccountSave } from '@/lib/hooks/account-save-chain';
import { settleReviewerWrite } from '@/lib/hooks/reviewer-settled-refresh';
import * as reviewConfigSave from '@/lib/hooks/review-config-save-senders';
import { reportMutationCacheError } from '@/lib/query/mutation-error-reporting';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { pick } from '@/lib/utils';

export { isPersonal, PERSONAL_SCOPE, toPersonalPlatform };
// The scope-to-organization mapping stays published here, so the code-reviewer
// screens and their suites keep importing it from the module they already read.
export { reviewerOrganizationId } from '@/lib/hooks/reviewer-refusal';

type ToggleReviewerResult =
  inferRouterOutputs<MobileRouter>['personalReviewAgent']['toggleReviewAgent'];

export type SkippedGitLabRepository = NonNullable<
  ToggleReviewerResult['skippedRepositories']
>[number];

/**
 * Reports a rejected reviewer-config write with the explanation its reader
 * gets. The organization subscription gate refuses these writes too, so a
 * billing role gets copy that offers the plan step and the step itself next to
 * the copy, while every other failure keeps the bare explanation.
 */
export function announceReviewerSaveFailure(
  error: unknown,
  genericMessage: string,
  refusal: ReviewerBillingRefusal
) {
  if (error instanceof AccountChangedError) {
    return;
  }
  const message = reviewerSaveFailure(error, genericMessage, refusal.canManageBilling).message;
  if (!isTrialExpiredRefusal(error) || refusal.action === undefined) {
    announcingToast.error(message);
    return;
  }
  announcingToast.error(message, {
    action: { label: refusal.action.label, onClick: refusal.action.onPress },
  });
}

// chainAccountSave keys in-flight saves by "scope:platform", so config saves for
// the same reviewer config are never in flight concurrently — each waits
// for the previous one on the same key to settle before running (see
// save-chain.ts). It's module-level there (not per-hook-instance) so it
// holds across remounts of the same screen.

/**
 * Narrows a mixed `number | string` id array down to numeric ids. The
 * personal schema only accepts numeric repository IDs (bitbucket, the only
 * string-ID platform, is org-only), so the personal PATCH path must drop
 * string ids before sending. Shared by the full-array save and the delta
 * save so the two copies of this contract rule cannot drift.
 */
export function toNumericRepositoryIds(ids: (number | string)[]): number[] {
  return ids.filter(
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- distinguishing a number id from a string id in a mixed primitive union has no non-typeof narrowing
    (id): id is number => typeof id === 'number'
  );
}

// Personal and org procedures resolve to nominally distinct tRPC option
// types even when structurally identical, so we can't pick between them
// with a ternary and spread the result — TypeScript treats the branches as
// unrelated. Instead we always call both hooks (one disabled) and return
// whichever is active.

export function useGitHubStatus(scope: string, { enabled = true }: { enabled?: boolean } = {}) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.personalReviewAgent.getGitHubStatus.queryOptions(),
    enabled: enabled && isPersonal(scope),
  });
  const org = useQuery({
    ...trpc.organizations.reviewAgent.getGitHubStatus.queryOptions({ organizationId: scope }),
    enabled: enabled && !isPersonal(scope),
  });
  return isPersonal(scope) ? personal : org;
}

export function useGitHubRepositories(scope: string, enabled: boolean) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.personalReviewAgent.listGitHubRepositories.queryOptions({}),
    enabled: enabled && isPersonal(scope),
  });
  const org = useQuery({
    ...trpc.organizations.reviewAgent.listGitHubRepositories.queryOptions({
      organizationId: scope,
    }),
    enabled: enabled && !isPersonal(scope),
  });
  return isPersonal(scope) ? personal : org;
}

export function useGitLabStatus(scope: string, { enabled = true }: { enabled?: boolean } = {}) {
  const trpc = useTRPC();
  const organizationId = providerStatusOrganizationId(scope);
  const personal = useQuery({
    ...personalGitLabStatusQueryOptions(trpc),
    enabled: enabled && organizationId === null,
  });
  const org = useQuery({
    ...organizationGitLabStatusQueryOptions(trpc, organizationId ?? scope),
    enabled: enabled && organizationId !== null,
  });
  return organizationId === null ? personal : org;
}

export function useGitLabRepositories(scope: string, enabled: boolean) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.personalReviewAgent.listGitLabRepositories.queryOptions({}),
    enabled: enabled && isPersonal(scope),
  });
  const org = useQuery({
    ...trpc.organizations.reviewAgent.listGitLabRepositories.queryOptions({
      organizationId: scope,
    }),
    enabled: enabled && !isPersonal(scope),
  });
  return isPersonal(scope) ? personal : org;
}

/**
 * Single source for both getReviewConfig query-options branches. Keeping the
 * real personal platform while disabled lets reads, cache readers, and writes
 * share one query key on supported platforms; only the unsupported personal
 * Bitbucket combination falls back to a placeholder so a disabled read stays
 * non-throwing.
 */
function buildReviewConfigQueryOptions({
  trpc,
  scope,
  platform,
  enabled,
}: {
  trpc: ReturnType<typeof useTRPC>;
  scope: string;
  platform: ReviewerPlatform;
  enabled: boolean;
}) {
  const personalEnabled = enabled && isPersonal(scope);
  const personalPlatform =
    personalEnabled || isPersonalReviewPlatform(platform) ? toPersonalPlatform(platform) : 'github';
  return {
    personal: {
      ...trpc.personalReviewAgent.getReviewConfig.queryOptions({ platform: personalPlatform }),
      enabled: personalEnabled,
    },
    org: {
      ...trpc.organizations.reviewAgent.getReviewConfig.queryOptions({
        organizationId: scope,
        platform,
      }),
      enabled: enabled && !isPersonal(scope),
    },
  };
}

/**
 * `enabled: false` sends no request. A disabled personal query on a supported
 * platform observes the same cache key as readers and mutations, while a
 * disabled personal Bitbucket read falls back to a placeholder input. Read
 * `data` only while the query is enabled.
 */
export function useReviewConfig(
  scope: string,
  platform: ReviewerPlatform,
  { enabled = true }: { enabled?: boolean } = {}
): UseQueryResult<ReviewConfigData> {
  const trpc = useTRPC();
  const { personal: personalOptions, org: orgOptions } = buildReviewConfigQueryOptions({
    trpc,
    scope,
    platform,
    enabled,
  });
  const personal = useQuery(personalOptions);
  const org = useQuery(orgOptions);
  // The org procedure's inferred type carries a few org/Bitbucket-only
  // fields (manuallyAddedRepositories, reviewMemoryEnabled) beyond our
  // shared ReviewConfigData contract — a strict structural superset, so
  // this narrowing cast is safe (same reasoning as
  // useSaveReviewConfig's getQueryData<ReviewConfigData> below).
  return (isPersonal(scope) ? personal : org) as UseQueryResult<ReviewConfigData>;
}

export function useReviewConfigQueryKey(scope: string, platform: ReviewerPlatform) {
  const trpc = useTRPC();
  const options = buildReviewConfigQueryOptions({ trpc, scope, platform, enabled: true });
  return isPersonal(scope) ? options.personal.queryKey : options.org.queryKey;
}

// Reads the cached config at call time rather than render time, so two
// rapid toggles each compute their "next selection" from the latest
// committed state instead of the same stale render snapshot.
export function useReviewConfigCacheReader(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  return () => queryClient.getQueryData<ReviewConfigData>(queryKey);
}

function isReviewerEpochCurrent(epoch: number): boolean {
  return isCurrentAuthEpoch(epoch) && !isSignOutActive();
}

function assertCurrentReviewerEpoch(epoch: number) {
  if (!isReviewerEpochCurrent(epoch)) {
    throw new AccountChangedError();
  }
}

async function observeReviewerWriteRejection(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // The mutation pipeline reports this failure through its own callbacks.
  }
}

type ObserverOwner = {
  senderKey: string;
  epoch: number;
};

// Tracks which scope+platform+epoch each React Query MutationObserver
// currently renders for, keyed by its stable mutateAsync trigger. A delayed
// save whose originating observer has since switched to another scope runs
// detached instead of replacing the new scope's current mutation.
const saveObserverOwnerByTrigger = new WeakMap<object, ObserverOwner>();

function saveMutationKey(senderKey: string, epoch: number) {
  return ['reviewConfigSave', senderKey, epoch] as const;
}

function toggleMutationKey(senderKey: string, epoch: number) {
  return ['toggleReviewer', senderKey, epoch] as const;
}

function toggleGenerationKey(queryKey: readonly unknown[]): string {
  return `${hashKey(queryKey)}:isEnabled`;
}

function runDetachedCallback(run: () => void): void {
  try {
    run();
  } catch {
    // Match MutationObserver.#notify: one failing per-call callback must not
    // block onSettled or alter the mutation's resolved outcome.
  }
}

type ToggleCallOptions = reviewConfigSave.ReviewConfigSaveCallOptions;

function invokeToggleCallOption(
  callOptions: ToggleCallOptions | undefined,
  phase: 'onSuccess' | 'onError' | 'onSettled',
  ...args: unknown[]
): void {
  const handler = callOptions?.[phase];
  if (handler === undefined) {
    return;
  }
  runDetachedCallback(() => {
    handler(...args);
  });
}

type ToggleMutationContext = {
  previous: ReviewConfigData | undefined;
  generation: number;
  authEpoch: number;
  toggleWrite: boolean;
  senderKey: string;
  scope: string;
  queryKey: readonly unknown[];
  queryClient: QueryClient;
  refusal: ReviewerBillingRefusal;
};

const REVIEWER_TOGGLE_RESERVATION: unique symbol = Symbol('reviewerToggleReservation');

type ToggleVars = { isEnabled: boolean };

type ToggleReservation<Result> = {
  senderKey: string;
  scope: string;
  platform: ReviewerPlatform;
  queryKey: readonly unknown[];
  queryClient: QueryClient;
  refusal: ReviewerBillingRefusal;
  epoch: number;
  toggleWriteBegun: boolean;
  result: Promise<Result>;
  callOptions: ToggleCallOptions | undefined;
  provide: (run: () => Promise<Result>) => void;
  release: () => void;
};

type ReservedToggleVars<Result> = ToggleVars & {
  [REVIEWER_TOGGLE_RESERVATION]?: ToggleReservation<Result>;
};

export function useToggleReviewer(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  const toggleChainKey = `${scope}:${platform}`;
  const refusal = useReviewerBillingRefusal(scope);
  const epoch = currentAuthEpoch();

  const sendToggleReviewer = async (
    target: {
      scope: string;
      platform: ReviewerPlatform;
      epoch: number;
      queryClient: QueryClient;
    },
    isEnabled: boolean
  ) => {
    assertCurrentReviewerEpoch(target.epoch);
    const allowPartialEnable = target.platform === 'gitlab' && isEnabled;
    const result = isPersonal(target.scope)
      ? await trpcClient.personalReviewAgent.toggleReviewAgent.mutate({
          platform: toPersonalPlatform(target.platform),
          isEnabled,
          ...(allowPartialEnable ? { allowPartialEnable: true } : {}),
        })
      : await trpcClient.organizations.reviewAgent.toggleReviewAgent.mutate({
          organizationId: target.scope,
          platform: target.platform,
          isEnabled,
          ...(allowPartialEnable ? { allowPartialEnable: true } : {}),
        });
    assertCurrentReviewerEpoch(target.epoch);
    // The output type widens `success` to `boolean` (not a `true` literal), so
    // a domain failure here must not be treated as a resolved mutation —
    // throwing routes it to onError (toast) instead of letting callers'
    // onSuccess fire haptics/navigation as if it worked.
    if (!result.success) {
      throw new Error(i18n.t('codeReviewer.updateFailed'));
    }
    if (target.platform === 'gitlab') {
      const skippedRepositories = isEnabled ? (result.skippedRepositories ?? []) : [];
      target.queryClient.setQueryData<SkippedGitLabRepository[]>(
        gitLabSkippedRepositoriesQueryKey(target.scope, target.platform),
        skippedRepositories
      );
      if (skippedRepositories.length > 0) {
        announcingToast.warning(
          i18n.t('codeReviewer.gitlabPartialEnable.toast', {
            count: skippedRepositories.length,
          })
        );
      }
    }
    return result;
  };

  type ToggleResult = Awaited<ReturnType<typeof sendToggleReviewer>>;

  const readReservation = (vars: unknown): ToggleReservation<ToggleResult> | undefined => {
    if (vars === null || vars === undefined) {
      return undefined;
    }
    return (vars as ReservedToggleVars<ToggleResult>)[REVIEWER_TOGGLE_RESERVATION];
  };

  // Reserves the toggle's chain position at the user's tap, before any
  // mutation callback yields. The pre-toggle config burst is flushed first so
  // edits made after the toggle cannot merge into it or jump ahead of it.
  const reserveToggle = (
    vars: ToggleVars,
    callOptions?: ToggleCallOptions
  ): ReservedToggleVars<ToggleResult> => {
    reviewConfigSave.beginReviewerToggleWrite(toggleChainKey, epoch);
    const pendingSave = reviewConfigSave.flushPendingReviewConfigSave(toggleChainKey, epoch);
    const runGate = Promise.withResolvers<(() => Promise<ToggleResult>) | null>();
    const result = chainAccountSave(toggleChainKey, async () => {
      if (pendingSave !== null) {
        await pendingSave;
      }
      const run = await runGate.promise;
      if (run === null) {
        throw new AccountChangedError();
      }
      return run();
    });
    // The mutation pipeline normally awaits this promise; keep an early
    // rejection handled when onMutate rejects before mutationFn runs.
    void observeReviewerWriteRejection(result);
    let provided = false;
    const reservation: ToggleReservation<ToggleResult> = {
      senderKey: toggleChainKey,
      scope,
      platform,
      queryKey,
      queryClient,
      refusal,
      epoch,
      toggleWriteBegun: true,
      result,
      callOptions,
      provide: run => {
        if (provided) {
          return;
        }
        provided = true;
        runGate.resolve(run);
      },
      release: () => {
        if (provided) {
          return;
        }
        provided = true;
        runGate.resolve(null);
      },
    };
    const reserved: ReservedToggleVars<ToggleResult> = { ...vars };
    Object.defineProperty(reserved, REVIEWER_TOGGLE_RESERVATION, {
      value: reservation,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return reserved;
  };

  const toggleCallbackContext = (reservation: ToggleReservation<ToggleResult> | undefined) => ({
    client: reservation?.queryClient ?? queryClient,
    meta: undefined,
    mutationKey: toggleMutationKey(
      reservation?.senderKey ?? toggleChainKey,
      reservation?.epoch ?? epoch
    ),
  });

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  const mutation = useMutation({
    mutationKey: toggleMutationKey(toggleChainKey, epoch),
    // Same reason as the config save below: pausing while the connectivity
    // manager reports offline hides the outcome (`mutateAsync` never settles, so
    // the switch keeps the optimistic position with no rollback and no toast,
    // and the queued toggle lands silently after reconnecting). Attempting the
    // request fails through the normal path instead.
    networkMode: 'always',
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: ToggleVars) => {
      const reservation = readReservation(vars);
      if (reservation !== undefined) {
        reservation.provide(() =>
          sendToggleReviewer(
            {
              scope: reservation.scope,
              platform: reservation.platform,
              epoch: reservation.epoch,
              queryClient: reservation.queryClient,
            },
            vars.isEnabled
          )
        );
        return reservation.result;
      }
      // Direct mutationFn calls keep the flush-before-queue contract when no
      // call-boundary reservation is attached to the variables.
      const pendingSave = reviewConfigSave.flushPendingReviewConfigSave(toggleChainKey, epoch);
      return chainAccountSave(toggleChainKey, async () => {
        if (pendingSave !== null) {
          await pendingSave;
        }
        return sendToggleReviewer({ scope, platform, epoch, queryClient }, vars.isEnabled);
      });
    },
    onMutate: async (vars): Promise<ToggleMutationContext> => {
      const reservation = readReservation(vars);
      const targetEpoch = reservation?.epoch ?? epoch;
      const targetKey = reservation?.senderKey ?? toggleChainKey;
      const targetQueryKey = reservation?.queryKey ?? queryKey;
      const targetQueryClient = reservation?.queryClient ?? queryClient;
      assertCurrentReviewerEpoch(targetEpoch);
      await targetQueryClient.cancelQueries({ queryKey: targetQueryKey });
      assertCurrentReviewerEpoch(targetEpoch);
      const toggleWrite =
        reservation?.toggleWriteBegun ??
        reviewConfigSave.hasPendingReviewConfigSave(targetKey, targetEpoch);
      if (reservation === undefined && toggleWrite) {
        reviewConfigSave.beginReviewerToggleWrite(targetKey, targetEpoch);
      }
      const generation = nextMutationGeneration(toggleGenerationKey(targetQueryKey));
      const previous = targetQueryClient.getQueryData<ReviewConfigData>(targetQueryKey);
      targetQueryClient.setQueryData<ReviewConfigData>(targetQueryKey, old =>
        old ? { ...old, isEnabled: vars.isEnabled } : old
      );
      return {
        previous,
        generation,
        authEpoch: targetEpoch,
        toggleWrite,
        senderKey: targetKey,
        scope: reservation?.scope ?? scope,
        queryKey: targetQueryKey,
        queryClient: targetQueryClient,
        refusal: reservation?.refusal ?? refusal,
      };
    },
    onError: (error, vars, context) => {
      const reservation = readReservation(vars);
      const authEpoch = context?.authEpoch ?? reservation?.epoch ?? epoch;
      if (isCurrentAuthEpoch(authEpoch)) {
        invokeToggleCallOption(
          reservation?.callOptions,
          'onError',
          error,
          vars,
          context,
          toggleCallbackContext(reservation)
        );
      }
      if (!isReviewerEpochCurrent(authEpoch)) {
        return;
      }
      const targetQueryKey = context?.queryKey ?? reservation?.queryKey ?? queryKey;
      const targetQueryClient = context?.queryClient ?? reservation?.queryClient ?? queryClient;
      if (
        context?.previous &&
        isLatestMutationGeneration(toggleGenerationKey(targetQueryKey), context.generation)
      ) {
        const previous = context.previous;
        targetQueryClient.setQueryData<ReviewConfigData>(targetQueryKey, old =>
          old ? { ...old, isEnabled: previous.isEnabled } : old
        );
      }
      // Same reason as the config save: the server's sentence is English and
      // may name a refusal the app explains itself.
      announceReviewerSaveFailure(
        error,
        i18n.t('codeReviewer.updateFailed'),
        context?.refusal ?? reservation?.refusal ?? refusal
      );
    },
    onSettled: async (...args) => {
      const [data, error, vars, context] = args;
      const reservation = readReservation(vars);
      const senderKey = context?.senderKey ?? reservation?.senderKey ?? toggleChainKey;
      const authEpoch = context?.authEpoch ?? reservation?.epoch ?? epoch;
      const toggleWrite = context?.toggleWrite ?? reservation?.toggleWriteBegun ?? false;
      if (toggleWrite) {
        reviewConfigSave.endReviewerToggleWrite(senderKey, authEpoch);
      }
      // A reservation whose mutationFn never ran must release its chain slot.
      reservation?.release();
      if (isCurrentAuthEpoch(authEpoch)) {
        const callbackContext = toggleCallbackContext(reservation);
        if (error == null) {
          invokeToggleCallOption(
            reservation?.callOptions,
            'onSuccess',
            data,
            vars,
            context,
            callbackContext
          );
        }
        invokeToggleCallOption(
          reservation?.callOptions,
          'onSettled',
          data,
          error ?? null,
          vars,
          context,
          callbackContext
        );
      }
      if (!isReviewerEpochCurrent(authEpoch)) {
        return;
      }
      if (!reviewConfigSave.claimReviewConfigSettle(senderKey)) {
        return;
      }
      await settleReviewerWrite(
        context?.queryClient ?? reservation?.queryClient ?? queryClient,
        context?.scope ?? reservation?.scope ?? scope,
        context?.queryKey ?? reservation?.queryKey ?? queryKey
      );
    },
  });

  const mutate = (vars: ToggleVars, options?: Parameters<typeof mutation.mutate>[1]) => {
    if (!isReviewerEpochCurrent(epoch)) {
      return;
    }
    const reserved = reserveToggle(vars, options as ToggleCallOptions | undefined);
    mutation.mutate(reserved);
  };
  // eslint-disable-next-line typescript-eslint/promise-function-async -- returns the mutation promise directly
  const mutateAsync = (vars: ToggleVars, options?: Parameters<typeof mutation.mutateAsync>[1]) => {
    if (!isReviewerEpochCurrent(epoch)) {
      return Promise.reject(new AccountChangedError());
    }
    const reserved = reserveToggle(vars, options as ToggleCallOptions | undefined);
    return mutation.mutateAsync(reserved);
  };
  return { ...mutation, mutate, mutateAsync };
}

export function gitLabWebhookWarningQueryKey(scope: string, platform: ReviewerPlatform) {
  return ['codeReviewerGitLabWebhookWarning', scope, platform] as const;
}

export function gitLabSkippedRepositoriesQueryKey(scope: string, platform: ReviewerPlatform) {
  return ['codeReviewerGitLabSkippedRepositories', scope, platform] as const;
}

/**
 * Durable warning surfaced when a GitLab config save partially fails to
 * sync repository webhooks (`saveReviewConfig` still resolves `success:
 * true` in that case — the sync errors are nested in `webhookSync.errors`
 * and easy to miss). Stored in the query cache rather than component state
 * so it survives navigation. Only a save that carries the repository
 * selection can re-run the project-hook sync, so `useSaveReviewConfig`'s
 * mutationFn rewrites this flag from the fresh `webhookSync.errors` for such
 * a save (including a "Retry" that resends the current selection), and only
 * when the response reports a sync at all. It clears once a sync actually
 * succeeds — there is no separate dismiss action.
 */
export function useGitLabWebhookWarning(scope: string, platform: ReviewerPlatform) {
  const queryKey = gitLabWebhookWarningQueryKey(scope, platform);
  const { data } = useQuery({
    queryKey,
    queryFn: () => false,
    initialData: false,
    staleTime: Infinity,
  });

  return { hasWebhookSyncWarning: data };
}

/**
 * Repositories the server turned off during a partial GitLab enable so the
 * rest of the selection could run. Stored in the query cache rather than
 * component state so the notice survives navigation, and cleared to an empty
 * list when a later toggle disables the reviewer or skips nothing.
 */
export function useGitLabSkippedRepositories(scope: string, platform: ReviewerPlatform) {
  const queryKey = gitLabSkippedRepositoriesQueryKey(scope, platform);
  const { data } = useQuery({
    queryKey,
    queryFn: () => [] as SkippedGitLabRepository[],
    initialData: [] as SkippedGitLabRepository[],
    staleTime: Infinity,
  });

  return { skippedRepositories: data };
}

/**
 * Drops skipped repositories that a successful GitLab selection save put back
 * in the selection (or clears the list when the selection switches to `all`),
 * mirroring the web config form's post-save reconciliation. The PATCH response
 * does not carry the merged selection, so the caller reconciles against the
 * selection it just saved.
 */
export function reconcileGitLabSkippedRepositories(
  queryClient: QueryClient,
  {
    scope,
    platform,
    selection,
  }: {
    scope: string;
    platform: ReviewerPlatform;
    selection: {
      selectedRepositoryIds?: readonly (number | string)[];
      repositorySelectionMode?: 'all' | 'selected';
    };
  }
) {
  if (platform !== 'gitlab') {
    return;
  }
  const queryKey = gitLabSkippedRepositoriesQueryKey(scope, platform);
  const current = queryClient.getQueryData<SkippedGitLabRepository[]>(queryKey);
  if (current === undefined || current.length === 0) {
    return;
  }
  if (selection.repositorySelectionMode === 'all') {
    queryClient.setQueryData<SkippedGitLabRepository[]>(queryKey, []);
    return;
  }
  if (selection.selectedRepositoryIds === undefined) {
    return;
  }
  const selectedIds = new Set(
    selection.selectedRepositoryIds.filter(
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- distinguishing a number id from a string id in a mixed primitive union has no non-typeof narrowing
      (id): id is number => typeof id === 'number'
    )
  );
  const next = current.filter(repo => !selectedIds.has(repo.projectId));
  if (next.length !== current.length) {
    queryClient.setQueryData<SkippedGitLabRepository[]>(queryKey, next);
  }
}

type SaveMutationContext = {
  previous: ReviewConfigData | undefined;
  patch: ConfigPatch;
  generation: number;
  authEpoch: number;
  coalesced: boolean;
};

export function useSaveReviewConfig(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  const webhookWarningQueryKey = gitLabWebhookWarningQueryKey(scope, platform);
  const saveChainKey = `${scope}:${platform}`;
  const refusal = useReviewerBillingRefusal(scope);
  const epoch = currentAuthEpoch();

  const context: reviewConfigSave.ReviewConfigSaveContext = {
    scope,
    platform,
    senderKey: saveChainKey,
    queryKey,
    webhookWarningQueryKey,
    epoch,
    refusal,
    queryClient,
  };

  const sendReviewConfigPatch = async (
    ctx: reviewConfigSave.ReviewConfigSaveContext,
    patch: ConfigPatch
  ) => {
    assertCurrentReviewerEpoch(ctx.epoch);
    // The PATCH only carries edited fields. Server-side field-merge preserves
    // every key absent from the patch, so the mobile client does not need to
    // read back the full config (or any of the org-only/council/
    // manuallyAddedRepositories fields it never loaded) just to send a partial
    // update.
    //
    // Pull each optional field off the patch individually (rather than
    // spreading `patch` first) so the personal tRPC option type can see the
    // already-narrowed numeric arrays — `ConfigPatch` permits string-id
    // repository overrides (bitbucket is org-only by UI construction, but the
    // shared type still allows them), and the personal PATCH schema only accepts
    // numbers.
    const {
      selectedRepositoryIds: rawSelectedRepositoryIds,
      repositoryModelOverrides: rawRepositoryModelOverrides,
      // Council and compute allocation are org-only (the personal PATCH schema
      // does not accept them), so these keys are pulled out here and forwarded
      // on the org branch only. `null` clears the saved compute choice.
      council: rawCouncil,
      councilEnabledRepositoryIds: rawCouncilEnabledRepositoryIds,
      sandboxAllocation: rawSandboxAllocation,
      ...restPatch
    } = patch;
    // The personal schema only accepts numeric repository IDs (bitbucket, the
    // only string-ID platform, is org-only). Filtering keeps this a type-safe
    // narrowing rather than a cast; the personal branch is only ever reached
    // with platform !== 'bitbucket' in practice. Only include these keys when
    // the incoming patch actually carries them — an empty array would still be a
    // real edit and could clobber stored values.
    const narrowedSelectedRepositoryIds =
      rawSelectedRepositoryIds !== undefined
        ? toNumericRepositoryIds(rawSelectedRepositoryIds)
        : undefined;
    const narrowedRepositoryModelOverrides =
      rawRepositoryModelOverrides !== undefined
        ? rawRepositoryModelOverrides.filter(
            (override): override is typeof override & { repositoryId: number } =>
              // oxlint-disable-next-line anti-slop/no-runtime-typeof -- distinguishing a number id from a string id in a mixed primitive union has no non-typeof narrowing
              typeof override.repositoryId === 'number'
          )
        : undefined;
    // GitLab webhook re-sync is gated server-side on `selectedRepositoryIds`
    // being present in the patch; we send `autoConfigureWebhooks: true` (mobile
    // has no toggle) to match the prior always-true save behavior when a repo
    // selection edit is part of the patch.
    const gitlabAutoConfigure =
      ctx.platform === 'gitlab' && rawSelectedRepositoryIds !== undefined
        ? ({ autoConfigureWebhooks: true } as const)
        : ({} as const);

    const result = isPersonal(ctx.scope)
      ? await trpcClient.personalReviewAgent.patchReviewConfig.mutate({
          platform: toPersonalPlatform(ctx.platform),
          ...restPatch,
          ...(narrowedSelectedRepositoryIds !== undefined
            ? { selectedRepositoryIds: narrowedSelectedRepositoryIds }
            : {}),
          ...(narrowedRepositoryModelOverrides !== undefined
            ? { repositoryModelOverrides: narrowedRepositoryModelOverrides }
            : {}),
          ...gitlabAutoConfigure,
        })
      : await trpcClient.organizations.reviewAgent.patchReviewConfig.mutate({
          organizationId: ctx.scope,
          platform: ctx.platform,
          ...restPatch,
          ...(rawSelectedRepositoryIds !== undefined
            ? { selectedRepositoryIds: rawSelectedRepositoryIds }
            : {}),
          ...(rawRepositoryModelOverrides !== undefined
            ? { repositoryModelOverrides: rawRepositoryModelOverrides }
            : {}),
          ...(rawCouncil !== undefined ? { council: rawCouncil } : {}),
          ...(rawCouncilEnabledRepositoryIds !== undefined
            ? { councilEnabledRepositoryIds: rawCouncilEnabledRepositoryIds }
            : {}),
          ...(rawSandboxAllocation !== undefined
            ? { sandboxAllocation: rawSandboxAllocation }
            : {}),
          ...gitlabAutoConfigure,
        });
    // A transient sign-out can begin while the PATCH is in flight without
    // advancing the auth epoch; the sign-out may still fail and restore this
    // same session and cache. Only an epoch change makes the response stale.
    // Throwing on an active sign-out here would route an accepted write
    // through onError and roll back the optimistic edit.
    if (!isCurrentAuthEpoch(ctx.epoch)) {
      throw new AccountChangedError();
    }
    // Same reasoning as useToggleReviewer: `success` is typed as `boolean`, not
    // a `true` literal, so a domain failure must throw rather than resolve —
    // otherwise onSuccess callers close sheets/navigate away as if the save
    // worked.
    if (!result.success) {
      throw new Error(i18n.t('codeReviewer.configSaveFailed'));
    }
    // Webhook health is evidence, not the absence of it: only a patch that
    // carries the selection can re-run the project-hook sync, and the server
    // reports `webhookSync: null` when it skips the sync (no connected
    // integration, or no stored hook secret). A save that edits anything else,
    // or one whose sync never ran, must not dismiss a warning whose hooks were
    // not re-checked.
    const webhookSync =
      ctx.platform === 'gitlab' && rawSelectedRepositoryIds !== undefined
        ? result.webhookSync
        : null;
    if (webhookSync !== null && isCurrentAuthEpoch(ctx.epoch)) {
      ctx.queryClient.setQueryData<boolean>(
        ctx.webhookWarningQueryKey,
        webhookSync.errors.length > 0
      );
    }
    if (
      ctx.platform === 'gitlab' &&
      isCurrentAuthEpoch(ctx.epoch) &&
      (rawSelectedRepositoryIds !== undefined || patch.repositorySelectionMode !== undefined)
    ) {
      reconcileGitLabSkippedRepositories(ctx.queryClient, {
        scope: ctx.scope,
        platform: ctx.platform,
        selection: {
          ...(rawSelectedRepositoryIds !== undefined
            ? { selectedRepositoryIds: rawSelectedRepositoryIds }
            : {}),
          ...(patch.repositorySelectionMode !== undefined
            ? { repositorySelectionMode: patch.repositorySelectionMode }
            : {}),
        },
      });
    }
    return result;
  };

  const saveCallbackContext = (ctx: reviewConfigSave.ReviewConfigSaveContext) => ({
    client: ctx.queryClient,
    meta: undefined,
    mutationKey: saveMutationKey(ctx.senderKey, ctx.epoch),
  });

  const runSaveCallHandler = (
    meta: reviewConfigSave.ReviewConfigSaveDispatchMeta | null,
    phase: 'onSuccess' | 'onError' | 'onSettled',
    ...args: unknown[]
  ) => {
    if (meta === null || !isCurrentAuthEpoch(meta.context?.epoch ?? meta.epoch)) {
      return;
    }
    const handler = reviewConfigSave.takeReviewConfigSaveCallHandler(meta, phase);
    if (handler === undefined) {
      return;
    }
    runDetachedCallback(() => {
      handler(...args);
    });
  };

  const handleSaveError = (
    error: unknown,
    patch: ConfigPatch | undefined,
    mutationContext?: SaveMutationContext
  ) => {
    const meta = reviewConfigSave.getReviewConfigSaveDispatchMeta(patch);
    const authEpoch = meta?.context?.epoch ?? meta?.epoch ?? mutationContext?.authEpoch ?? epoch;
    const epochCurrent = isCurrentAuthEpoch(authEpoch);
    const isCurrent = isReviewerEpochCurrent(authEpoch);
    if (meta !== null) {
      reviewConfigSave.releaseReviewConfigSave(meta, 'failure', { applyCache: epochCurrent });
      runSaveCallHandler(
        meta,
        'onError',
        error,
        patch,
        mutationContext,
        saveCallbackContext(meta.context ?? context)
      );
      if (!isCurrent) {
        return;
      }
      // The server's sentence is English and may describe a refusal the app
      // already explains (the organization trial gate); the toast shows that
      // explanation, never the raw sentence.
      announceReviewerSaveFailure(
        error,
        i18n.t('codeReviewer.configSaveFailed'),
        meta.context?.refusal ?? refusal
      );
      return;
    }
    if (
      epochCurrent &&
      mutationContext?.previous &&
      isLatestMutationGeneration(hashKey(queryKey), mutationContext.generation)
    ) {
      const keys = Object.keys(mutationContext.patch) as (keyof ConfigPatch)[];
      const restoredFields = pick(mutationContext.previous, keys);
      queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
        old ? { ...old, ...restoredFields } : old
      );
    }
    if (!isCurrent) {
      return;
    }
    announceReviewerSaveFailure(error, i18n.t('codeReviewer.configSaveFailed'), refusal);
  };

  const finishSave = async ({
    data,
    error,
    patch,
    mutationContext,
  }: {
    data: unknown;
    error: unknown;
    patch: ConfigPatch | undefined;
    mutationContext?: SaveMutationContext | undefined;
  }) => {
    const meta = reviewConfigSave.getReviewConfigSaveDispatchMeta(patch);
    const authEpoch = meta?.context?.epoch ?? meta?.epoch ?? mutationContext?.authEpoch ?? epoch;
    const outcome = error == null ? 'success' : 'failure';
    if (!isCurrentAuthEpoch(authEpoch)) {
      if (meta !== null) {
        reviewConfigSave.releaseReviewConfigSave(meta, outcome, { applyCache: false });
      }
      return;
    }
    if (meta !== null) {
      reviewConfigSave.releaseReviewConfigSave(meta, outcome);
      const callbackContext = saveCallbackContext(meta.context ?? context);
      if (error == null) {
        runSaveCallHandler(meta, 'onSuccess', data, patch, mutationContext, callbackContext);
      } else {
        runSaveCallHandler(meta, 'onError', error, patch, mutationContext, callbackContext);
      }
      runSaveCallHandler(
        meta,
        'onSettled',
        error == null ? data : undefined,
        error ?? null,
        patch,
        mutationContext,
        callbackContext
      );
    }
    if (!isReviewerEpochCurrent(authEpoch)) {
      return;
    }
    if (!reviewConfigSave.claimReviewConfigSettle(meta?.senderKey ?? saveChainKey)) {
      return;
    }
    await settleReviewerWrite(
      meta?.context?.queryClient ?? meta?.queryClient ?? queryClient,
      meta?.context?.scope ?? scope,
      meta?.context?.queryKey ?? queryKey
    );
  };

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  const mutation = useMutation({
    mutationKey: saveMutationKey(saveChainKey, epoch),
    // Reachability is the save's outcome, not a precondition: the default
    // `networkMode: 'online'` pauses the mutation while the connectivity
    // manager reports the device offline, so the request is never sent, the
    // caller's `mutateAsync` never settles (the option list keeps every row
    // busy and disabled, with no failure surface), and the queued save lands
    // silently once the connection returns. Attempting the request instead lets
    // it fail through the normal path: onError restores the previous value and
    // the rejection reaches the screen, which offers the inline Retry.
    networkMode: 'always',
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (patch: ConfigPatch) => {
      const meta = reviewConfigSave.getReviewConfigSaveDispatchMeta(patch);
      const ctx = meta?.context ?? context;
      if (meta?.chainReservation != null) {
        return meta.chainReservation as ReturnType<typeof sendReviewConfigPatch>;
      }
      return chainAccountSave(ctx.senderKey, () => sendReviewConfigPatch(ctx, patch));
    },
    onMutate: async (patch: ConfigPatch): Promise<SaveMutationContext> => {
      const meta = reviewConfigSave.getReviewConfigSaveDispatchMeta(patch);
      const ctx = meta?.context ?? context;
      assertCurrentReviewerEpoch(ctx.epoch);
      await ctx.queryClient.cancelQueries({ queryKey: ctx.queryKey });
      assertCurrentReviewerEpoch(ctx.epoch);
      if (meta !== null) {
        // The optimistic edit was applied synchronously on the tap. Do not
        // re-apply this dispatched patch here: a newer tap may have edited the
        // cache while cancelQueries was awaiting.
        return {
          previous: meta.batch.baseline,
          patch,
          generation: meta.generation,
          authEpoch: ctx.epoch,
          coalesced: true,
        };
      }
      const generation = nextMutationGeneration(hashKey(ctx.queryKey));
      const previous = ctx.queryClient.getQueryData<ReviewConfigData>(ctx.queryKey);
      ctx.queryClient.setQueryData<ReviewConfigData>(ctx.queryKey, old => {
        if (!old) {
          return old;
        }
        const next: ReviewConfigData = { ...old };
        return Object.assign(next, patch);
      });
      return { previous, patch, generation, authEpoch: ctx.epoch, coalesced: false };
    },
    onError: (error, patch, mutationContext) => {
      handleSaveError(error, patch, mutationContext);
    },
    onSettled: async (...args) => {
      const [data, error, patch, mutationContext] = args;
      await finishSave({ data, error, patch, mutationContext });
    },
  });

  // Register observer ownership after the render commits so a speculative
  // render for another scope cannot steal the committed observer's entry.
  useEffect(() => {
    saveObserverOwnerByTrigger.set(mutation.mutateAsync, {
      senderKey: saveChainKey,
      epoch,
    });
    return () => {
      const owner = saveObserverOwnerByTrigger.get(mutation.mutateAsync);
      if (owner?.senderKey === saveChainKey && owner.epoch === epoch) {
        saveObserverOwnerByTrigger.delete(mutation.mutateAsync);
      }
    };
  }, [mutation.mutateAsync, saveChainKey, epoch]);

  type SaveResult = NonNullable<typeof mutation.data>;
  type SaveMutateOptions = NonNullable<Parameters<typeof mutation.mutate>[1]>;

  const ownsSaveObserver = (targetSenderKey: string, targetEpoch: number): boolean => {
    const owner = saveObserverOwnerByTrigger.get(mutation.mutateAsync);
    return owner?.senderKey === targetSenderKey && owner.epoch === targetEpoch;
  };

  // Reserves the save chain slot synchronously whenever a coalesced dispatch
  // starts, so a toggle queued next cannot jump ahead while the mutation
  // pipeline is still awaiting onMutate's cancelQueries.
  const reserveCoalescedSave = (vars: reviewConfigSave.ReviewConfigSaveVars) => {
    const meta = reviewConfigSave.getReviewConfigSaveDispatchMeta(vars.patch);
    if (meta === null) {
      return;
    }
    if (meta.chainReservation !== null) {
      return;
    }
    const ctx = meta.context ?? context;
    const chainReservation = chainAccountSave(ctx.senderKey, async () => {
      assertCurrentReviewerEpoch(ctx.epoch);
      await ctx.queryClient.cancelQueries({ queryKey: ctx.queryKey });
      assertCurrentReviewerEpoch(ctx.epoch);
      return sendReviewConfigPatch(ctx, vars.patch);
    });
    meta.chainReservation = chainReservation;
    // The mutation pipeline normally awaits this reservation; keep an early
    // rejection handled if onMutate rejects before mutationFn runs.
    void observeReviewerWriteRejection(chainReservation);
  };

  const runDetachedCoalescedSave = async (
    vars: reviewConfigSave.ReviewConfigSaveVars
  ): Promise<SaveResult> => {
    reserveCoalescedSave(vars);
    const meta = reviewConfigSave.getReviewConfigSaveDispatchMeta(vars.patch);
    const ctx = meta?.context ?? context;
    const mutationContext: SaveMutationContext = {
      previous: meta?.batch.baseline,
      patch: vars.patch,
      generation: meta?.generation ?? 0,
      authEpoch: ctx.epoch,
      coalesced: true,
    };
    let outcome: { ok: true; data: SaveResult } | { ok: false; error: unknown } = {
      ok: false,
      error: undefined,
    };
    try {
      const data = await (meta?.chainReservation != null
        ? (meta.chainReservation as Promise<SaveResult>)
        : chainAccountSave(ctx.senderKey, async () => {
            assertCurrentReviewerEpoch(ctx.epoch);
            await ctx.queryClient.cancelQueries({ queryKey: ctx.queryKey });
            assertCurrentReviewerEpoch(ctx.epoch);
            return sendReviewConfigPatch(ctx, vars.patch);
          }));
      outcome = { ok: true, data };
    } catch (error) {
      outcome = { ok: false, error };
    }
    if (!outcome.ok) {
      reportMutationCacheError(outcome.error);
      handleSaveError(outcome.error, vars.patch, mutationContext);
      await finishSave({
        data: undefined,
        error: outcome.error,
        patch: vars.patch,
        mutationContext,
      });
      throw outcome.error;
    }
    await finishSave({
      data: outcome.data,
      error: null,
      patch: vars.patch,
      mutationContext,
    });
    return outcome.data;
  };

  const runCoalescedSave = (vars: reviewConfigSave.ReviewConfigSaveVars) => {
    const meta = reviewConfigSave.getReviewConfigSaveDispatchMeta(vars.patch);
    const targetKey = meta?.senderKey ?? saveChainKey;
    const targetEpoch = meta?.epoch ?? epoch;
    if (!ownsSaveObserver(targetKey, targetEpoch)) {
      void observeReviewerWriteRejection(runDetachedCoalescedSave(vars));
      return;
    }
    reserveCoalescedSave(vars);
    mutation.mutate(vars.patch);
  };

  // eslint-disable-next-line typescript-eslint/promise-function-async -- returns the mutation promise directly
  const runCoalescedSaveAsync = (
    vars: reviewConfigSave.ReviewConfigSaveVars
  ): Promise<SaveResult> => {
    const meta = reviewConfigSave.getReviewConfigSaveDispatchMeta(vars.patch);
    const targetKey = meta?.senderKey ?? saveChainKey;
    const targetEpoch = meta?.epoch ?? epoch;
    if (!ownsSaveObserver(targetKey, targetEpoch)) {
      return runDetachedCoalescedSave(vars);
    }
    reserveCoalescedSave(vars);
    return mutation.mutateAsync(vars.patch);
  };

  const coalescer = reviewConfigSave.coalesce<SaveResult, SaveMutateOptions>({
    senderKey: saveChainKey,
    epoch,
    queryKey,
    queryClient,
    mutation: {
      mutate: runCoalescedSave,
      mutateAsync: runCoalescedSaveAsync,
      flush: runCoalescedSaveAsync,
    },
    context,
    nextGeneration: () => nextMutationGeneration(hashKey(queryKey)),
  });
  const pendingSave = useSyncExternalStore(reviewConfigSave.subscribeReviewConfigSaveState, () =>
    reviewConfigSave.isReviewConfigSavePending(saveChainKey, epoch)
  );
  return {
    ...mutation,
    isPending: mutation.isPending || pendingSave,
    status: pendingSave ? 'pending' : mutation.status,
    mutate: coalescer.mutate,
    mutateAsync: coalescer.mutateAsync,
  };
}

// Discriminated provider-connection and permission state moved to
// use-reviewer-permission.ts (kept this file under the max-lines limit);
// re-exported here so existing call sites keep importing from
// use-code-reviewer without churn.
export { classifyProviderState } from '@/lib/code-reviewer-status';
export { useReviewerEditGuard, useReviewerPermission } from '@/lib/hooks/use-reviewer-permission';

// Bitbucket hooks live in use-bitbucket.ts (keeps this file under the
// max-lines limit); the readiness and integration-status reads are re-exported
// here so their call sites are unchanged. The connect mutations are imported
// from use-bitbucket.ts directly, next to the form that runs them.
export { useBitbucketIntegrationStatus, useBitbucketReadiness } from '@/lib/hooks/use-bitbucket';

// Review-memory hooks live in use-review-memory.ts (keeps this file under
// the max-lines limit); re-exported here so call sites are unchanged.
export { useSetReviewMemoryEnabled } from '@/lib/hooks/use-review-memory';
