/* eslint-disable max-lines -- the merge and auto-merge hooks share the provider-aware cache-key seam */
// S8 merge-side mutation hooks, s6: provider-aware through the
// `providerReview` seam. Pattern mirrors the repo's existing
// mutation hooks (useSessionMutations, useSecurityAgentMutations):
//  - `onError` toasts the message and fire-and-forget refreshes the caches
//    too, because a retryable/ambiguous failure (or a stale-head rejection)
//    can leave the overview behind the server's state
//  - `onSuccess` fires the overview and per-PR listFiles refresh without
//    pinning the mutation's settle, and retires stale-head listChecks on
//    GitHub; awaiting reads with the default online mode would hang the
//    mutation while the connectivity manager reports offline
//  - keeps the mutation hook thin and lets the sheet / section handle
//    inline errors (toasts paint behind formSheets)
//
// listChecks is keyed by `(owner, repo, ref)` on GitHub, and the head ref
// changes after a merge / update-branch, so we invalidate the cached check
// list for the mutated PR's expected head only. `listFiles` is keyed by the
// PR triple, so only the mutated PR's file pages are dropped. The provider
// arms mirror this on `providerReview` with the PR identity. Auto-merge
// toggles only the PR overview, so those mutations invalidate only
// `getPullRequest` — never checks or diff file pages.
//
// Provider arms (s6): `mergePullRequest` requires the `expectedHeadSha`
// fence on every provider — the server refuses a moved head with the
// explicit stale-head reason (CONFLICT) before any merge call, and the
// sheet keeps that reason inline without navigating away. The provider
// result `{done, replayed}` is normalized onto the GitHub result shape so
// the existing `assertMergeResult` gate keeps its "never celebrate a
// merge that did not happen" contract. Auto-merge is GitLab-only:
// Bitbucket Cloud has no auto-merge API, and the server answers
// `enableAutoMerge` with `{supported: false, reason}` so the UI shows the
// provider reason instead of failing.

import { useMutation, type UseMutationResult, useQueryClient } from '@tanstack/react-query';

import { prIntentFingerprint } from '@kilocode/app-shared/pr-review';
import {
  type inferRouterInputs,
  type inferRouterOutputs,
  type MobileRouter,
} from '@kilocode/trpc/mobile';

