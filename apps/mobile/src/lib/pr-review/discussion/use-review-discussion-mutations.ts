/* eslint-disable max-lines -- the reply, resolve-toggle, and reaction suites share one mutation harness for the discussion seam */
// Discussion-tab mutations for the PR review surface, s6: provider-aware
// through the `providerReview` seam.
//
//   - `replyToComment`        — NOT optimistic (per S7b contract):
//                                the comment is appended only after the
//                                server confirms, and the list is
//                                invalidated on settle so the next
//                                render includes the new comment.
//                                The mutation hook toasts `onError` and
//                                the inline reply input keeps its own
//                                error state so the user can retry.
//
//   - `addPrComment`          — the regular PR conversation (issue)
//                                comment. Same non-optimistic contract
//                                as replies: the comment is appended
//                                only after the server confirms, and
//                                the settle invalidation of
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
//                                it back in `onError`. `onSettled`
//                                invalidates the path so a re-fetch
//                                reconciles with the server's eventual
//                                state.
//
//   - `addReaction` /
//     `removeReaction`        — OPTIMISTIC. Same pattern as resolve,
//                                but the reducer walks into a specific
//                                comment inside a specific thread to
//                                flip `count` + `viewerHasReacted`.
//                                Invalidates on settle. GitHub-only:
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

import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { prIntentFingerprint } from '@kilocode/app-shared/pr-review';
import { type ProviderPrRef } from '@kilocode/app-shared/provider-review';

import { i18n } from '@/i18n';
import { announceForA11y } from '@/lib/a11y/announce';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { AccountChangedError, chainAccountSave } from '@/lib/hooks/account-save-chain';
import {
  providerPrRefKey,
  type ProviderPrScope,
  providerPrTriple,
  useProviderPrScope,
} from '@/lib/pr-review/provider-pr-ref';
import {
  providerFingerprintInput,
  providerWriteIdentity,
} from '@/lib/pr-review/provider-write-identity';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { useHoistedOperationKey } from '@/lib/operation-key';
import {
  isPrMutationRetryable,
  mapPrOperationError,
  prOperationNotAdmittedError,
  prOperationToastMessage,
} from '@/lib/pr-review/merge/pr-operation-ledger';
import { withUiDeadline } from '@/lib/ui-deadline';

import {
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

// Every discussion mutation snapshots the same procedure-wide
// `listReviewThreads` cache through its path filter, so one shared generation
// key guards all rollbacks across resolve/unresolve/reaction writes.
function useGithubDiscussionKeys() {
  const trpc = useTRPC();
  return {
    threadsPath: trpc.githubPrReview.listReviewThreads.pathFilter(),
    generationKey: 'githubPrReview.listReviewThreads',
  };
}

function useDiscussionKeys(scope: ProviderPrScope) {
  const trpc = useTRPC();
  if (scope.ref.platform === 'github') {
    return {
      threadsPath: trpc.githubPrReview.listReviewThreads.pathFilter(),
      generationKey: 'githubPrReview.listReviewThreads',
    };
  }
  return {
    threadsPath: trpc.providerReview.listDiscussions.pathFilter(),
    generationKey: 'providerReview.listDiscussions',
  };
}

// The shared discussion hooks stay mounted once for a whole thread list, while
// several threads can have writes in flight at the same time. Keying every
// mutation lets the UI derive pending state from the cache (all in-flight
// entries, not just the observer's latest one), which also survives a collapsed
// thread's reaction hooks unmounting and remounting.
function resolveThreadMutationKey(scope: ProviderPrScope, resolved: boolean) {
  return [
    'prReview',
    'discussion',
    resolved ? 'resolveThread' : 'unresolveThread',
    providerPrRefKey(scope.ref),
  ] as const;
}

function reactionMutationKey(kind: 'add' | 'remove', threadId: string) {
  return [
    'prReview',
    'discussion',
    kind === 'add' ? 'addReaction' : 'removeReaction',
    threadId,
  ] as const;
}

type PendingTargets = {
  readonly targets: readonly string[];
  readonly hasUnknown: boolean;
};

function selectPendingTargets(
  pendingVariables: readonly unknown[],
  readTarget: (variables: unknown) => string | null
): PendingTargets {
  const seen = new Set<string>();
  const targets: string[] = [];
  let hasUnknown = false;
  for (const variables of pendingVariables) {
    const target = readTarget(variables);
    if (target === null) {
      hasUnknown = true;
    } else if (!seen.has(target)) {
      seen.add(target);
      targets.push(target);
    }
  }
  return { targets, hasUnknown };
}

function readThreadId(variables: unknown): string | null {
  const vars = variables as { threadId?: string } | null | undefined;
  return vars?.threadId ?? null;
}

function readCommentNodeId(variables: unknown): string | null {
  const vars = variables as { commentNodeId?: string } | null | undefined;
  return vars?.commentNodeId ?? null;
}

function usePendingTargets(
  mutationKey: readonly unknown[],
  readTarget: (variables: unknown) => string | null
): PendingTargets {
  const pendingVariables = useMutationState({
    filters: { mutationKey, exact: true, status: 'pending' },
    select: mutation => mutation.state.variables,
  });
  return selectPendingTargets(pendingVariables, readTarget);
}

// Fire-and-forget ON PURPOSE: v5 dispatches a mutation's terminal state only
// after `onSettled` resolves, and a blocked/offline network hangs the refetch
// `invalidateQueries` triggers — an awaited invalidation would pin the
// composer/reply UI on an endless spinner with no inline error even after the
// UI deadline settles the write (uxs2 spot check, e6-offline-hang). The
// invalidation still marks the cache stale and reconciles in the background
// once the network returns; the posted comment renders on that next fetch.
function invalidateDiscussionCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  keys: ReturnType<typeof useDiscussionKeys>
): void {
  void queryClient.invalidateQueries(keys.threadsPath);
}

