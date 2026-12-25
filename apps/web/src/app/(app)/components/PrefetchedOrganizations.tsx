import type { ReactNode } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { resolveApiUser, type ApiUser } from '@/lib/user/api-user';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { SeedUserQuery } from './SeedUserQuery';

export const ORGANIZATIONS_PREFETCH_TIMEOUT_MS = 1500;

/**
 * Server component that prefetches the organizations list during SSR,
 * so the OrganizationSwitcher renders immediately without a loading skeleton.
 *
 * Uses tRPC's createTRPCOptionsProxy to generate the correct query key,
 * matching what the client-side `trpc.organizations.list.queryOptions()` produces.
 *
 * It also hands the resolved user to `SeedUserQuery`, which seeds the `['user']`
 * query the sidebar footer and the customer-source survey read, so both render
 * their final markup during SSR instead of swapping a loading state for real
 * content while React is still hydrating.
 */
export async function PrefetchedOrganizations({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    // Never let SSR retry a failing query with exponential backoff; the
    // client-side query will retry once the page hydrates.
    defaultOptions: { queries: { retry: false } },
  });
  let user: ApiUser | null = null;
  let timedOut = false;

  // Run the prefetch in the background so a slow backend cannot block the
  // root layout past the deadline. Failures are handled here, including late
  // rejections that arrive after the deadline has already elapsed.
  const prefetch = (async () => {
    try {
      // Resolve the same `/api/user` snapshot and projection the client
      // refetches, so the SSR seed cannot drift from the client query.
      const { auth, user: resolvedUser } = await resolveApiUser();
      // The deadline already elapsed, or there is no signed-in user, so skip
      // context creation and the organization query entirely.
      if (timedOut || !auth.user) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      // The deadline already elapsed while resolving context; skip firing an
      // orphaned organizations query now that SSR has moved on.
      if (timedOut) return;
      user = resolvedUser;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      await queryClient.query(trpc.organizations.list.queryOptions()).catch(() => undefined);
    } catch (error) {
      // Prefetch failures are non-fatal — the client-side query will handle fetching.
      // Still report to Sentry so real server failures don't go unnoticed.
      Sentry.captureException(error);
    }
  })();

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        deadlineTimer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, ORGANIZATIONS_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(deadlineTimer);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      {user !== null ? <SeedUserQuery user={user} /> : null}
      {children}
    </HydrationBoundary>
  );
}