import { providerPrNounKey } from '@/components/pr-review/pr-review-provider-noun';
import { i18n } from '@/i18n';
import { announceForA11y } from '@/lib/a11y/announce';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { trpcClient, useTRPC } from '@/lib/trpc';
import {
  type GitHubPrRef,
  type ProviderPrPlatform,
  type ProviderPrScope,
  providerPrTriple,
} from '@/lib/pr-review/provider-pr-ref';
import {
  providerFingerprintInput,
  type ProviderWriteIdentity,
  providerWriteIdentity,
} from '@/lib/pr-review/provider-write-identity';
import { type ReviewWriteRef, useReviewWriteScope } from '@/lib/pr-review/use-pr-review-mutations';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { MUTATE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import {
  assertMergeResult,
  gateMergeResult,
  type MergePullRequestResult,
} from '@/lib/pr-review/merge/merge-result-gate';
import { MergeNotCompletedError } from '@/lib/pr-review/merge/merge-result-error';
import {
  mergeOperationKey,
  retireMergeOperationKey,
} from '@/lib/pr-review/merge/pr-merge-operation-key';
import {
  isPrMutationRetryable,
  mapPrOperationError,
  prMutationRetryableMessage,
  prOperationNotAdmittedError,
  prOperationToastMessage,
} from '@/lib/pr-review/merge/pr-operation-ledger';
import { useHoistedOperationKey } from '@/lib/operation-key';

type RouterInputs = inferRouterInputs<MobileRouter>;
type RouterOutputs = inferRouterOutputs<MobileRouter>;
type MergePullRequestInput = RouterInputs['githubPrReview']['mergePullRequest'];
type GithubAutoMergeInput = RouterInputs['githubPrReview']['enableAutoMerge'];
type GithubDisableAutoMergeInput = RouterInputs['githubPrReview']['disableAutoMerge'];

type KeysOfUnion<T> = T extends unknown ? keyof T : never;

/**
 * The client-owned fields of a provider mutation input: the provider write
 * identity and `operationKey` are built by the hook from the current scope and
 * operation-key store, never supplied by the merge sheet.
 */
type StripProviderWriteFields<T> = T extends unknown
  ? Omit<T, KeysOfUnion<ProviderWriteIdentity> | 'operationKey'>
  : never;

/**
 * The merge-sheet vars for a provider PR/MR. `method` is a UI concept:
 * GitLab folds it into `squash`, Bitbucket Cloud has only the merge
 * commit, and the fingerprint mirrors the server's `method` field.
 */
type ProviderMergeVars = StripProviderWriteFields<
  RouterInputs['providerReview']['mergePullRequest']
>;
export type MergeVars = MergePullRequestInput | ProviderMergeVars;

/** The auto-merge vars for a provider MR (GitLab; Bitbucket answers unsupported). */
type ProviderEnableAutoMergeVars = StripProviderWriteFields<
  RouterInputs['providerReview']['enableAutoMerge']
>;
type ProviderDisableAutoMergeVars = StripProviderWriteFields<
  RouterInputs['providerReview']['disableAutoMerge']
>;
export type EnableAutoMergeVars = GithubAutoMergeInput | ProviderEnableAutoMergeVars;
type DisableAutoMergeVars = GithubDisableAutoMergeInput | ProviderDisableAutoMergeVars;

type ProviderAutoMergeRequest =
  | { intent: 'enable_auto_merge'; vars: ProviderEnableAutoMergeVars }
  | { intent: 'disable_auto_merge'; vars: ProviderDisableAutoMergeVars };

/**
 * The resolved auto-merge answer across arms, projected from the router's own
 * output schemas: GitHub reports `{enabled, prNodeId}`, the provider seam
 * reports `{supported, reason}` plus the ledger flags. Only `supported: false`
 * (Bitbucket has no auto-merge API) is read back, to keep the success
 * announcement off an unsupported answer.
 */
type AutoMergeOutcome =
  | RouterOutputs['githubPrReview']['enableAutoMerge']
  | RouterOutputs['githubPrReview']['disableAutoMerge']
  | RouterOutputs['providerReview']['enableAutoMerge']
  | RouterOutputs['providerReview']['disableAutoMerge'];

type Trpc = ReturnType<typeof useTRPC>;

function prOverviewKey(trpc: Trpc, scope: ProviderPrScope) {
  if (scope.ref.platform === 'github') {
    return trpc.githubPrReview.getPullRequest.queryKey(providerPrTriple(scope.ref));
  }
  return trpc.providerReview.getPullRequest.queryKey(providerWriteIdentity(scope));
}

function buildPrMutationKeys(trpc: Trpc, scope: ProviderPrScope, expectedHeadSha: string) {
  const overview = prOverviewKey(trpc, scope);
  if (scope.ref.platform === 'github') {
    const triple = providerPrTriple(scope.ref);
    return {
      overview,
      checks: trpc.githubPrReview.listChecks.queryKey({
        owner: triple.owner,
        repo: triple.repo,
        ref: expectedHeadSha,
      }),
      files: trpc.githubPrReview.listFiles.infiniteQueryKey(triple),
      retireStaleChecks: true as const,
    };
  }
  const identity = providerWriteIdentity(scope);
  return {
    overview,
    checks: trpc.providerReview.listChecks.queryKey(identity),
    files: trpc.providerReview.listFiles.infiniteQueryKey(identity),
    retireStaleChecks: false as const,
  };
}

async function invalidatePrCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  keys: ReturnType<typeof buildPrMutationKeys>
): Promise<void> {
  const refreshes = [
    queryClient.invalidateQueries({ queryKey: keys.overview }),
    reconcileFirstPage(queryClient, keys.files),
  ];
  if (keys.retireStaleChecks) {
    // Only unobserved entries are obsolete. A mounted overview still observes
    // the current head's checks (the head SHA does not change on merge, and on
    // update-branch the old observer stays mounted until the refreshed
    // overview propagates the new SHA), so removing an active entry would drop
    // a still-needed cache and force a rebuild/refetch.
    queryClient.removeQueries({ queryKey: keys.checks, exact: true, type: 'inactive' });
  } else {
    refreshes.push(queryClient.invalidateQueries({ queryKey: keys.checks }));
  }
  await Promise.all(refreshes);
}

/**
 * The one fingerprint a merge's key is minted for. Built in one place so the
 * key that admitted the request is the key the outcome retires: the arms only
 * carry the operationKey, never a getter, and no "whatever was last" state is
 * needed to rotate it.
 */
