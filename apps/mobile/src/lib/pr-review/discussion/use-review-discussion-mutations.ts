/* eslint-disable max-lines -- the reply, resolve-toggle, and reaction suites share one mutation harness for the discussion seam */
// Discussion-tab mutations for the PR review surface, s6: provider-aware
// through the `providerReview` seam.
//
//   - `replyToComment`        — NOT optimistic (per S7b contract):
//                                the comment is appended only after the
//                                server confirms, and page one of the
//                                list is reconciled on settle so the
//                                next render includes the new comment.
//                                The mutation hook toasts `onError` and
//                                the inline reply input keeps its own
//                                error state so the user can retry.
//
//   - `addPrComment`          — the regular PR conversation (issue)
//                                comment. Same non-optimistic contract
//                                as replies: the comment is appended
//                                only after the server confirms, and
//                                the settle reconcile of page one of
//                                `listReviewThreads` (which fetches the
//                                conversation comments) makes the
//                                posted comment appear on the next
//                                render. Success announces for a11y.
//
//   - `resolveThread` /
//     `unresolveThread`       — OPTIMISTIC. The reducer flips the
//                                thread's resolved flag in the cached
//                                threads infinite query (GitHub's
//                                `listReviewThreads`, a provider's
//                                `listDiscussions`), snapshots the
//                                previous data in `onMutate`, and rolls
//                                it back in `onError`. Page one is
//                                reconciled only on error so a re-fetch
//                                matches the server's eventual state,
//                                including after a lost response. A
//                                successful write cancels any in-flight
//                                refetch and re-asserts the optimistic
//                                state instead of refetching page one.
//
//   - `addReaction` /
//     `removeReaction`        — OPTIMISTIC. Same pattern as resolve,
//                                but the reducer walks into a specific
//                                comment inside a specific thread to
//                                flip `count` + `viewerHasReacted`.
//                                Reconciles page one only on error; a
//                                successful write re-asserts the target
//                                viewer state without refetching.
//                                GitHub-only:
//                                no provider exposes reactions through
//                                the seam (the capability flag gates
//                                the affordance in `CommentRow`).
//
// Provider arms (s6): every hook takes an optional `ProviderPrRef`. The
// discussion tree passes none and the hooks read the live provider scope
// from context, so the non-provider surface keeps the exact GitHub-shaped
// calls it made before. The thread id is provider-native on every arm
// (`ProviderPrThread.threadId` is GitLab's discussion id and Bitbucket's
// root-comment id verbatim), so `{threadId}` vars work unchanged; the
// reply vars additionally carry the provider comment id (`nodeId`) for
// Bitbucket, whose replies attach to a parent comment, not a thread.
//
// Why we do NOT coalesce these into the existing
// `useCreateReviewCommentMutation` / `useSubmitReviewMutation` hooks:
// those are the inline / pending-review path; discussion replies and
// reactions are independent mutations on already-posted comments, so
// they belong in their own hook (and their own file) to keep the
// queryKey surface area narrow.

import { type Query, useMutation, useQueryClient } from '@tanstack/react-query';
import * as z from 'zod';

import { prIntentFingerprint } from '@kilocode/app-shared/pr-review';
import { type ProviderPrRef } from '@kilocode/app-shared/provider-review';

import { i18n } from '@/i18n';
import { announceForA11y } from '@/lib/a11y/announce';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { AccountChangedError, chainAccountSave } from '@/lib/hooks/account-save-chain';
import {
  type GitHubPrRef,
  providerPrRefKey,
  type ProviderPrScope,
  providerPrTriple,
  useProviderPrScope,
} from '@/lib/pr-review/provider-pr-ref';
import {
  isProviderPrWriteScope,
  providerFingerprintInput,
  type ProviderPrWriteScope,
  providerWriteIdentity,
} from '@/lib/pr-review/provider-write-identity';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { useHoistedOperationKey } from '@/lib/operation-key';
import {
  isPrMutationRetryable,
  mapPrOperationError,
  prMutationRetryableMessage,
  prOperationToastMessage,
} from '@/lib/pr-review/merge/pr-operation-ledger';
import { hasInFlightFirstPageFetch, reconcileFirstPage } from '@/lib/query/infinite-retention';
import { withUiDeadline } from '@/lib/ui-deadline';

