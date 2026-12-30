import 'server-only';
import type { ReactNode } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { rememberRequestSecurityAgentConfigPromise } from '@/lib/security-agent/server-prefetch-cache';

type PrefetchedSecurityAgentProviderProps = {
  organizationId?: string;
  resolvedAuth: GetAuthResponse;
  children: ReactNode;
};

/**
 * Seed the Security Agent permission and config queries during SSR so the
 * setup gate and route content paint on first render instead of waiting on a
 * client request waterfall. A failed or slow prefetch is non-fatal: the client
 * queries still fetch and retry. Repositories and active commands are left to
 * the client so page loads never probe GitHub availability or poll commands
 * for routes that do not use them.
 */
export async function PrefetchedSecurityAgentProvider({
  organizationId,
  resolvedAuth,
  children,
}: PrefetchedSecurityAgentProviderProps) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });

  await runBoundedServerPrefetch({
    queryClient,
    reportErrorsAfterTimeout: true,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext({ resolvedAuth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const queryOptions = { trpc: { abortOnUnmount: true } };
      let queries: Promise<unknown>[];
      if (organizationId) {
        const configQuery = queryClient.query(
          trpc.organizations.securityAgent.getConfig.queryOptions({ organizationId }, queryOptions)
        );
        rememberRequestSecurityAgentConfigPromise(organizationId, configQuery);
        queries = [
          queryClient.query(
            trpc.organizations.securityAgent.getPermissionStatus.queryOptions(
              { organizationId },
              queryOptions
            )
          ),
          configQuery,
        ];
      } else {
        queries = [
          queryClient.query(
            trpc.securityAgent.getPermissionStatus.queryOptions(undefined, queryOptions)
          ),
          queryClient.query(trpc.securityAgent.getConfig.queryOptions(undefined, queryOptions)),
        ];
      }
      const results = await Promise.allSettled(queries);
      for (const result of results) {
        if (result.status === 'rejected') reportServerPrefetchError(result.reason);
      }
    },
  });

  const state = dehydrate(queryClient);
  // The request-local client only existed to seed the prefetched queries.
  queryClient.clear();

  return <HydrationBoundary state={state}>{children}</HydrationBoundary>;
}
