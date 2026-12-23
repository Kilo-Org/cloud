import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import { CodeReviewDetailClient } from './CodeReviewDetailClient';

/** A slow backend must not hold the page; the client loads what the server did not. */
const CODE_REVIEW_DETAIL_PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  if (isCancelledError(error)) return;
  if (
    error instanceof TRPCError &&
    (error.code === 'UNAUTHORIZED' ||
      error.code === 'FORBIDDEN' ||
      error.code === 'NOT_FOUND' ||
      error.code === 'BAD_REQUEST')
  ) {
    return;
  }
  Sentry.captureException(error);
}

export default async function CodeReviewDetailPage({
  params,
}: {
  params: Promise<{ reviewId: string }>;
}) {
  const { reviewId } = await params;
  await getUserFromAuthOrRedirect(`/users/sign_in?callbackPath=/code-reviews/${reviewId}`);

  // Seed the review detail query so the page paints on first render instead of
  // showing a loading state after hydration. A failed or slow prefetch is
  // non-fatal: the client query still fetches, retries, or renders its error.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + CODE_REVIEW_DETAIL_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext();
      if (timedOut || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      try {
        await queryClient.query(trpc.codeReviews.get.queryOptions({ reviewId }));
      } catch (error) {
        reportPrefetchError(error);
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
        }, CODE_REVIEW_DETAIL_PREFETCH_TIMEOUT_MS);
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
  }

  const dehydratedState = dehydrate(queryClient);
  // Drop the server-side cache entry and its GC timer once the response state
  // has been snapshotted so a warm instance does not retain review payloads.
  queryClient.clear();

  return (
    <HydrationBoundary state={dehydratedState}>
      <CodeReviewDetailClient reviewId={reviewId} />
    </HydrationBoundary>
  );
}
