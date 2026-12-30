import type { ReactNode } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { resolveApiUser, type ApiUser } from '@/lib/user/api-user';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { SeedUserQuery } from './SeedUserQuery';

export const ORGANIZATIONS_PREFETCH_TIMEOUT_MS = 1500;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Server component that prefetches the organizations list during SSR,
 * so the OrganizationSwitcher renders immediately without a loading skeleton.
 *
 * Uses tRPC's createTRPCOptionsProxy to generate the correct query key,
 * matching what the client-side `trpc.organizations.listSidebar.queryOptions()` produces.
 *
 * It also hands the resolved user to `SeedUserQuery`, which seeds the `['user']`
 * query the sidebar footer and the customer-source survey read, so both render
 * their final markup during SSR instead of swapping a loading state for real
 * content while React is still hydrating.
 *
 * Render this in a Suspense boundary as a sibling of the app shell so the shell
 * and page children stream immediately while this prefetch completes or is
 * cancelled at the deadline.
 */
export async function PrefetchedOrganizations({
  children,
}: {
  /**
   * Optional subtree to hydrate. A layout can also render this component as a
   * sibling of the shell, where the shared query client receives the streamed
   * state without wrapping or remounting the shell.
   */
  children?: ReactNode;
} = {}) {
  // Never schedule GC timers on this per-request client: they would retain query
  // options and `queryFn` closures that capture the request auth after the response.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const controller = new AbortController();
  let user: ApiUser | null = null;

  const prefetch = (async () => {
    try {
      // Resolve the same `/api/user` snapshot and projection the client
      // refetches, so the SSR seed cannot drift from the client query.
      const { auth, user: resolvedUser } = await resolveApiUser();
      // The deadline already elapsed, or there is no signed-in user, so skip
      // context creation and the organization query entirely.
      if (controller.signal.aborted || !auth.user) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      // The deadline already elapsed while resolving context; skip firing an
      // orphaned organizations query now that SSR has moved on.
      if (controller.signal.aborted) return;
      user = resolvedUser;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      await queryClient.query(
        trpc.organizations.listSidebar.queryOptions(undefined, { trpc: { abortOnUnmount: true } })
      );
    } catch (error) {
      // Timeout cancellations are expected; only genuine failures are reported.
      if (isCancelledError(error) || isAbortError(error)) return;
      // Prefetch failures are non-fatal — the client-side query will handle fetching.
      // Still report to Sentry so real server failures don't go unnoticed.
      Sentry.captureException(error);
    }
  })();

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        deadlineTimer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          resolve();
        }, ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(deadlineTimer);
  }

  if (timedOut) {
    // Abort in-flight queries so they stop duplicating the client's fetches and
    // cannot keep the request context alive after dehydration.
    await queryClient.cancelQueries();
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      {user !== null ? <SeedUserQuery user={user} /> : null}
      {children}
    </HydrationBoundary>
  );
}