import { githubReviewThreadsGenerationKey } from './discussion-generation-key';
import {
  applyReactionState,
  applyReactionToggle,
  applyResolveToggle,
  type ReviewReactionContent,
  type ReviewThreadsInfiniteData,
} from './review-discussion-types';

/** One page of provider threads, at the runtime shape the read layer caches. */
type ProviderThreadsPage = {
  threads: { threadId: string; resolved: boolean }[];
  nextCursor: string | null;
};

/** The infinite container the provider threads query caches the pages in. */
type ProviderThreadsCache = {
  pages: ProviderThreadsPage[];
};

/** Flip one provider thread's resolved flag across the cached pages. */
export function applyProviderResolveToggle<T extends ProviderThreadsPage>(
  pages: { pages: T[] } | undefined,
  threadId: string,
  resolved: boolean
): { pages: T[] } | undefined {
  if (!pages) {
    return pages;
  }
  return {
    ...pages,
    pages: pages.pages.map(page =>
      page.threads.some(thread => thread.threadId === threadId)
        ? {
            ...page,
            threads: page.threads.map(thread =>
              thread.threadId === threadId ? { ...thread, resolved } : thread
            ),
          }
        : page
    ),
  };
}

/**
 * The scope the discussion write runs under. With an explicit ref the
 * caller's organization (from the live provider scope) rides along; with
 * none the GitHub-shaped fallback keeps the pre-s6 behavior byte-for-byte.
 */
function useDiscussionScope(ref?: ProviderPrRef): ProviderPrScope {
  const scope = useProviderPrScope(
    ref ? providerPrTriple(ref) : { owner: '', repo: '', number: 0 }
  );
  return ref ? { ref, organizationId: scope.organizationId } : scope;
}

/** A populated GitHub ref — the only shape that can build a scoped query key. */
function isScopedGithubRef(ref: ProviderPrRef | undefined): ref is GitHubPrRef {
  return ref?.platform === 'github' && ref.owner !== '' && ref.repo !== '' && ref.number > 0;
}

// Every discussion mutation on one PR snapshots that PR's threads infinite
// query, so one shared generation key guards all rollbacks across
// resolve/unresolve/reaction writes for that PR. Unscoped GitHub callers keep
// the procedure-wide path filter fallback so they do not miss the cache.
function useGithubDiscussionKeys(ref?: ProviderPrRef) {
  const trpc = useTRPC();
  // An explicit ref wins; without one, a live provider scope still names the
  // PR the surface is showing. The empty fallback means no provider route is
  // mounted, so unscoped GitHub callers keep the procedure-wide path filter.
  const liveScope = useProviderPrScope({ owner: '', repo: '', number: 0 });
  const scopedRef = ref ?? liveScope.ref;
  if (isScopedGithubRef(scopedRef)) {
    return {
      threadsFilter: {
        queryKey: trpc.githubPrReview.listReviewThreads.infiniteQueryKey(
          providerPrTriple(scopedRef)
        ),
      },
      generationKey: githubReviewThreadsGenerationKey(scopedRef),
    };
  }
  return {
    threadsFilter: trpc.githubPrReview.listReviewThreads.pathFilter(),
    generationKey: 'githubPrReview.listReviewThreads',
  };
}