// The surfaces that own a discussion composer/reply input.
type DiscussionErrorSurface = 'reply' | 'pr-comment';

// The retryable copy per surface — the same catalog keys the inline boxes
// show, so the toast and the inline error never disagree (uxs3 spot check,
// e6-offline-banner: the raw GitHub access/install text is actionable to
// nobody).
const DISCUSSION_RETRYABLE_COPY = {
  reply: 'prReview.operation.couldNotReply',
  'pr-comment': 'prReview.mutationError.couldNotPostComment',
} satisfies Record<DiscussionErrorSurface, string>;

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
    return i18n.t(DISCUSSION_RETRYABLE_COPY[surface]);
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

/** Refuses the write when the hoisted key map is full of unresolved intents. */
function admitOperationKey(
  getKey: (fingerprint: string) => string | null,
  fingerprint: string
): string {
  const operationKey = getKey(fingerprint);
  if (operationKey === null) {
    throw prOperationNotAdmittedError(i18n.t('prReview.operation.couldNotCompleteAction'));
  }
  return operationKey;
}

function replyIntentFingerprint(scope: ProviderPrScope, input: ReplyVars): string {
  const { ref } = scope;
  if (ref.platform === 'github') {
    return prIntentFingerprint('reply_comment', input as ReplyToCommentInput);
  }
  const vars = input as ProviderReplyVars;
  const commentId = ref.platform === 'gitlab' ? vars.threadId : vars.commentNodeId;
  return prIntentFingerprint(
    'reply_comment',
    providerFingerprintInput(ref, { commentId, body: vars.body })
  );
}

export function useReplyToCommentMutation(ref?: ProviderPrRef) {
  const queryClient = useQueryClient();
  const scope = useDiscussionScope(ref);
  const keys = useDiscussionKeys(scope);
  const { getKey, rotateKey } = useHoistedOperationKey();

  return useMutation({
    mutationFn: async (input: ReplyVars) => {
      const fingerprint = replyIntentFingerprint(scope, input);
      try {
        const operationKey = admitOperationKey(getKey, fingerprint);
        if (scope.ref.platform === 'github') {
          const vars = input as ReplyToCommentInput;
          const result = await trpcClient.githubPrReview.replyToComment.mutate({
            ...vars,
            operationKey,
          });
          rotateKey(fingerprint);
          return result;
        }
        const vars = input as ProviderReplyVars;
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
        rotateKey(fingerprint);
        return result;
      } catch (error) {
        if (!isPrMutationRetryable(error)) {
          rotateKey(fingerprint);
        }
        throw mapPrOperationError(error, 'reply');
      }
    },
    onError: (error: { message: string }) => {
      toast.error(discussionErrorToastMessage(error, 'reply'));
    },
    onSettled: () => {
      invalidateDiscussionCaches(queryClient, keys);
    },
  });
}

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

function addPrCommentIntentFingerprint(scope: ProviderPrScope, input: AddPrCommentInput): string {
  const { ref } = scope;
  if (ref.platform === 'github') {
    return prIntentFingerprint('add_pr_comment', input);
  }
  // The provider arm posts an unanchored top-level note: a conversation
  // comment is not pinned to a diff position, so no `anchor` rides the input
  // or the fingerprint.
  return prIntentFingerprint(
    'create_review_comment',
    providerFingerprintInput(ref, { body: input.body })
  );
}

