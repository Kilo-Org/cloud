// S7a mutation hooks for inline PR review comments and the pending-
// review batch submit, s6: provider-aware through the `providerReview` seam.
// The pattern mirrors the existing S8 merge mutations:
//   - `onError` toasts the message
//   - `onSuccess` fire-and-forget refreshes the PR review queries that the
//     mutation could have changed (overview `getPullRequest` for
//     `submitReview` because reviewDecision may flip; page one of the
//     thread list for both because a new thread lands immediately)
//   - `onError` fire-and-forget reconciles the same queries because a
//     retryable/ambiguous failure may have committed the write on the
//     server (the ledger cannot confirm it; the inline error asks the
//     user to check the PR)
//   - the sheet / composer ALSO renders inline errors because toasts
//     paint behind formSheets on iOS
//
// `createReviewComment` posts ONE comment immediately (no pending
// review). `submitReview` posts a BATCH — the composer enqueues
// comments into the `PendingReviewProvider` and the submit sheet
// drains that queue into one `submitReview` call. The submission
// uses the LATEST head SHA (per the S3 contract) regardless of what
// SHA each item was queued under; a per-item 422 surfaces inline.
//
// Provider arms (s6, anchored by c3): a GitLab MR or Bitbucket PR posts
// through `providerReview.addComment` / `providerReview.submitReview` with
// the REAL diff position (`anchor: { path, side, line, startLine? }`) and a
// real `comments` batch, so an inline comment lands on the line the user
// tapped. `formatPendingCommentBody` stays as the no-anchor fallback: a
// position-less body keeps the `path:L10–L20` text anchor. The GitHub arms
// stay byte-identical: same procedures, same inputs, same fingerprints.
//
// P1-A-08c: both hooks hoist one operation key per intent, so retries of the
// same intent dedupe on the server instead of re-executing the write. The
// ledger markers map onto the existing per-surface copy. The provider key
// fingerprint folds the s1 provider identity (platform + instance hint /
// workspace), so a GitLab comment and a same-named GitHub comment can never
// share a ledger key — the same bytes the server hashes into `resource_key`.

import { useMutation, useQueryClient } from '@tanstack/react-query';

import { prIntentFingerprint } from '@kilocode/app-shared/pr-review';
import { type ProviderPrRef, type ProviderReviewEvent } from '@kilocode/app-shared/provider-review';
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { announceForA11y } from '@/lib/a11y/announce';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { useHoistedOperationKey } from '@/lib/operation-key';
import {
  type ProviderPrScope,
  providerPrTriple,
  type ProviderPrTriple,
  useProviderPrScope,
} from '@/lib/pr-review/provider-pr-ref';
import {
  isProviderPrWriteScope,
  providerFingerprintInput,
  providerWriteIdentity,
} from '@/lib/pr-review/provider-write-identity';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import {
  buildPrOverviewQueryKey,
  buildPrThreadsQueryKey,
} from '@/lib/pr-review/provider-pr-queries';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import {
  type ProviderCommentAnchor,
  type ProviderSubmitReviewComment,
  type SubmitReviewInput,
} from '@/lib/pr-review/build-submit-review-input';
import {
  isPrMutationRetryable,
  mapPrOperationError,
  prOperationToastMessage,
} from '@/lib/pr-review/merge/pr-operation-ledger';

/** Any ref the review write hooks accept: the legacy triple or a provider ref. */
export type ReviewWriteRef = ProviderPrRef | ProviderPrTriple;

/** The legacy triple behind any accepted ref. */
function reviewWriteTriple(ref: ReviewWriteRef): ProviderPrTriple {
  return 'platform' in ref ? providerPrTriple(ref) : ref;
}

/**
 * The write scope: the caller's ref paired with the organization the live
 * provider scope publishes. On the GitHub route the context is absent and
 * the organization is null — exactly what the GitHub arms already sent.
 */
export function useReviewWriteScope(ref: ReviewWriteRef): ProviderPrScope {
  const scope = useProviderPrScope(reviewWriteTriple(ref));
  return 'platform' in ref ? { ref, organizationId: scope.organizationId } : scope;
}

function supportsHeadFence(platform: ProviderPrRef['platform']): boolean {
  return platform === 'gitlab' || platform === 'bitbucket';
}

function usePrRefKeys(scope: ProviderPrScope) {
  const trpc = useTRPC();
  return {
    getPullRequest: buildPrOverviewQueryKey(trpc, scope),
    threads: buildPrThreadsQueryKey(trpc, scope),
  };
}

async function invalidateReviewCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  keys: ReturnType<typeof usePrRefKeys>
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: keys.getPullRequest }),
    reconcileFirstPage(queryClient, keys.threads),
  ]);
}

type RouterInputs = inferRouterInputs<MobileRouter>;

type CreateReviewCommentInput = RouterInputs['githubPrReview']['createReviewComment'];

/** The provider arms accept a body plus the optional real diff anchor. */
type ProviderCommentBody = { body: string; anchor?: ProviderCommentAnchor };
export type CreateReviewCommentVars = CreateReviewCommentInput | ProviderCommentBody;

type ProviderSubmitReviewVars = {
  event: ProviderReviewEvent;
  body?: string;
  comments?: ProviderSubmitReviewComment[];
  expectedHeadSha?: string;
};
export type SubmitReviewVars = SubmitReviewInput | ProviderSubmitReviewVars;