function useDiscussionKeys(scope: ProviderPrScope) {
  const trpc = useTRPC();
  if (!isProviderPrWriteScope(scope)) {
    if (isScopedGithubRef(scope.ref)) {
      return {
        threadsFilter: {
          queryKey: trpc.githubPrReview.listReviewThreads.infiniteQueryKey(
            providerPrTriple(scope.ref)
          ),
        },
        generationKey: githubReviewThreadsGenerationKey(scope.ref),
      };
    }
    return {
      threadsFilter: trpc.githubPrReview.listReviewThreads.pathFilter(),
      generationKey: 'githubPrReview.listReviewThreads',
    };
  }
  return {
    threadsFilter: {
      queryKey: trpc.providerReview.listDiscussions.infiniteQueryKey(providerWriteIdentity(scope)),
    },
    generationKey: `providerReview.listDiscussions@${providerPrRefKey(scope.ref)}`,
  };
}

/**
 * The keys a conversation-comment reconcile runs against. Without an explicit
 * or live ref, the GitHub fallback is the procedure-wide path filter, which is
 * too broad for `reconcileFirstPage` (it drops unmounted PRs' retained pages).
 * The comment input already carries the commented PR's identity, so GitHub
 * scopes to that PR; provider arms carry their identity in the live scope.
 */
function discussionKeysForInput(params: {
  trpc: ReturnType<typeof useTRPC>;
  scope: ProviderPrScope;
  keys: ReturnType<typeof useDiscussionKeys>;
  input: { owner: string; repo: string; number: number };
}): ReturnType<typeof useDiscussionKeys> {
  const { trpc, scope, keys, input } = params;
  if (scope.ref.platform !== 'github' || isScopedGithubRef(scope.ref)) {
    return keys;
  }
  return {
    threadsFilter: {
      queryKey: trpc.githubPrReview.listReviewThreads.infiniteQueryKey({
        owner: input.owner,
        repo: input.repo,
        number: input.number,
      }),
    },
    generationKey: keys.generationKey,
  };
}

// Fire-and-forget ON PURPOSE: v5 dispatches a mutation's terminal state only
// after `onSuccess` resolves, and a blocked/offline network hangs the refetch
// the invalidation triggers — an awaited reconcile would pin the composer/reply
// UI on an endless spinner with no inline error even after the UI deadline
// settles the write (uxs2 spot check, e6-offline-hang). The reconcile still
// marks the cache stale and refreshes page one in the background once the
// network returns; the posted comment renders on that next fetch.
function reconcileDiscussionCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  keys: { threadsFilter: { queryKey: readonly unknown[] } }
): void {
  void reconcileFirstPage(queryClient, keys.threadsFilter.queryKey);
}

// A target-scoped generation key lets a successful write re-assert its own
// optimistic view even when a newer mutation on another thread/comment has
// started. The older write's re-assertion is idempotent and target-scoped, so
// it cannot overwrite the newer mutation's unrelated entity.
function discussionTargetGenerationKey(generationKey: string, ...target: string[]): string {
  return `${generationKey}:target:${JSON.stringify(target)}`;
}

const firstPageFetchOptionsSchema = z.looseObject({ pages: z.number() });
const infinitePagesSchema = z.looseObject({ pages: z.array(z.unknown()) });

// Whether an in-flight fetch on the threads cache is a page-one fetch whose
// cancellation should be followed by a page-one reconcile. A load-more or a
// background refetch of retained pages must not be replayed through a
// page-one reconcile: that replaces `pages` with page one and drops the
// retained pages 2..N.
function isFirstPageFetch(query: Query): boolean {
  // A load-more only appends a page; replaying it as a page-one reconcile
  // would discard the pages already retained before the load-more completes.
  if (query.state.fetchMeta?.fetchMore) {
    return false;
  }
  // `reconcileFirstPage` passes its one-page override per fetch without writing
  // `pages` back to `query.options`. Tracked intent keeps a page-one reconcile
  // over retained pages from looking like a multi-page background refetch.
  if (hasInFlightFirstPageFetch(query)) {
    return true;
  }
  const fetchOptions = firstPageFetchOptionsSchema.safeParse(query.options);
  if (fetchOptions.success) {
    return fetchOptions.data.pages <= 1;
  }
  const data = infinitePagesSchema.safeParse(query.state.data);
  return !data.success || data.data.pages.length <= 1;
}

