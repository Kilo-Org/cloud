import {
  hashKey,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';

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
  type ReviewerBillingRefusal,
  useReviewerBillingRefusal,
} from '@/lib/hooks/reviewer-refusal';
import { AccountChangedError, chainAccountSave } from '@/lib/hooks/account-save-chain';
import { settleReviewerWrite } from '@/lib/hooks/reviewer-settled-refresh';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { pick } from '@/lib/utils';

export { isPersonal, PERSONAL_SCOPE, toPersonalPlatform };
// The scope-to-organization mapping stays published here, so the code-reviewer
// screens and their suites keep importing it from the module they already read.
export { reviewerOrganizationId } from '@/lib/hooks/reviewer-refusal';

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
  const personal = useQuery({
    ...trpc.personalReviewAgent.getGitLabStatus.queryOptions(),
    enabled: enabled && isPersonal(scope),
  });
  const org = useQuery({
    ...trpc.organizations.reviewAgent.getGitLabStatus.queryOptions({ organizationId: scope }),
    enabled: enabled && !isPersonal(scope),
  });
  return isPersonal(scope) ? personal : org;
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
 * `enabled: false` sends no request. A disabled personal query keeps a
 * placeholder input, so it can still return data cached for that placeholder:
 * read `data` only while the query is enabled.
 */
export function useReviewConfig(
  scope: string,
  platform: ReviewerPlatform,
  { enabled = true }: { enabled?: boolean } = {}
): UseQueryResult<ReviewConfigData> {
  const trpc = useTRPC();
  const personalEnabled = enabled && isPersonal(scope);
  const personal = useQuery({
    ...trpc.personalReviewAgent.getReviewConfig.queryOptions({
      // toPersonalPlatform throws on bitbucket, so only invoke it for an
      // enabled personal query. A disabled personal query is never sent; its
      // input is a harmless default.
      platform: personalEnabled ? toPersonalPlatform(platform) : 'github',
    }),
    enabled: personalEnabled,
  });
  const org = useQuery({
    ...trpc.organizations.reviewAgent.getReviewConfig.queryOptions({
      organizationId: scope,
      platform,
    }),
    enabled: enabled && !isPersonal(scope),
  });
  // The org procedure's inferred type carries a few org/Bitbucket-only
  // fields (manuallyAddedRepositories, reviewMemoryEnabled) beyond our
  // shared ReviewConfigData contract — a strict structural superset, so
  // this narrowing cast is safe (same reasoning as
  // useSaveReviewConfig's getQueryData<ReviewConfigData> below).
  return (isPersonal(scope) ? personal : org) as UseQueryResult<ReviewConfigData>;
}

export function useReviewConfigQueryKey(scope: string, platform: ReviewerPlatform) {
  const trpc = useTRPC();
  return isPersonal(scope)
    ? trpc.personalReviewAgent.getReviewConfig.queryKey({ platform: toPersonalPlatform(platform) })
    : trpc.organizations.reviewAgent.getReviewConfig.queryKey({
        organizationId: scope,
        platform,
      });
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
    throw new Error('Reviewer write belongs to an inactive account');
  }
}

