import * as Sentry from '@sentry/nextjs';
import { headers } from 'next/headers';
import { isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { isInFlightReviewStatus } from '@kilocode/app-shared/code-review';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import {
  bindReviewDetailPrefetchScope,
  createReviewDetailPrefetchScope,
  unbindReviewDetailPrefetchScope,
  type ReviewDetailPrefetchContext,
  type ReviewDetailPrefetchScope,
} from '@/routers/code-reviews/review-detail-prefetch-cache';

/** A slow backend must not hold the page; the client loads what the server did not. */
export const REVIEW_DETAIL_PREFETCH_TIMEOUT_MS = 1500;

const EXPECTED_REFUSAL_CODES = new Set(['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'BAD_REQUEST']);

function reportPrefetchError(error: unknown) {
  // Timeout cancellations are expected; only genuine prefetch failures are useful.
  if (isCancelledError(error)) return;
  // Expected refusals are handled by the client; do not noise Sentry with them.
  if (error instanceof TRPCError && EXPECTED_REFUSAL_CODES.has(error.code)) return;
  Sentry.captureException(error);
}

type PrefetchableAttempt = {
  id: string;
  status: string;
};

function resolveDefaultAttemptId(attempts: readonly PrefetchableAttempt[]): string | undefined {
  const latestAttempt = attempts.at(-1);
  if (!latestAttempt) return undefined;
  if (isInFlightReviewStatus(latestAttempt.status)) return latestAttempt.id;
  const latestCompletedAttempt = [...attempts]
    .reverse()
    .find(attempt => attempt.status === 'completed');
  return latestCompletedAttempt?.id ?? latestAttempt.id;
}

type CreateReviewDetailQueryClientOptions = {
  resolvedAuth?: GetAuthResponse;
};

export async function createReviewDetailQueryClient(
  reviewId: string,
  options?: CreateReviewDetailQueryClientOptions
): Promise<QueryClient> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Client-side navigations (such as CodeReviewStreamView syncing `attemptId`)
  // trigger RSC requests that re-render the page. The mounted client already
  // holds the queries, so only prefetch on initial document loads.
  const isRscRequest = (await headers()).get('rsc') === '1';
  if (isRscRequest) return queryClient;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let prefetchScope: ReviewDetailPrefetchScope | undefined;
  let prefetchContext: ReviewDetailPrefetchContext | undefined;
  const cleanupPrefetchScope = () => {
    prefetchScope?.invalidate();
    if (prefetchScope && prefetchContext) {
      unbindReviewDetailPrefetchScope(prefetchContext, prefetchScope);
    }
  };
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext(
        options?.resolvedAuth === undefined ? undefined : { resolvedAuth: options.resolvedAuth }
      );
      if (timedOut) return;
      const scope = createReviewDetailPrefetchScope();
      prefetchContext = ctx;
      prefetchScope = scope;
      bindReviewDetailPrefetchScope(ctx, scope);
      try {
        const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
        const detailOptions = trpc.codeReviews.get.queryOptions({ reviewId });
        const detail = await queryClient.query(detailOptions);
        if (!detail.success) {
          // Transient failures resolve `{ success: false }`; evict them so they are
          // not hydrated as fresh data and the client can fetch and retry normally.
          queryClient.removeQueries({ queryKey: detailOptions.queryKey, exact: true });
          return;
        }
        if (timedOut) return;

        const attemptId = resolveDefaultAttemptId(detail.attempts);
        const streamInfoOptions = trpc.codeReviews.getReviewStreamInfo.queryOptions({
          reviewId,
          ...(attemptId ? { attemptId } : {}),
        });
        const streamInfo = await queryClient.query(streamInfoOptions);
        if (!streamInfo.success) {
          // Non-admin organization members receive redacted detail rows, so the
          // stream metadata must come from getReviewStreamInfo rather than the
          // detail response. Evict a transient failure and let the client retry.
          queryClient.removeQueries({ queryKey: streamInfoOptions.queryKey, exact: true });
        }
      } finally {
        cleanupPrefetchScope();
      }
    })();
    // Once the race settles on timeout, a late rejection from this promise must
    // not surface as an unhandled rejection.
    void prefetch.catch(error => {
      if (timedOut) reportPrefetchError(error);
    });
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, REVIEW_DETAIL_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (timedOut) {
      // Abort in-flight prefetches so they do not duplicate the client's refetches.
      await queryClient.cancelQueries();
    }
  } catch (error) {
    reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
    cleanupPrefetchScope();
  }

  return queryClient;
}