function hadInFlightFirstPageFetch(
  queryClient: ReturnType<typeof useQueryClient>,
  keys: { threadsFilter: { queryKey: readonly unknown[] } }
): boolean {
  const inFlight = queryClient
    .getQueryCache()
    .findAll({ queryKey: keys.threadsFilter.queryKey })
    .filter(query => query.state.fetchStatus !== 'idle');
  return inFlight.length > 0 && inFlight.every(query => isFirstPageFetch(query));
}

// Re-assert one target's optimistic state after its write commits. A fetch
// that was in flight when the write settled may have carried committed
// content from another mutation (a reply/PR-comment reconcile, a failed
// mutation's recovery reconcile, or a comment edit/delete reconcile). Cancel
// it so stale server state cannot overwrite the optimistic target, then
// re-trigger the reconcile when a page-one fetch was in flight so that
// committed content is not lost with the cancelled fetch.
async function settleOptimisticDiscussionSuccess(params: {
  queryClient: ReturnType<typeof useQueryClient>;
  keys: { threadsFilter: { queryKey: readonly unknown[] } };
  targetKey: string;
  targetGeneration: number;
  apply: () => void;
}): Promise<void> {
  const { queryClient, keys, targetKey, targetGeneration, apply } = params;
  if (!isLatestMutationGeneration(targetKey, targetGeneration)) {
    return;
  }
  const shouldReplayReconcile = hadInFlightFirstPageFetch(queryClient, keys);
  await queryClient.cancelQueries(keys.threadsFilter);
  if (!isLatestMutationGeneration(targetKey, targetGeneration)) {
    if (shouldReplayReconcile) {
      reconcileDiscussionCaches(queryClient, keys);
    }
    return;
  }
  apply();
  if (shouldReplayReconcile) {
    reconcileDiscussionCaches(queryClient, keys);
  }
}

// The surfaces that own a discussion composer/reply input.
type DiscussionErrorSurface = 'reply' | 'pr-comment';

/**
 * Toast copy for a discussion mutation failure. The ledger markers and the
 * code-classified rejections keep the existing display mapping; a GENERIC
 * retryable failure must not surface the raw provider message — the toast
 * mirrors the inline retryable copy instead.
 */
function discussionErrorToastMessage(error: unknown, surface: DiscussionErrorSurface): string {
  if (mapPrOperationError(error, surface) !== error) {
    return prOperationToastMessage(error, surface);
  }
  if (classifyPrReviewMutationError(error).kind === 'retryable') {
    return prMutationRetryableMessage(surface);
  }
  return prOperationToastMessage(error, surface);
}

// ── Reply (not optimistic) ────────────────────────────────────────────

type ReplyToCommentInput = {
  owner: string;
  repo: string;
  number: number;
  commentId: number;
  body: string;
};

/**
 * The provider reply vars: `threadId` is the GitLab discussion id (GitLab
 * replies land inside a discussion); `commentNodeId` is the provider
 * comment id Bitbucket attaches a reply to. Both carry the provider-native
 * string ids the read layer keeps in `threadId` / `nodeId`.
 */
type ProviderReplyVars = {
  threadId: string;
  commentNodeId: string;
  body: string;
};
export type ReplyVars = ReplyToCommentInput | ProviderReplyVars;

