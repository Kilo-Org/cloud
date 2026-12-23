import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import CreditsPageClient from './CreditsPageClient';

/** A slow backend must not hold the page; the client loads what the server did not. */
const CREDITS_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  // Auth refusals are expected for signed-out requests and the layout prefetch
  // already reports them; the client handles its own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

export default async function CreditsPage() {
  await getUserFromAuthOrRedirect('/users/sign_in?callbackPath=/credits');

  // Seed the balance, history, grant history, and policy queries so the loaded credits screen
  // paints on first render instead of flashing the loading skeleton. A failed
  // or slow prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + CREDITS_PAGE_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext();
      if (Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(trpc.user.getCreditBlocks.queryOptions({})),
        queryClient.query(trpc.user.getCreditPurchaseHistory.queryOptions({ cursor: 0 })),
        queryClient.query(trpc.user.getCreditGrantHistory.queryOptions({})),
        queryClient.query(trpc.user.getPaidCreditPolicy.queryOptions()),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    await Promise.race([
      prefetch,
      new Promise(resolve => {
        timeout = setTimeout(resolve, CREDITS_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <CreditsPageClient />
    </HydrationBoundary>
  );
}