function mergeIntentFingerprint(scope: ProviderPrScope, vars: MergeVars): string {
  if ('owner' in vars) {
    return prIntentFingerprint('merge', vars);
  }
  const identity = providerWriteIdentity(scope);
  const squash = 'squash' in vars ? vars.squash : undefined;
  const commitTitle = 'commitTitle' in vars ? vars.commitTitle : undefined;
  return prIntentFingerprint(
    'merge',
    identity.platform === 'gitlab'
      ? providerFingerprintInput(identity, {
          method: squash ? 'squash' : 'merge',
          commitTitle,
          commitMessage: vars.commitMessage,
          deleteBranch: vars.deleteBranch,
          expectedHeadSha: vars.expectedHeadSha,
        })
      : providerFingerprintInput(identity, {
          method: 'merge',
          commitMessage: vars.commitMessage,
          deleteBranch: vars.deleteBranch,
          expectedHeadSha: vars.expectedHeadSha,
        })
  );
}

/** The GitHub merge arm — the pre-s6 call, unchanged. */
// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function githubMergeResult(
  vars: MergePullRequestInput,
  operationKey: string
): Promise<MergePullRequestResult> {
  return trpcClient.githubPrReview.mergePullRequest.mutate({ ...vars, operationKey });
}

/**
 * The merge-failure sentence with its provider noun filled in. Most catalogs
 * open that sentence with `{{term}}`, and the noun key is the mid-sentence
 * lowercase form, so the noun is capitalized only when it leads the rendered
 * sentence; a catalog that names the noun later keeps the lowercase form.
 */
function mergeNotCompletedMessage(platform: ProviderPrPlatform): string {
  const term = i18n.t(providerPrNounKey(platform));
  const message = i18n.t('prReview.operation.mergeResultNotCompleted', { term });
  if (term.length === 0 || !message.startsWith(term)) {
    return message;
  }
  const initial = term.slice(0, 1).toLocaleUpperCase(i18n.language);
  return initial + term.slice(1) + message.slice(term.length);
}

/**
 * The provider merge arm. One call per platform arm: a conditional spread
 * inside a single literal would cross-multiply the identity union and hand
 * the server gitlab-only fields on a bitbucket call. The layer reports no
 * separate branch-delete outcome: the source-branch removal rides the merge
 * call itself, so a committed merge is always the clean shape for the gate.
 * A `done: false` answer is the same never-celebrate contract as GitHub's
 * `merged: false`, but with provider wording: the default
 * `MergeNotCompletedError` message names GitHub.
 */
async function providerMergeResult(
  scope: ProviderPrScope,
  vars: ProviderMergeVars,
  operationKey: string
): Promise<MergePullRequestResult> {
  const identity = providerWriteIdentity(scope);
  const squash = 'squash' in vars ? vars.squash : undefined;
  const commitTitle = 'commitTitle' in vars ? vars.commitTitle : undefined;
  const merged =
    identity.platform === 'gitlab'
      ? await trpcClient.providerReview.mergePullRequest.mutate({
          ...identity,
          expectedHeadSha: vars.expectedHeadSha,
          ...(squash !== undefined ? { squash } : {}),
          ...(vars.deleteBranch !== undefined ? { deleteBranch: vars.deleteBranch } : {}),
          ...(commitTitle !== undefined ? { commitTitle } : {}),
          ...(vars.commitMessage !== undefined ? { commitMessage: vars.commitMessage } : {}),
          operationKey,
        })
      : await trpcClient.providerReview.mergePullRequest.mutate({
          ...identity,
          expectedHeadSha: vars.expectedHeadSha,
          ...(vars.deleteBranch !== undefined ? { deleteBranch: vars.deleteBranch } : {}),
          ...(vars.commitMessage !== undefined ? { commitMessage: vars.commitMessage } : {}),
          operationKey,
        });
  if (!merged.done) {
    throw new MergeNotCompletedError({
      sha: vars.expectedHeadSha,
      message: mergeNotCompletedMessage(scope.ref.platform),
    });
  }
  return { merged: true, sha: vars.expectedHeadSha, branchDeleted: false };
}