export function useReplyToCommentMutation(ref?: ProviderPrRef) {
  const queryClient = useQueryClient();
  const scope = useDiscussionScope(ref);
  const keys = useDiscussionKeys(scope);
  const { getKey, rotateKey } = useHoistedOperationKey();

  return useMutation({
    mutationFn: async (input: ReplyVars) => {
      try {
        if (!isProviderPrWriteScope(scope)) {
          const vars = input as ReplyToCommentInput;
          const result = await trpcClient.githubPrReview.replyToComment.mutate({
            ...vars,
            operationKey: getKey(prIntentFingerprint('reply_comment', vars)),
          });
          rotateKey();
          return result;
        }
        const vars = input as ProviderReplyVars;
        const commentId = scope.ref.platform === 'gitlab' ? vars.threadId : vars.commentNodeId;
        const operationKey = getKey(
          prIntentFingerprint(
            'reply_comment',
            providerFingerprintInput(scope.ref, { commentId, body: vars.body })
          )
        );
        // One call per platform arm: a conditional spread inside a single
        // literal would cross-multiply the identity union with the id
        // union and hand the server gitlab+commentId shapes.
        const identity = providerWriteIdentity(scope);
        const result =
          identity.platform === 'gitlab'
            ? await trpcClient.providerReview.replyToComment.mutate({
                ...identity,
                discussionId: vars.threadId,
                body: vars.body,
                operationKey,
              })
            : await trpcClient.providerReview.replyToComment.mutate({
                ...identity,
                commentId: vars.commentNodeId,
                body: vars.body,
                operationKey,
              });
        rotateKey();
        return result;
      } catch (error) {
        if (!isPrMutationRetryable(error)) {
          rotateKey();
        }
        throw mapPrOperationError(error, 'reply');
      }
    },
    onError: (error: { message: string }) => {
      announcingToast.error(discussionErrorToastMessage(error, 'reply'));
      reconcileDiscussionCaches(queryClient, keys);
    },
    onSuccess: () => {
      reconcileDiscussionCaches(queryClient, keys);
    },
  });
}

/** The reply write surface shared by the discussion thread and its composer. */
export type ReplyMutation = Pick<ReturnType<typeof useReplyToCommentMutation>, 'mutateAsync'>;

// ── Regular PR conversation (issue) comment (not optimistic) ─────────

export type AddPrCommentInput = {
  owner: string;
  repo: string;
  number: number;
  body: string;
};

// A blocked/offline request can hang the underlying fetch indefinitely; the
// composer must never sit on a disabled Cancel + endless spinner (uxs2 spot
// check, e6-offline-hang). Bound the wait like the rename modal does
// (SAVE_UI_DEADLINE_MS there): past the deadline the mutation settles with
// the retryable "taking longer" copy, the draft stays intact, and a same-key
// retry is ledger-deduped if the original write eventually lands.
const PR_COMMENT_UI_DEADLINE_MS = 15_000;

export function useAddPrCommentMutation(ref?: ProviderPrRef) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const scope = useDiscussionScope(ref);
  const keys = useDiscussionKeys(scope);
  const { getKey, rotateKey } = useHoistedOperationKey();

  return useMutation({
    mutationFn: async (input: AddPrCommentInput) => {
      try {
        if (isProviderPrWriteScope(scope)) {
          // The provider arm posts an unanchored top-level note: a
          // conversation comment is not pinned to a diff position, so no
          // `anchor` rides the input or the fingerprint.
          const identity = providerWriteIdentity(scope);
          const result = await withUiDeadline(
            trpcClient.providerReview.addComment.mutate({
              ...identity,
              body: input.body,
              operationKey: getKey(
                prIntentFingerprint(
                  'create_review_comment',
                  providerFingerprintInput(scope.ref, { body: input.body })
                )
              ),
            }),
            PR_COMMENT_UI_DEADLINE_MS
          );
          rotateKey();
          return result;
        }
        const result = await withUiDeadline(
          trpcClient.githubPrReview.addIssueComment.mutate({
            ...input,
            operationKey: getKey(prIntentFingerprint('add_pr_comment', input)),
          }),
          PR_COMMENT_UI_DEADLINE_MS
        );
        rotateKey();
        return result;
      } catch (error) {
        if (!isPrMutationRetryable(error)) {
          rotateKey();
        }
        throw mapPrOperationError(error, 'pr-comment');
      }
    },
    onSuccess: (_data, input: AddPrCommentInput) => {
      // Bare success announcement, mirroring useCreateReviewCommentMutation.
      announceForA11y(i18n.t('prReview.announce.commentPosted'));
      reconcileDiscussionCaches(queryClient, discussionKeysForInput({ trpc, scope, keys, input }));
    },
    onError: (error: { message: string }, input: AddPrCommentInput) => {
      announcingToast.error(discussionErrorToastMessage(error, 'pr-comment'));
      // A UI-deadline/ambiguous failure may have posted the comment; reconcile
      // the commented PR's page one without awaiting the refetch.
      reconcileDiscussionCaches(queryClient, discussionKeysForInput({ trpc, scope, keys, input }));
    },
  });
}