export function useAddPrCommentMutation(ref?: ProviderPrRef) {
  const queryClient = useQueryClient();
  const scope = useDiscussionScope(ref);
  const keys = useDiscussionKeys(scope);
  const { getKey, rotateKey } = useHoistedOperationKey();

  return useMutation({
    mutationFn: async (input: AddPrCommentInput) => {
      const fingerprint = addPrCommentIntentFingerprint(scope, input);
      try {
        const operationKey = admitOperationKey(getKey, fingerprint);
        if (scope.ref.platform !== 'github') {
          const identity = providerWriteIdentity(scope);
          const result = await withUiDeadline(
            trpcClient.providerReview.addComment.mutate({
              ...identity,
              body: input.body,
              operationKey,
            }),
            PR_COMMENT_UI_DEADLINE_MS
          );
          rotateKey(fingerprint);
          return result;
        }
        const result = await withUiDeadline(
          trpcClient.githubPrReview.addIssueComment.mutate({
            ...input,
            operationKey,
          }),
          PR_COMMENT_UI_DEADLINE_MS
        );
        rotateKey(fingerprint);
        return result;
      } catch (error) {
        if (!isPrMutationRetryable(error)) {
          rotateKey(fingerprint);
        }
        throw mapPrOperationError(error, 'pr-comment');
      }
    },
    onSuccess: () => {
      // Bare success announcement, mirroring useCreateReviewCommentMutation.
      announceForA11y(i18n.t('prReview.announce.commentPosted'));
    },
    onError: (error: { message: string }) => {
      toast.error(discussionErrorToastMessage(error, 'pr-comment'));
    },
    onSettled: () => {
      invalidateDiscussionCaches(queryClient, keys);
    },
  });
}

// ── Resolve / unresolve (optimistic) ──────────────────────────────────

/**
 * The optimistic resolve/unresolve write. The GitHub arm keeps the exact
 * pre-s6 call (no operation key — the GitHub thread procedures are not
 * ledgered); the provider arms ledger the write with the s1 provider
 * fingerprint and flip the provider-shaped cache (`resolved`, not
 * `isResolved`).
 */
function useResolveToggleMutation(
  ref: ProviderPrRef | undefined,
  resolved: boolean,
  mutateGithub: (vars: { threadId: string }) => Promise<void>
) {
  const queryClient = useQueryClient();
  const scope = useDiscussionScope(ref);
  const keys = useDiscussionKeys(scope);
  const { getKey, rotateKey } = useHoistedOperationKey();
  const mutationKey = resolveThreadMutationKey(scope, resolved);

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  const mutation = useMutation({
    mutationKey,
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { threadId: string }) =>
      // The GitHub arm keeps the pre-s6 chainSave key so its serialization is
      // unchanged; provider keys fold the platform to stay disjoint.
      chainAccountSave(
        scope.ref.platform === 'github'
          ? `pr-thread:${vars.threadId}`
          : `pr-thread:${scope.ref.platform}:${vars.threadId}`,
        async () => {
          if (scope.ref.platform === 'github') {
            return mutateGithub(vars);
          }
          const fingerprint = providerResolveFingerprint(scope, {
            threadId: vars.threadId,
            resolve: resolved,
          });
          try {
            const input = providerResolveInput(scope, {
              threadId: vars.threadId,
              operationKey: admitOperationKey(getKey, fingerprint),
            });
            const result = resolved
              ? await trpcClient.providerReview.resolveThread.mutate(input)
              : await trpcClient.providerReview.unresolveThread.mutate(input);
            rotateKey(fingerprint);
            return result;
          } catch (error) {
            if (!isPrMutationRetryable(error)) {
              rotateKey(fingerprint);
            }
            // Not 'reply': the ledger's `operation_in_progress` copy must name
            // the resolve/unresolve the user just repeated, not a reply.
            throw mapPrOperationError(error, 'resolve');
          }
        }
      ),
    onMutate: async ({ threadId }) => {
      await queryClient.cancelQueries(keys.threadsPath);
      const generation = nextMutationGeneration(keys.generationKey);
      if (scope.ref.platform === 'github') {
        const previous = queryClient.getQueriesData<ReviewThreadsInfiniteData>(keys.threadsPath);
        queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsPath, old =>
          applyResolveToggle(old, threadId, resolved)
        );
        return { previous, generation };
      }
      const previous = queryClient.getQueriesData<ProviderThreadsCache>(keys.threadsPath);
      queryClient.setQueriesData<ProviderThreadsCache>(keys.threadsPath, old =>
        applyProviderResolveToggle(old, threadId, resolved)
      );
      return { previous, generation };
    },
    onError: (error, _input, context) => {
      if (context?.previous && isLatestMutationGeneration(keys.generationKey, context.generation)) {
        for (const [key, data] of context.previous) {
          queryClient.setQueryData(key, data);
        }
      }
      if (!(error instanceof AccountChangedError)) {
        toast.error(error.message);
      }
    },
    onSettled: () => {
      invalidateDiscussionCaches(queryClient, keys);
    },
  });
  const pending = usePendingTargets(mutationKey, readThreadId);
  return {
    ...mutation,
    pendingThreadIds: pending.targets,
    pendingWithoutThreadId: pending.hasUnknown,
  };
}

