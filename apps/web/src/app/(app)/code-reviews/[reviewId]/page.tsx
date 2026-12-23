import * as Sentry from '@sentry/nextjs';
import { headers } from 'next/headers';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import { CodeReviewDetailClient } from './CodeReviewDetailClient';

/** A slow backend must not hold the page; the client loads what the server did not. */
const REVIEW_DETAIL_PREFETCH_TIMEOUT_MS = 1500;

const EXPECTED_REFUSAL_CODES = new Set(['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'BAD_REQUEST']);

function reportPrefetchError(error: unknown) {
  // Timeout cancellations are expected; only genuine prefetch failures are useful.
  if (isCancelledError(error)) return;
  // Expected refusals are handled by the client; do not noise Sentry with them.
  if (error instanceof TRPCError && EXPECTED_REFUSAL_CODES.has(error.code)) return;
  Sentry.captureException(error);
}

export default async function CodeReviewDetailPage({
  params,
}: {
  params: Promise<{ reviewId: string }>;
}) {
  const { reviewId } = await params;
  await getUserFromAuthOrRedirect(`/users/sign_in?callbackPath=/code-reviews/${reviewId}`);
  // Client-side navigations (such as CodeReviewStreamView syncing `attemptId`)
  // trigger RSC requests that re-render this page. The mounted client already
  // holds the detail query, so only prefetch on initial document loads to avoid
  // repeating the detail, billing, and container-cost reads.
  const isRscRequest = (await headers()).get('rsc') === '1';

  // Seed the detail query so the review renders on first paint instead of after a
  // client round trip. Use the full request context so credential-scoped guards
  // run during prefetch as they do for tRPC requests. A failed or slow prefetch
  // is non-fatal: the client query still fetches and retries.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (!isRscRequest) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const prefetch = (async () => {
        const ctx = await createTRPCContext();
        if (timedOut) return;
        const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
        const options = trpc.codeReviews.get.queryOptions({ reviewId });
        const result = await queryClient.query(options);
        if (!result.success) {
          // Transient failures resolve `{ success: false }`; evict them so they are
          // not hydrated as fresh data and the client can fetch and retry normally.
          queryClient.removeQueries({ queryKey: options.queryKey, exact: true });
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
    }
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <CodeReviewDetailClient reviewId={reviewId} />
    </HydrationBoundary>
  );
}