// ── Resolve / unresolve (optimistic) ──────────────────────────────────

/**
 * Per-mutation pending tracker for resolve/unresolve writes. `track` is called
 * when a write starts and its returned release runs once that write settles, so
 * the provider can reference-count concurrent writes per thread.
 */
export type ResolvePendingTracker = {
  readonly track: (threadId: string) => () => void;
};

/**
 * The optimistic resolve/unresolve write. The GitHub arm keeps the exact
 * pre-s6 call (no operation key — the GitHub thread procedures are not
 * ledgered); the provider arms ledger the write with the s1 provider
 * fingerprint and flip the provider-shaped cache (`resolved`, not
 * `isResolved`).
 */
function useResolveToggleMutation({
  ref,
  resolved,
  mutateGithub,
  pendingTracker,
}: {
  ref: ProviderPrRef | undefined;
  resolved: boolean;
  mutateGithub: (vars: { threadId: string }) => Promise<void>;
  pendingTracker?: ResolvePendingTracker;
}) {
  const queryClient = useQueryClient();
  const scope = useDiscussionScope(ref);
  const keys = useDiscussionKeys(scope);
  const { getKey, rotateKey } = useHoistedOperationKey();

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  return useMutation({
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { threadId: string }) =>
      // The GitHub arm keeps the pre-s6 chainSave key so its serialization is
      // unchanged; provider keys fold the platform to stay disjoint.
      chainAccountSave(
        scope.ref.platform === 'github'
          ? `pr-thread:${vars.threadId}`
          : `pr-thread:${scope.ref.platform}:${vars.threadId}`,
        async () => {
          if (!isProviderPrWriteScope(scope)) {
            return mutateGithub(vars);
          }
          try {
            const input = providerResolveInput(scope, {
              threadId: vars.threadId,
              resolve: resolved,
              getKey,
            });
            const result = resolved
              ? await trpcClient.providerReview.resolveThread.mutate(input)
              : await trpcClient.providerReview.unresolveThread.mutate(input);
            rotateKey();
            return result;
          } catch (error) {
            if (!isPrMutationRetryable(error)) {
              rotateKey();
            }
            // Not 'reply': the ledger's `operation_in_progress` copy must name
            // the resolve/unresolve the user just repeated, not a reply.
            throw mapPrOperationError(error, 'resolve');
          }
        }
      ),
    onMutate: async ({ threadId }) => {
      const releasePending = pendingTracker?.track(threadId);
      try {
        await queryClient.cancelQueries(keys.threadsFilter);
        const generation = nextMutationGeneration(keys.generationKey);
        const targetGeneration = nextMutationGeneration(
          discussionTargetGenerationKey(keys.generationKey, 'resolve', threadId)
        );
        if (scope.ref.platform === 'github') {
          const previous = queryClient.getQueriesData<ReviewThreadsInfiniteData>(
            keys.threadsFilter
          );
          queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsFilter, old =>
            applyResolveToggle(old, threadId, resolved)
          );
          return { previous, generation, targetGeneration, releasePending };
        }
        const previous = queryClient.getQueriesData<ProviderThreadsCache>(keys.threadsFilter);
        queryClient.setQueriesData<ProviderThreadsCache>(keys.threadsFilter, old =>
          applyProviderResolveToggle(old, threadId, resolved)
        );
        return { previous, generation, targetGeneration, releasePending };
      } catch (error) {
        releasePending?.();
        throw error;
      }
    },
    onError: (error, _input, context) => {
      if (context?.previous && isLatestMutationGeneration(keys.generationKey, context.generation)) {
        for (const [key, data] of context.previous) {
          queryClient.setQueryData(key, data);
        }
      }
      if (!(error instanceof AccountChangedError)) {
        announcingToast.error(error.message);
      }
      reconcileDiscussionCaches(queryClient, keys);
    },
    // A page-one refetch started after `onMutate` (a reply reconcile, a failed
    // mutation's reconcile, pull-to-refresh, or a focus/stale refetch) can
    // deliver pre-mutation server state before this write settles and overwrite
    // the optimistic cache. Cancel any in-flight refetch and re-assert the
    // idempotent resolve result without forcing a page-one refetch on success.
    onSuccess: async (_data, { threadId }, context) => {
      await settleOptimisticDiscussionSuccess({
        queryClient,
        keys,
        targetKey: discussionTargetGenerationKey(keys.generationKey, 'resolve', threadId),
        targetGeneration: context.targetGeneration,
        apply: () => {
          if (scope.ref.platform === 'github') {
            queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsFilter, old =>
              applyResolveToggle(old, threadId, resolved)
            );
          } else {
            queryClient.setQueriesData<ProviderThreadsCache>(keys.threadsFilter, old =>
              applyProviderResolveToggle(old, threadId, resolved)
            );
          }
        },
      });
    },
    onSettled: (...args) => {
      args[3]?.releasePending?.();
    },
  });
}

