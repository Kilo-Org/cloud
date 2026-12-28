import 'server-only';
import type { ReactNode } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';

type PrefetchedIntegrationsProps = {
  organizationId?: string;
  resolvedAuth: GetAuthResponse;
  children: ReactNode;
};

/**
 * Seed the integration setup statuses (and the personal GitHub identity status)
 * during SSR so the hub paints its populated cards on the first render instead
 * of a loading skeleton. A failed or slow prefetch is non-fatal: the client
 * queries still fetch and retry. Never schedule GC timers on this per-request
 * client: they would retain the request context after the response.
 */
export async function PrefetchedIntegrations({
  organizationId,
  resolvedAuth,
  children,
}: PrefetchedIntegrationsProps) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });

  await runBoundedServerPrefetch({
    queryClient,
    cancelOnTimeout: false,
    prefetch: async () => {
      const ctx = await createTRPCContext({ resolvedAuth });
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(
          trpc.platformIntegrations.listSetupStatus.queryOptions(
            organizationId ? { organizationId } : undefined
          )
        ),
        ...(organizationId
          ? []
          : [queryClient.query(trpc.githubApps.getUserAuthorization.queryOptions())]),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportServerPrefetchError(result.reason);
      }
    },
  });

  return <HydrationBoundary state={dehydrate(queryClient)}>{children}</HydrationBoundary>;
}
