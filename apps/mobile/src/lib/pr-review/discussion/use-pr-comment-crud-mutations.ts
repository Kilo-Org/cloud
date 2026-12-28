// Comment update / delete mutations for the PR review Discussion tab.
//
// These are the OWN-comment write path for already-posted comments:
//
//   - `useUpdatePrCommentMutation()` — edit a posted comment's body.
//   - `useDeletePrCommentMutation()` — delete a posted comment.
//
// Both are OPTIMISTIC and UNLEDGERED, unlike the reply / resolve / reaction
// hooks in `use-review-discussion-mutations.ts`:
//
//   - No `operationKey` and no `useHoistedOperationKey`: the two writes are
//     idempotent server-side. An edit that replays produces the same body, and
//     a delete whose first response was lost is treated as success (GitHub
//     404s an already-deleted comment, which the router maps to
//     `{ deleted: true }`). A retry needs no dedupe identity, so no ledger key
//     rides the input and `pr-operation-ledger.ts` is untouched.
//
//   - The reducer runs on `onMutate`, the snapshot is restored on `onError`,
//     and page one of the mutated PR's list is reconciled after the outcome
//     (fire-and-forget on failure) so a re-fetch matches the server's
//     eventual state even when a response was lost.
//
// GitHub-only: the two procedures live on `githubPrReview` only (GitLab and
// Bitbucket have no note-edit seam), so the UI slices withhold the affordance
// on the provider arms.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Alert } from 'react-native';

import { i18n } from '@/i18n';
import { announceForA11y } from '@/lib/a11y/announce';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { readTrpcErrorField } from '@/lib/trpc-error';

import { githubReviewThreadsGenerationKey } from './discussion-generation-key';
import {
  applyCommentBodyUpdate,
  applyCommentRemoval,
  type PrCommentKind,
  type ReviewThreadsInfiniteData,
} from './review-discussion-types';

export type UpdatePrCommentInput = {
  owner: string;
  repo: string;
  number: number;
  commentId: number;
  kind: PrCommentKind;
  body: string;
};

export type DeletePrCommentInput = {
  owner: string;
  repo: string;
  number: number;
  commentId: number;
  kind: PrCommentKind;
};

/** The two surfaces that own a comment write failure. */
export type CommentCrudSurface = 'edit' | 'delete';

/** Terminal failures must not be retried; everything else is retryable. */
export type CommentCrudFailure =
  | { kind: 'terminal'; message: string }
  | { kind: 'retryable'; message: string };

const RETRYABLE_KEYS = {
  edit: 'prReview.discussion.commentEditFailed',
  delete: 'prReview.discussion.commentDeleteFailed',
} as const satisfies Record<CommentCrudSurface, string>;

const TERMINAL_KEYS = {
  edit: 'prReview.discussion.commentEditUnavailable',
  delete: 'prReview.discussion.commentDeleteUnavailable',
} as const satisfies Record<CommentCrudSurface, string>;

// Classifications the user can recover from by trying again (or by fixing the
// connection / accepting the terms first). Everything else — a bad request or
// a permanent permission error — is terminal.
const RETRYABLE_CLASSIFICATIONS: ReadonlySet<string> = new Set([
  'retryable',
  'reconnect',
  'terms-required',
]);

/**
 * Toast copy for a comment update / delete failure. Mirrors
 * `moderationFailure`: a retryable / reconnect / terms-required failure gets
 * the surface's retryable copy, every other classification the surface's
 * terminal copy.
 */
export function commentCrudFailure(
  error: unknown,
  surface: CommentCrudSurface
): CommentCrudFailure {
  // A provider 404 on an own comment is terminal, not retryable: GitHub 404s a
  // comment that no longer exists, and the router only reports a delete as
  // done once it has confirmed the PR itself is still reachable
  // (`deleteComment` in github-pr-review-router). `classifyPrReviewMutationError`
  // falls through to `retryable` for NOT_FOUND — correct for a query, wrong
  // here, where the surface's terminal copy ("it may have been deleted") is
  // the honest one and a retry can never succeed.
  if (readTrpcErrorField(error, 'code') === 'NOT_FOUND') {
    return { kind: 'terminal', message: i18n.t(TERMINAL_KEYS[surface]) };
  }
  const { kind } = classifyPrReviewMutationError(error);
  if (RETRYABLE_CLASSIFICATIONS.has(kind)) {
    return { kind: 'retryable', message: i18n.t(RETRYABLE_KEYS[surface]) };
  }
  return { kind: 'terminal', message: i18n.t(TERMINAL_KEYS[surface]) };
}

// Every comment mutation snapshots only the mutated PR's `listReviewThreads`
// infinite cache, derived from the mutation input's PR identity.
function threadsQueryKey(
  trpc: ReturnType<typeof useTRPC>,
  input: { owner: string; repo: string; number: number }
) {
  return trpc.githubPrReview.listReviewThreads.infiniteQueryKey({
    owner: input.owner,
    repo: input.repo,
    number: input.number,
  });
}