export function useMergePullRequestMutation(ref: ReviewWriteRef) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = useReviewWriteScope(ref);

  // P0-B-08: gate success on the authoritative `merged: true` result
  // BEFORE React Query resolves the mutation. The server only treats
  // `merged: true` as a real merge — a `merged: false` reply (e.g. a 405
  // "not mergeable" where GitHub refuses) must NOT be celebrated as a
  // success. `assertMergeResult` throws `MergeNotCompletedError` on
  // `merged !== true`; that throw lands in `onError` and the sheet's
  // existing classification effect treats it as RETRYABLE (NOT terminal
  // bad-request), so the submit button stays enabled and the user can
  // retry. The typed return is preserved so `performSubmit` can read
  // the sha / branchDeleted / branchDeleteError off the resolved value.
  //
  // P1-A-08c: the retained operation key rides the input so a same-key retry
  // reconciles against authoritative PR state before ever re-merging — including
  // a retry from a merge screen that was dismissed and reopened, which is why
  // the key lives in the merge domain's store rather than in this hook.
  return useMutation<MergePullRequestResult, Error, MergeVars>({
    ...MUTATE_WHILE_OFFLINE,
    mutationFn: async input => {
      const fingerprint = mergeIntentFingerprint(scope, input);
      const operationKey = mergeOperationKey(fingerprint);
      if (operationKey === null) {
        // The store keeps only unresolved intents and never evicts one to make
        // room, so it refuses a new intent once it is full. Sending anyway would
        // give the write no ledger identity to dedupe a retry against, and a
        // retry cannot succeed while every slot holds an unresolved write, so
        // the refusal is not presented as one.
        throw prOperationNotAdmittedError(prMutationRetryableMessage('merge'));
      }
      try {
        const result =
          scope.ref.platform === 'github'
            ? await githubMergeResult(input as MergePullRequestInput, operationKey)
            : await providerMergeResult(scope, input as ProviderMergeVars, operationKey);
        // Throws on `merged: false`; returns the gate on clean / partial.
        assertMergeResult(result);
        retireMergeOperationKey(fingerprint, operationKey);
        return result;
      } catch (error) {
        if (!isPrMutationRetryable(error)) {
          retireMergeOperationKey(fingerprint, operationKey);
        }
        throw mapPrOperationError(error, 'merge');
      }
    },
    onSuccess: (result: MergePullRequestResult, vars) => {
      // One announcement owner per outcome. `assertMergeResult` gated
      // `merged: true` before this runs, so only clean and partial
      // outcomes reach here. The partial announcement carries the full
      // merged-but-branch-delete-failed message; the persistent banner
      // (which renders that text) has no live region of its own.
      const gate = gateMergeResult(result);
      const message =
        gate.kind === 'partial'
          ? i18n.t('prReview.merge.partialSuccessBanner.accessibility', { reason: gate.reason })
          : i18n.t('prReview.overview.stateMerged');
      announceForA11y(message);
      // Do not pin the mutation settle on reads that use the default online
      // network mode: offline they pause, keeping the sheet pending.
      void invalidatePrCaches(queryClient, buildPrMutationKeys(trpc, scope, vars.expectedHeadSha));
    },
    onError: (error: { message: string }, vars: MergeVars) => {
      announcingToast.error(prOperationToastMessage(error, 'merge'));
      // A stale-head CONFLICT, `merged:false`, or an ambiguous timeout may
      // have changed the PR (or merged it); refresh the overview and caches
      // without pinning the mutation settle on the refetch.
      void invalidatePrCaches(queryClient, buildPrMutationKeys(trpc, scope, vars.expectedHeadSha));
    },
  });
}

/**
 * Update the branch from its base. The procedure and its caches are GitHub's,
 * so the hook takes a GitHub pull request ref: a GitLab or Bitbucket ref, or a
 * provider-neutral triple, does not type-check into this arm.
 */
export function useUpdateBranchMutation(ref: GitHubPrRef) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope: ProviderPrScope = { ref, organizationId: null };

  return useMutation(
    trpc.githubPrReview.updateBranch.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onError: (error: { message: string }, vars) => {
        announcingToast.error(error.message);
        // A stale-head rejection still means the head moved; refresh the
        // overview and retire obsolete checks without awaiting the refetch.
        void invalidatePrCaches(
          queryClient,
          buildPrMutationKeys(trpc, scope, vars.expectedHeadSha)
        );
      },
      onSuccess: (_data, vars) => {
        // The writes run while offline, so the refresh must not pin the
        // mutation's settle on an online-only query refetch.
        void invalidatePrCaches(
          queryClient,
          buildPrMutationKeys(trpc, scope, vars.expectedHeadSha)
        );
      },
    })
  );
}

