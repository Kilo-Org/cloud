import { Suspense } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import { getRequiredByokModelCatalogs } from '@/lib/byok/model-catalog-demand';
import { PersonalBYOKPageClient } from './PersonalBYOKPageClient';

/** A slow backend must not hold the page; the client loads what the server did not. */
const BYOK_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  // Timeout cancellations are expected; only genuine prefetch failures are useful.
  if (isCancelledError(error)) return;
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

export default async function PersonalBYOKPage() {
  await getUserFromAuthOrRedirect();

  // Seed the keys, connections, and fallback queries so the loaded page paints
  // on first render instead of flashing loading skeletons. A failed or slow
  // prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext();
      if (timedOut) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const personalInput = {};
      const scopedInput = { organizationId: undefined };
      const listQuery = queryClient.query(trpc.byok.list.queryOptions(personalInput));
      const otherQueries = Promise.allSettled([
        queryClient.query(trpc.openAiChatGpt.status.queryOptions(personalInput)),
        queryClient.query(trpc.claudeBilling.status.queryOptions(scopedInput)),
        queryClient.query(trpc.byok.getKiloCreditsFallback.queryOptions(scopedInput)),
      ]);
      const keys = await listQuery.catch(error => {
        if (!timedOut) reportPrefetchError(error);
        return undefined;
      });
      if (timedOut) return;
      const required = getRequiredByokModelCatalogs(keys);
      const catalogQueries: Promise<unknown>[] = [];
      if (!timedOut && required.providerMode) {
        catalogQueries.push(
          queryClient.query(trpc.byok.listModelDetails.queryOptions({ catalogMode: false }))
        );
      }
      if (!timedOut && required.catalogMode) {
        catalogQueries.push(
          queryClient.query(trpc.byok.listModelDetails.queryOptions({ catalogMode: true }))
        );
      }
      const catalogResults = await Promise.allSettled(catalogQueries);
      for (const result of catalogResults) {
        if (!timedOut && result.status === 'rejected') reportPrefetchError(result.reason);
      }
      const results = await otherQueries;
      for (const result of results) {
        if (!timedOut && result.status === 'rejected') reportPrefetchError(result.reason);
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
        }, BYOK_PAGE_PREFETCH_TIMEOUT_MS);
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

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <Suspense>
        <PersonalBYOKPageClient />
      </Suspense>
    </HydrationBoundary>
  );
}
