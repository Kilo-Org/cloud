import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { SessionsPageContent } from './SessionsPageContent';

/** A slow backend must not hold the page; the client loads what the server did not. */
const SESSIONS_PAGE_PREFETCH_TIMEOUT_MS = 1500;

export default async function SessionsPage() {
  // Seed the personal sessions list so the page paints sessions on first render
  // instead of flashing loading. A failed or slow prefetch is non-fatal: the
  // client query still fetches and retries.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    timeoutMs: SESSIONS_PAGE_PREFETCH_TIMEOUT_MS,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext();
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(
          trpc.cliSessionsV2.list.queryOptions(
            {
              limit: 50,
              orderBy: 'updated_at',
              organizationId: null,
              createdOnPlatform: undefined,
              includeChildren: false,
              sharedOnly: false,
            },
            { trpc: { abortOnUnmount: true } }
          )
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected' && !isTimedOut() && Date.now() < deadlineAt) {
          reportServerPrefetchError(result.reason);
        }
      }
    },
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <Suspense
        fallback={<div className="flex h-screen items-center justify-center">Loading...</div>}
      >
        <SessionsPageContent />
      </Suspense>
    </HydrationBoundary>
  );
}