/** The provider `resolveThread` / `unresolveThread` input for one thread. */
function providerResolveInput(
  scope: ProviderPrWriteScope,
  args: {
    threadId: string;
    resolve: boolean;
    getKey: (fingerprint: string) => string;
  }
) {
  const { threadId, resolve, getKey } = args;
  const identity = providerWriteIdentity(scope);
  const intent = resolve ? 'resolve_thread' : 'unresolve_thread';
  // The fingerprint rides the platform-narrowed identity: its gitlab/
  // bitbucket arms carry exactly the s1 ref fields the server hashes.
  const fingerprint = providerFingerprintInput(identity, { threadId });
  if (identity.platform === 'gitlab') {
    return {
      ...identity,
      discussionId: threadId,
      operationKey: getKey(prIntentFingerprint(intent, fingerprint)),
    };
  }
  return {
    ...identity,
    threadId,
    operationKey: getKey(prIntentFingerprint(intent, fingerprint)),
  };
}

export function useResolveThreadMutation(
  ref?: ProviderPrRef,
  pendingTracker?: ResolvePendingTracker
) {
  return useResolveToggleMutation({
    ref,
    resolved: true,
    mutateGithub: async vars => {
      await trpcClient.githubPrReview.resolveThread.mutate(vars);
    },
    pendingTracker,
  });
}

export function useUnresolveThreadMutation(
  ref?: ProviderPrRef,
  pendingTracker?: ResolvePendingTracker
) {
  return useResolveToggleMutation({
    ref,
    resolved: false,
    mutateGithub: async vars => {
      await trpcClient.githubPrReview.unresolveThread.mutate(vars);
    },
    pendingTracker,
  });
}

// ── Reactions (optimistic) ────────────────────────────────────────────