export function useToggleReviewer(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  const toggleChainKey = `${scope}:${platform}`;
  const refusal = useReviewerBillingRefusal(scope);
  const epoch = currentAuthEpoch();

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  return useMutation({
    // Same reason as the config save below: pausing while the connectivity
    // manager reports offline hides the outcome (`mutateAsync` never settles, so
    // the switch keeps the optimistic position with no rollback and no toast,
    // and the queued toggle lands silently after reconnecting). Attempting the
    // request fails through the normal path instead.
    networkMode: 'always',
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { isEnabled: boolean }) =>
      // The toggle joins the same chain key the config save uses, so a toggle
      // and a save for the same scope+platform serialize their network calls.
      chainAccountSave(toggleChainKey, async () => {
        assertCurrentReviewerEpoch(epoch);
        const result = isPersonal(scope)
          ? await trpcClient.personalReviewAgent.toggleReviewAgent.mutate({
              platform: toPersonalPlatform(platform),
              isEnabled: vars.isEnabled,
            })
          : await trpcClient.organizations.reviewAgent.toggleReviewAgent.mutate({
              organizationId: scope,
              platform,
              isEnabled: vars.isEnabled,
            });
        assertCurrentReviewerEpoch(epoch);
        // The output type widens `success` to `boolean` (not a `true`
        // literal), so a domain failure here must not be treated as a
        // resolved mutation — throwing routes it to onError (toast) instead
        // of letting callers' onSuccess fire haptics/navigation as if it worked.
        if (!result.success) {
          throw new Error(i18n.t('codeReviewer.updateFailed'));
        }
        return result;
      }),
    onMutate: async vars => {
      assertCurrentReviewerEpoch(epoch);
      await queryClient.cancelQueries({ queryKey });
      assertCurrentReviewerEpoch(epoch);
      const generation = nextMutationGeneration(hashKey(queryKey));
      const previous = queryClient.getQueryData<ReviewConfigData>(queryKey);
      queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
        old ? { ...old, isEnabled: vars.isEnabled } : old
      );
      return { previous, generation, authEpoch: epoch };
    },
    onError: (error, _vars, context) => {
      if (!isReviewerEpochCurrent(context?.authEpoch ?? epoch)) {
        return;
      }
      if (context?.previous && isLatestMutationGeneration(hashKey(queryKey), context.generation)) {
        const previous = context.previous;
        queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
          old ? { ...old, isEnabled: previous.isEnabled } : old
        );
      }
      // Same reason as the config save: the server's sentence is English and
      // may name a refusal the app explains itself.
      announceReviewerSaveFailure(error, i18n.t('codeReviewer.updateFailed'), refusal);
    },
    onSettled: async (...args) => {
      const context = args[3];
      if (!isReviewerEpochCurrent(context?.authEpoch ?? epoch)) {
        return;
      }
      await settleReviewerWrite(queryClient, scope, queryKey);
    },
  });
}