export function useCreateReviewCommentMutation(ref: ReviewWriteRef) {
  const queryClient = useQueryClient();
  const scope = useReviewWriteScope(ref);
  const keys = usePrRefKeys(scope);
  const { getKey, rotateKey } = useHoistedOperationKey();

  return useMutation({
    mutationFn: async (input: CreateReviewCommentVars) => {
      try {
        if (!isProviderPrWriteScope(scope)) {
          const vars = input as CreateReviewCommentInput;
          const result = await trpcClient.githubPrReview.createReviewComment.mutate({
            ...vars,
            operationKey: getKey(prIntentFingerprint('create_review_comment', vars)),
          });
          rotateKey();
          return result;
        }
        const vars = input as ProviderCommentBody;
        // The anchor rides the input AND the fingerprint: path/line/side/
        // startLine are s1 create_review_comment fields, so a retried
        // anchored comment dedupes and a moved position starts a fresh
        // intent. The anchor keys are exactly the fingerprint field names,
        // so the spread folds them FLAT the way the server's
        // gitlabFingerprintInput / bitbucketFingerprintInput does. Hoisted
        // off the call so the extra fields compile against the router input
        // type the client is typed against (provider-review-router.ts).
        const addCommentInput = {
          ...providerWriteIdentity(scope),
          body: vars.body,
          ...(vars.anchor ? { anchor: vars.anchor } : {}),
          operationKey: getKey(
            prIntentFingerprint(
              'create_review_comment',
              providerFingerprintInput(scope.ref, { body: vars.body, ...vars.anchor })
            )
          ),
        };
        const result = await trpcClient.providerReview.addComment.mutate(addCommentInput);
        rotateKey();
        return result;
      } catch (error) {
        if (!isPrMutationRetryable(error)) {
          rotateKey();
        }
        throw mapPrOperationError(error, 'create-comment');
      }
    },
    onSuccess: () => {
      // Bare success announcement beside the composer's existing success
      // effect (haptic + dismiss). The inline composer error box owns the
      // persistent inline error; the toast owns the failure announcement.
      announceForA11y(i18n.t('prReview.announce.commentPosted'));
      // Fire-and-forget: the write already committed, so a slow or blocked
      // page-one refetch must not pin the composer's dismiss on mutateAsync.
      void invalidateReviewCaches(queryClient, keys);
    },
    onError: (error: { message: string }) => {
      announcingToast.error(prOperationToastMessage(error, 'create-comment'));
      // Fire-and-forget: a retryable/ambiguous failure can have landed on the
      // server, and the inline error tells the user to check the PR. A
      // deterministic rejection (bad request, forbidden, reconnect, terms)
      // cannot have committed the write, so skip both cache round trips.
      if (classifyPrReviewMutationError(error).kind === 'retryable') {
        void invalidateReviewCaches(queryClient, keys);
      }
    },
  });
}

export function useSubmitReviewMutation(ref: ReviewWriteRef) {
  const queryClient = useQueryClient();
  const scope = useReviewWriteScope(ref);
  const keys = usePrRefKeys(scope);
  const { getKey, rotateKey } = useHoistedOperationKey();

  return useMutation({
    mutationFn: async (input: SubmitReviewVars) => {
      try {
        if (!isProviderPrWriteScope(scope)) {
          const vars = input as SubmitReviewInput;
          const result = await trpcClient.githubPrReview.submitReview.mutate({
            ...vars,
            operationKey: getKey(prIntentFingerprint('submit_review', vars)),
          });
          rotateKey();
          return result;
        }
        const vars = input as ProviderSubmitReviewVars;
        // An empty batch is no batch: the key and the input omit `comments`
        // together, so an event-only review keeps its pre-c3 bytes. The
        // batch rides the fingerprint exactly as the server folds the parsed
        // `comments` into the submit_review fingerprint. Hoisted off the
        // call so the batch compiles against the router input type the
        // client is typed against (provider-review-router.ts).
        const comments = vars.comments?.length ? vars.comments : undefined;
        const expectedHeadSha =
          supportsHeadFence(scope.ref.platform) && vars.expectedHeadSha
            ? vars.expectedHeadSha
            : undefined;
        const submitReviewInput = {
          ...providerWriteIdentity(scope),
          event: vars.event,
          ...(vars.body !== undefined && vars.body.length > 0 ? { body: vars.body } : {}),
          ...(comments ? { comments } : {}),
          ...(expectedHeadSha ? { expectedHeadSha } : {}),
          operationKey: getKey(
            prIntentFingerprint(
              'submit_review',
              providerFingerprintInput(scope.ref, {
                event: vars.event,
                body: vars.body,
                comments,
                // The shared submit_review field list folds the reviewed head
                // SHA under `commitSha`; keep the frozen list unchanged while
                // both sides rotate their key when the head moves.
                ...(expectedHeadSha ? { commitSha: expectedHeadSha } : {}),
              })
            )
          ),
        };
        const result = await trpcClient.providerReview.submitReview.mutate(submitReviewInput);
        rotateKey();
        return result;
      } catch (error) {
        if (!isPrMutationRetryable(error)) {
          rotateKey();
        }
        throw mapPrOperationError(error, 'submit-review');
      }
    },
    onSuccess: () => {
      // Bare success announcement beside the submit sheet's existing
      // success effect (queue clear + haptic + dismiss).
      announceForA11y(i18n.t('prReview.announce.reviewSubmitted'));
      // Fire-and-forget: the review already committed, so a slow or blocked
      // page-one refetch must not pin the sheet's dismiss on mutateAsync.
      void invalidateReviewCaches(queryClient, keys);
    },
    onError: (error: { message: string }) => {
      announcingToast.error(prOperationToastMessage(error, 'submit-review'));
      // Fire-and-forget: a retryable/ambiguous failure can have submitted the
      // review, so `reviewDecision` and the thread list must still refresh. A
      // deterministic rejection cannot have committed the write, so skip both
      // cache round trips.
      if (classifyPrReviewMutationError(error).kind === 'retryable') {
        void invalidateReviewCaches(queryClient, keys);
      }
    },
  });
}