/**
 * The provider auto-merge arm shared by enable and disable. The intent selects
 * both the procedure and the operation-key fingerprint so key rotation and
 * error mapping stay aligned across both hooks.
 */
async function providerAutoMerge(
  scope: ProviderPrScope & { readonly ref: Exclude<ProviderPrScope['ref'], GitHubPrRef> },
  request: ProviderAutoMergeRequest,
  {
    getKey,
    rotateKey,
  }: {
    getKey: (fingerprint: string) => string;
    rotateKey: () => void;
  }
) {
  const { intent, vars } = request;
  const input = {
    ...providerWriteIdentity(scope),
    expectedHeadSha: vars.expectedHeadSha,
    operationKey: getKey(
      prIntentFingerprint(
        intent,
        providerFingerprintInput(scope.ref, { expectedHeadSha: vars.expectedHeadSha })
      )
    ),
  };
  try {
    const result =
      request.intent === 'enable_auto_merge'
        ? await trpcClient.providerReview.enableAutoMerge.mutate({
            ...input,
            expectedHeadSha: request.vars.expectedHeadSha,
          })
        : await trpcClient.providerReview.disableAutoMerge.mutate(input);
    rotateKey();
    return result;
  } catch (error) {
    if (!isPrMutationRetryable(error)) {
      rotateKey();
    }
    throw mapPrOperationError(error, 'merge');
  }
}

type AutoMergeIntent = 'enable_auto_merge' | 'disable_auto_merge';
type AutoMergeVarsFor<T extends AutoMergeIntent> = T extends 'enable_auto_merge'
  ? EnableAutoMergeVars
  : DisableAutoMergeVars;

function useAutoMergeMutation<T extends AutoMergeIntent>(
  ref: ReviewWriteRef,
  intent: T
): UseMutationResult<AutoMergeOutcome, Error, AutoMergeVarsFor<T>> {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = useReviewWriteScope(ref);
  const overviewKey = prOverviewKey(trpc, scope);
  const { getKey, rotateKey } = useHoistedOperationKey();
  const isEnable = intent === 'enable_auto_merge';

  return useMutation<AutoMergeOutcome, Error, AutoMergeVarsFor<T>>({
    ...MUTATE_WHILE_OFFLINE,
    mutationFn: (vars: AutoMergeVarsFor<T>) => {
      if (scope.ref.platform === 'github') {
        return isEnable
          ? trpcClient.githubPrReview.enableAutoMerge.mutate(vars as GithubAutoMergeInput)
          : trpcClient.githubPrReview.disableAutoMerge.mutate(vars as GithubDisableAutoMergeInput);
      }
      return isEnable
        ? providerAutoMerge(
            { ...scope, ref: scope.ref },
            { intent, vars: vars as ProviderEnableAutoMergeVars },
            { getKey, rotateKey }
          )
        : providerAutoMerge(
            { ...scope, ref: scope.ref },
            { intent: 'disable_auto_merge', vars: vars as ProviderDisableAutoMergeVars },
            { getKey, rotateKey }
          );
    },
    onSuccess: (result: AutoMergeOutcome) => {
      // Bare success announcement beside the merge sheet's existing
      // auto-merge success effect (haptic + refetch + dismiss). A
      // `supported: false` answer (Bitbucket) is not a success — the
      // sheet renders the provider reason instead.
      if (isEnable) {
        if ('supported' in result && !result.supported) {
          return;
        }
        announceForA11y(i18n.t('prReview.announce.autoMergeEnabled'));
      }
      void queryClient.invalidateQueries({ queryKey: overviewKey });
    },
    onError: (error: { message: string }) => {
      announcingToast.error(error.message);
      // An ambiguous failure may have armed or cancelled auto-merge on the server.
      void queryClient.invalidateQueries({ queryKey: overviewKey });
    },
  });
}

/**
 * Arm auto-merge. GitHub keeps its exact pre-s6 path; GitLab arms
 * merge-when-pipeline-succeeds fenced on the head; Bitbucket Cloud has no
 * auto-merge API, so the server answers `{supported: false, reason}` —
 * the sheet shows the reason instead of celebrating.
 */
export function useEnableAutoMergeMutation(ref: ReviewWriteRef) {
  return useAutoMergeMutation(ref, 'enable_auto_merge');
}

/** Cancel auto-merge. Same arms as `useEnableAutoMergeMutation`. */
export function useDisableAutoMergeMutation(ref: ReviewWriteRef) {
  return useAutoMergeMutation(ref, 'disable_auto_merge');
}