// The reaction mutation DTO only carries `{commentNodeId, content}`. The
// optimistic cache walk also needs the owning `threadId`, which is NOT a DTO
// field — so the hook is constructed PER THREAD and closes over `threadId`
// (the caller passes only the DTO fields to `.mutate`).
export function useAddReactionMutation(threadId: string, ref?: ProviderPrRef) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const keys = useGithubDiscussionKeys(ref);

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  return useMutation(
    trpc.githubPrReview.addReaction.mutationOptions({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      onMutate: async ({ commentNodeId, content }) => {
        await queryClient.cancelQueries(keys.threadsFilter);
        const generation = nextMutationGeneration(keys.generationKey);
        const targetGeneration = nextMutationGeneration(
          discussionTargetGenerationKey(
            keys.generationKey,
            'reaction',
            threadId,
            commentNodeId,
            content
          )
        );
        const previous = queryClient.getQueriesData<ReviewThreadsInfiniteData>(keys.threadsFilter);
        queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsFilter, old =>
          applyReactionToggle({
            data: old,
            threadId,
            commentNodeId,
            content: content as ReviewReactionContent,
          })
        );
        return { previous, generation, targetGeneration };
      },
      onError: (error, _input, context) => {
        if (
          context?.previous &&
          isLatestMutationGeneration(keys.generationKey, context.generation)
        ) {
          for (const [key, data] of context.previous) {
            queryClient.setQueryData<ReviewThreadsInfiniteData>(key, data);
          }
        }
        announcingToast.error(error.message);
        reconcileDiscussionCaches(queryClient, keys);
      },
      onSuccess: async (_data, { commentNodeId, content }, context) => {
        await settleOptimisticDiscussionSuccess({
          queryClient,
          keys,
          targetKey: discussionTargetGenerationKey(
            keys.generationKey,
            'reaction',
            threadId,
            commentNodeId,
            content
          ),
          targetGeneration: context.targetGeneration,
          apply: () => {
            queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsFilter, old =>
              applyReactionState({
                data: old,
                threadId,
                commentNodeId,
                content: content as ReviewReactionContent,
                viewerHasReacted: true,
              })
            );
          },
        });
      },
      // The reaction DTO carries only {commentNodeId, content}; the owning
      // threadId comes from the hook closure, so scope.id serializes network
      // calls per thread (rule 2).
      scope: { id: `pr-thread:${threadId}` },
    })
  );
}

export function useRemoveReactionMutation(threadId: string, ref?: ProviderPrRef) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const keys = useGithubDiscussionKeys(ref);

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  return useMutation(
    trpc.githubPrReview.removeReaction.mutationOptions({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      onMutate: async ({ commentNodeId, content }) => {
        await queryClient.cancelQueries(keys.threadsFilter);
        const generation = nextMutationGeneration(keys.generationKey);
        const targetGeneration = nextMutationGeneration(
          discussionTargetGenerationKey(
            keys.generationKey,
            'reaction',
            threadId,
            commentNodeId,
            content
          )
        );
        const previous = queryClient.getQueriesData<ReviewThreadsInfiniteData>(keys.threadsFilter);
        queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsFilter, old =>
          applyReactionToggle({
            data: old,
            threadId,
            commentNodeId,
            content: content as ReviewReactionContent,
          })
        );
        return { previous, generation, targetGeneration };
      },
      onError: (error, _input, context) => {
        if (
          context?.previous &&
          isLatestMutationGeneration(keys.generationKey, context.generation)
        ) {
          for (const [key, data] of context.previous) {
            queryClient.setQueryData<ReviewThreadsInfiniteData>(key, data);
          }
        }
        announcingToast.error(error.message);
        reconcileDiscussionCaches(queryClient, keys);
      },
      onSuccess: async (_data, { commentNodeId, content }, context) => {
        await settleOptimisticDiscussionSuccess({
          queryClient,
          keys,
          targetKey: discussionTargetGenerationKey(
            keys.generationKey,
            'reaction',
            threadId,
            commentNodeId,
            content
          ),
          targetGeneration: context.targetGeneration,
          apply: () => {
            queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsFilter, old =>
              applyReactionState({
                data: old,
                threadId,
                commentNodeId,
                content: content as ReviewReactionContent,
                viewerHasReacted: false,
              })
            );
          },
        });
      },
      // The reaction DTO carries only {commentNodeId, content}; the owning
      // threadId comes from the hook closure, so scope.id serializes network
      // calls per thread (rule 2).
      scope: { id: `pr-thread:${threadId}` },
    })
  );
}
