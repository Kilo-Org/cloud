import type { QueryClient } from '@tanstack/react-query';
import { runBoundedServerPrefetch, type ServerPrefetchControl } from '@/lib/trpc/server-prefetch';

/** A slow backend must not hold the page; the client loads what the server did not. */
export const REVIEW_PAGE_PREFETCH_TIMEOUT_MS = 1500;

export async function runReviewPagePrefetch({
  isRscRequest,
  queryClient,
  prefetch,
}: {
  isRscRequest: boolean;
  queryClient: QueryClient;
  prefetch: (control: ServerPrefetchControl) => Promise<void>;
}): Promise<void> {
  // Client-side navigations (RSC requests) re-render the page while the mounted
  // client already owns these queries, so only prefetch on document loads.
  if (isRscRequest) return;
  await runBoundedServerPrefetch({
    queryClient,
    prefetch,
    timeoutMs: REVIEW_PAGE_PREFETCH_TIMEOUT_MS,
    reportErrorsAfterTimeout: true,
  });
}