/** The ledger fingerprint for a provider resolve / unresolve write. */
function providerResolveFingerprint(
  scope: ProviderPrScope,
  args: { threadId: string; resolve: boolean }
): string {
  const { threadId, resolve } = args;
  const identity = providerWriteIdentity(scope);
  const intent = resolve ? 'resolve_thread' : 'unresolve_thread';
  // The fingerprint rides the platform-narrowed identity: its gitlab/
  // bitbucket arms carry exactly the s1 ref fields the server hashes.
  return prIntentFingerprint(intent, providerFingerprintInput(identity, { threadId }));
}

/** The provider `resolveThread` / `unresolveThread` input for one thread. */
function providerResolveInput(
  scope: ProviderPrScope,
  args: { threadId: string; operationKey: string }
) {
  const { threadId, operationKey } = args;
  const identity = providerWriteIdentity(scope);
  if (identity.platform === 'gitlab') {
    return {
      ...identity,
      discussionId: threadId,
      operationKey,
    };
  }
  return {
    ...identity,
    threadId,
    operationKey,
  };
}

export function useResolveThreadMutation(ref?: ProviderPrRef) {
  return useResolveToggleMutation(ref, true, async vars => {
    await trpcClient.githubPrReview.resolveThread.mutate(vars);
  });
}

export function useUnresolveThreadMutation(ref?: ProviderPrRef) {
  return useResolveToggleMutation(ref, false, async vars => {
    await trpcClient.githubPrReview.unresolveThread.mutate(vars);
  });
}

// ── Reactions (optimistic) ────────────────────────────────────────────

// The reaction mutation DTO only carries `{commentNodeId, content}`. The
// optimistic cache walk also needs the owning `threadId`, which is NOT a DTO
// field — so the hook is constructed PER THREAD and closes over `threadId`
// (the caller passes only the DTO fields to `.mutate`).
export function useAddReactionMutation(threadId: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const keys = useGithubDiscussionKeys();
  const mutationKey = reactionMutationKey('add', threadId);

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  const mutation = useMutation({
    ...trpc.githubPrReview.addReaction.mutationOptions({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      onMutate: async ({ commentNodeId, content }) => {
        await queryClient.cancelQueries(keys.threadsPath);
        const generation = nextMutationGeneration(keys.generationKey);
        const previous = queryClient.getQueriesData<ReviewThreadsInfiniteData>(keys.threadsPath);
        queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsPath, old =>
          applyReactionToggle({
            data: old,
            threadId,
            commentNodeId,
            content: content as ReviewReactionContent,
          })
        );
        return { previous, generation };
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
        toast.error(error.message);
      },
      onSettled: () => {
        invalidateDiscussionCaches(queryClient, keys);
      },
      // The reaction DTO carries only {commentNodeId, content}; the owning
      // threadId comes from the hook closure, so scope.id serializes network
      // calls per thread (rule 2).
      scope: { id: `pr-thread:${threadId}` },
    }),
    mutationKey,
  });
  const pending = usePendingTargets(mutationKey, readCommentNodeId);
  return {
    ...mutation,
    pendingCommentNodeIds: pending.targets,
    pendingWithoutCommentNodeId: pending.hasUnknown,
  };
}

export function useRemoveReactionMutation(threadId: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const keys = useGithubDiscussionKeys();
  const mutationKey = reactionMutationKey('remove', threadId);

  // onError policy: roll back the onMutate snapshot (latest generation only)
  // and toast error.message.
  const mutation = useMutation({
    ...trpc.githubPrReview.removeReaction.mutationOptions({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      onMutate: async ({ commentNodeId, content }) => {
        await queryClient.cancelQueries(keys.threadsPath);
        const generation = nextMutationGeneration(keys.generationKey);
        const previous = queryClient.getQueriesData<ReviewThreadsInfiniteData>(keys.threadsPath);
        queryClient.setQueriesData<ReviewThreadsInfiniteData>(keys.threadsPath, old =>
          applyReactionToggle({
            data: old,
            threadId,
            commentNodeId,
            content: content as ReviewReactionContent,
          })
        );
        return { previous, generation };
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
        toast.error(error.message);
      },
      onSettled: () => {
        invalidateDiscussionCaches(queryClient, keys);
      },
      // The reaction DTO carries only {commentNodeId, content}; the owning
      // threadId comes from the hook closure, so scope.id serializes network
      // calls per thread (rule 2).
      scope: { id: `pr-thread:${threadId}` },
    }),
    mutationKey,
  });
  const pending = usePendingTargets(mutationKey, readCommentNodeId);
  return {
    ...mutation,
    pendingCommentNodeIds: pending.targets,
    pendingWithoutCommentNodeId: pending.hasUnknown,
  };
}