// Update and delete share the discussion mutations' per-PR generation sequence
// so a stale failure on any hook cannot roll back a newer optimistic write.
function commentGenerationKey(input: { owner: string; repo: string; number: number }) {
  return githubReviewThreadsGenerationKey(input);
}

/**
 * Edit a posted comment the viewer owns. Optimistic: the cached body is
 * replaced on `onMutate`, the snapshot restored on `onError`, and page one
 * of the mutated PR's list reconciled on success or after a failure rollback.
 */
export function useUpdatePrCommentMutation() {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation({
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (input: UpdatePrCommentInput) =>
      trpcClient.githubPrReview.updateComment.mutate(input),
    onMutate: async (input: UpdatePrCommentInput) => {
      const threadsFilter = { queryKey: threadsQueryKey(trpc, input) };
      await queryClient.cancelQueries(threadsFilter);
      const generation = nextMutationGeneration(commentGenerationKey(input));
      const previous = queryClient.getQueriesData<ReviewThreadsInfiniteData>(threadsFilter);
      queryClient.setQueriesData<ReviewThreadsInfiniteData>(threadsFilter, old =>
        applyCommentBodyUpdate(old, {
          kind: input.kind,
          commentId: input.commentId,
          body: input.body,
        })
      );
      return { previous, generation };
    },
    onSuccess: (_data, input) => {
      announceForA11y(i18n.t('prReview.announce.commentUpdated'));
      // Fire-and-forget, like the discussion hooks: a blocked/offline network
      // hangs the refetch the reconcile triggers, and an awaited reconcile
      // would pin the success settle on that hang.
      void reconcileFirstPage(queryClient, threadsQueryKey(trpc, input));
    },
    onError: (error, input, context) => {
      if (context && isLatestMutationGeneration(commentGenerationKey(input), context.generation)) {
        for (const [key, data] of context.previous) {
          queryClient.setQueryData(key, data);
        }
      }
      // The rollback restores the snapshot and resets its freshness stamp; if
      // the server applied the edit but the response was lost, page one must
      // still reconcile with the server state.
      void reconcileFirstPage(queryClient, threadsQueryKey(trpc, input));
      announcingToast.error(commentCrudFailure(error, 'edit').message);
    },
  });
}

/**
 * Delete a posted comment the viewer owns. Optimistic: the row (or the whole
 * review thread, when the root comment goes) is removed on `onMutate`, the
 * snapshot restored on `onError`, and page one of the mutated PR's list
 * reconciled on success or after a failure rollback.
 *
 * A retryable failure keeps the retry affordance the sheet's moderation
 * actions use: the native alert's Retry re-runs the same mutation. The replay
 * is safe because the router maps an already-deleted comment (GitHub 404) to
 * `{ deleted: true }`, so a retry whose first response was lost succeeds.
 */
export function useDeletePrCommentMutation() {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  const deleteComment = useMutation({
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (input: DeletePrCommentInput) =>
      trpcClient.githubPrReview.deleteComment.mutate(input),
    onMutate: async (input: DeletePrCommentInput) => {
      const threadsFilter = { queryKey: threadsQueryKey(trpc, input) };
      await queryClient.cancelQueries(threadsFilter);
      const generation = nextMutationGeneration(commentGenerationKey(input));
      const previous = queryClient.getQueriesData<ReviewThreadsInfiniteData>(threadsFilter);
      queryClient.setQueriesData<ReviewThreadsInfiniteData>(threadsFilter, old =>
        applyCommentRemoval(old, { kind: input.kind, commentId: input.commentId })
      );
      return { previous, generation };
    },
    onSuccess: (_data, input) => {
      announceForA11y(i18n.t('prReview.announce.commentDeleted'));
      void reconcileFirstPage(queryClient, threadsQueryKey(trpc, input));
    },
    onError: (error, input, context) => {
      if (context && isLatestMutationGeneration(commentGenerationKey(input), context.generation)) {
        for (const [key, data] of context.previous) {
          queryClient.setQueryData(key, data);
        }
      }
      // A lost delete response (or a server-side delete that now 404s) leaves
      // the rollback stale; reconcile page one in the background either way.
      void reconcileFirstPage(queryClient, threadsQueryKey(trpc, input));
      const failure = commentCrudFailure(error, 'delete');
      if (failure.kind === 'terminal') {
        announcingToast.error(failure.message);
        return;
      }
      Alert.alert(
        i18n.t('common.somethingWentWrong'),
        failure.message,
        [
          { text: i18n.t('common.cancel'), style: 'cancel' },
          {
            text: i18n.t('common.retry'),
            onPress: () => {
              deleteComment.mutate(input);
            },
          },
        ],
        // Android back dismisses, which equals Cancel: nothing is retried.
        { cancelable: true }
      );
    },
  });

  return deleteComment;
}
