import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';

/** A slow backend must not hold the page; the client fetches what the server did not. */
const BITBUCKET_STATUS_PREFETCH_TIMEOUT_MS = 1500;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export async function PrefetchedBitbucketIntegrationDetails({
  organizationId,
  error,
}: {
  organizationId: string;
  error?: string;
}) {
  // Never schedule GC timers on this per-request client: they would retain query
  // options and `queryFn` closures that capture the request auth after the response.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const controller = new AbortController();
  const deadlineAt = Date.now() + BITBUCKET_STATUS_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let reported = false;
  const reportOnce = (prefetchError: unknown) => {
    if (reported || isCancelledError(prefetchError) || isAbortError(prefetchError)) return;
    reported = true;
    // Prefetch failures are non-fatal: the client query still fetches and retries.
    Sentry.captureException(prefetchError);
  };
  try {
    const prefetch = (async () => {
      // `getServerComponentAuth` is request-cached, so this reuses the identity
      // already resolved by the page layout instead of authenticating again.
      const [auth, { createTRPCContext }, { rootRouter }] = await Promise.all([
        getServerComponentAuth(),
        import('@kilocode/web-shared/lib/trpc/init'),
        import('@/routers/root-router'),
      ]);
      if (controller.signal.aborted || Date.now() >= deadlineAt) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (controller.signal.aborted || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      await queryClient.query(
        trpc.organizations.bitbucket.getStatus.queryOptions(
          { organizationId, includeRepositoriesPreview: true },
          { trpc: { abortOnUnmount: true } }
        )
      );
    })();
    // A late failure after the deadline must not become an unhandled rejection.
    void prefetch.catch(prefetchError => {
      if (!timedOut) reportOnce(prefetchError);
    });
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          controller.abort();
          resolve();
        }, BITBUCKET_STATUS_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (timedOut) {
      // Stop in-flight queries so they cannot keep the request context alive
      // after dehydration while the client fallback renders.
      await queryClient.cancelQueries();
    }
  } catch (prefetchError) {
    if (!timedOut) reportOnce(prefetchError);
  } finally {
    clearTimeout(timeout);
  }

  const { BitbucketIntegrationDetails } =
    await import('@/components/integrations/BitbucketIntegrationDetails');
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <BitbucketIntegrationDetails organizationId={organizationId} error={error} />
    </HydrationBoundary>
  );
}
