import * as Sentry from '@sentry/nextjs';
import type { Metadata } from 'next';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { rootRouter } from '@/routers/root-router';
import { IntegrationsPageClient } from './IntegrationsPageClient';

export const metadata: Metadata = {
  title: 'Integrations | Kilo Code',
  description: 'Connect your development tools and workflows with Kilo Code.',
};

/** A slow backend must not hold the page; the client loads what the server did not. */
const INTEGRATIONS_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function isExpectedPrefetchAbort(error: unknown): boolean {
  if (isCancelledError(error)) return true;
  if (error instanceof TRPCError && error.code === 'TIMEOUT') return true;
  const candidate = error as { name?: unknown; message?: unknown } | null;
  if (typeof candidate !== 'object' || candidate === null) return false;
  return (
    candidate.name === 'CancelledError' ||
    candidate.name === 'AbortError' ||
    candidate.message === 'CancelledError'
  );
}

function reportPrefetchError(error: unknown) {
  // Cancellation is expected when the prefetch deadline aborts in-flight queries.
  if (isExpectedPrefetchAbort(error)) return;
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

export default async function UserIntegrationsPage() {
  const { auth } = await getServerComponentUserOrRedirect('/users/sign_in');

  // Seed the integration status and GitHub authorization queries so the loaded
  // platform cards paint on first render instead of flashing loading skeletons.
  // Use the full request context so credential-scoped procedure guards (such as
  // the signed-organization check) run during prefetch as they do for tRPC
  // requests. A failed or slow prefetch is non-fatal: the client queries still
  // fetch and retry. Never schedule GC timers on this per-request client: they
  // would retain the request context after the response.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const deadlineAt = Date.now() + INTEGRATIONS_PAGE_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let failureReported = false;
  // The race and the detached rejection handler can both observe the same
  // setup failure; report it once.
  const reportPrefetchFailure = (error: unknown) => {
    if (failureReported) return;
    failureReported = true;
    reportPrefetchError(error);
  };
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (timedOut || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const queries = [
        queryClient.query(trpc.platformIntegrations.listSetupStatus.queryOptions(undefined)),
        queryClient.query(trpc.githubApps.getUserAuthorization.queryOptions()),
      ];
      // Report each failure as soon as it happens so a slow sibling query cannot
      // hide it past the deadline; late cancellations from the deadline are ignored.
      await Promise.allSettled(
        queries.map(query =>
          query.catch(error => {
            if (!timedOut && Date.now() < deadlineAt && !isExpectedPrefetchAbort(error)) {
              reportPrefetchError(error);
            }
          })
        )
      );
    })();
    // A late context failure after the deadline must not become an unhandled rejection.
    void prefetch.catch(error => {
      if (!timedOut) reportPrefetchFailure(error);
    });
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, INTEGRATIONS_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (timedOut) {
      try {
        // Stop in-flight prefetches before dehydrating so the client refetch is
        // not raced by abandoned server work, while settled queries stay cached.
        await queryClient.cancelQueries();
      } catch (error) {
        if (!isExpectedPrefetchAbort(error)) reportPrefetchFailure(error);
      }
    }
  } catch (error) {
    if (!timedOut) reportPrefetchFailure(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <IntegrationsPageClient />
    </HydrationBoundary>
  );
}