export function gitLabWebhookWarningQueryKey(scope: string, platform: ReviewerPlatform) {
  return ['codeReviewerGitLabWebhookWarning', scope, platform] as const;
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

export function useSaveReviewConfig(scope: string, platform: ReviewerPlatform) {
  const queryClient = useQueryClient();
  const queryKey = useReviewConfigQueryKey(scope, platform);
  const webhookWarningQueryKey = gitLabWebhookWarningQueryKey(scope, platform);
  const saveChainKey = `${scope}:${platform}`;
  const refusal = useReviewerBillingRefusal(scope);
  const epoch = currentAuthEpoch();

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  return useMutation({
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
    mutationFn: (patch: ConfigPatch) =>
      // Rapid taps (e.g. toggling several focus areas in a row) each send a
      // PATCH; without serializing them, two in-flight saves for the same
      // scope+platform can resolve out of order and the earlier response can
      // stomp the later one's optimistic state. Chaining onto the prior
      // in-flight save for this key keeps them in order — simple FIFO, no
      // dedupe/coalescing.
      chainAccountSave(saveChainKey, async () => {
        assertCurrentReviewerEpoch(epoch);
        // The PATCH only carries edited fields. Server-side field-merge
        // preserves every key absent from the patch, so the mobile client
        // does not need to read back the full config (or any of the
        // org-only/council/manuallyAddedRepositories fields it never loaded)
        // just to send a partial update.
        //
        // Pull each optional field off the patch individually (rather than
        // spreading `patch` first) so the personal tRPC option type can see
        // the already-narrowed numeric arrays — `ConfigPatch` permits
        // string-id repository overrides (bitbucket is org-only by UI
        // construction, but the shared type still allows them), and the
        // personal PATCH schema only accepts numbers.
        const {
          selectedRepositoryIds: rawSelectedRepositoryIds,
          repositoryModelOverrides: rawRepositoryModelOverrides,
          // Council is org-only (the personal PATCH schema does not accept it),
          // so these two keys are pulled out here and forwarded on the org
          // branch only.
          council: rawCouncil,
          councilEnabledRepositoryIds: rawCouncilEnabledRepositoryIds,
          ...restPatch
        } = patch;
        // The personal schema only accepts numeric repository IDs
        // (bitbucket, the only string-ID platform, is org-only). Filtering
        // keeps this a type-safe narrowing rather than a cast; the
        // personal branch is only ever reached with platform !==
        // 'bitbucket' in practice. Only include these keys when the
        // incoming patch actually carries them — an empty array would
        // still be a real edit and could clobber stored values.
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
        // GitLab webhook re-sync is gated server-side on
        // `selectedRepositoryIds` being present in the patch; we send
        // `autoConfigureWebhooks: true` (mobile has no toggle) to match
        // the prior always-true save behavior when a repo selection edit
        // is part of the patch.
        const gitlabAutoConfigure =
          platform === 'gitlab' && rawSelectedRepositoryIds !== undefined
            ? ({ autoConfigureWebhooks: true } as const)
            : ({} as const);

        const result = isPersonal(scope)
          ? await trpcClient.personalReviewAgent.patchReviewConfig.mutate({
              platform: toPersonalPlatform(platform),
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
              organizationId: scope,
              platform,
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
              ...gitlabAutoConfigure,
            });
        // Same reasoning as useToggleReviewer: `success` is typed as `boolean`,
        // not a `true` literal, so a domain failure must throw rather than
        // resolve — otherwise onSuccess callers close sheets/navigate away as
        // if the save worked.
        assertCurrentReviewerEpoch(epoch);
        if (!result.success) {
          throw new Error(i18n.t('codeReviewer.configSaveFailed'));
        }
        // Webhook health is evidence, not the absence of it: only a patch that
        // carries the selection can re-run the project-hook sync, and the
        // server reports `webhookSync: null` when it skips the sync (no
        // connected integration, or no stored hook secret). A save that edits
        // anything else, or one whose sync never ran, must not dismiss a
        // warning whose hooks were not re-checked.
        const webhookSync =
          platform === 'gitlab' && rawSelectedRepositoryIds !== undefined
            ? result.webhookSync
            : null;
        if (webhookSync !== null) {
          queryClient.setQueryData<boolean>(webhookWarningQueryKey, webhookSync.errors.length > 0);
        }
        return result;
      }),
    onMutate: async patch => {
      assertCurrentReviewerEpoch(epoch);
      await queryClient.cancelQueries({ queryKey });
      assertCurrentReviewerEpoch(epoch);
      const generation = nextMutationGeneration(hashKey(queryKey));
      const previous = queryClient.getQueryData<ReviewConfigData>(queryKey);
      queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
        old ? { ...old, ...patch } : old
      );
      return { previous, patch, generation, authEpoch: epoch };
    },
    onError: (error, _patch, context) => {
      if (!isReviewerEpochCurrent(context?.authEpoch ?? epoch)) {
        return;
      }
      if (context?.previous && isLatestMutationGeneration(hashKey(queryKey), context.generation)) {
        const keys = Object.keys(context.patch) as (keyof ConfigPatch)[];
        const restoredFields = pick(context.previous, keys);
        queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
          old ? { ...old, ...restoredFields } : old
        );
      }
      // The server's sentence is English and may describe a refusal the app
      // already explains (the organization trial gate); the toast shows that
      // explanation, never the raw sentence.
      announceReviewerSaveFailure(error, i18n.t('codeReviewer.configSaveFailed'), refusal);
    },
    onSettled: async (...args) => {
      const context = args[3];
      if (!isReviewerEpochCurrent(context?.authEpoch ?? epoch)) {
        return;
      }
      await settleReviewerWrite(queryClient, scope, queryKey);
    },
  });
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
