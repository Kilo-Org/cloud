import { Suspense } from 'react';
import { headers } from 'next/headers';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { rootRouter } from '@/routers/root-router';
import {
  DEFAULT_SERVER_PREFETCH_TIMEOUT_MS,
  reportServerPrefetchError,
  runBoundedServerPrefetch,
} from '@/lib/trpc/server-prefetch';
import { SessionsPageContent } from '@/app/(app)/cloud/sessions/SessionsPageContent';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';

async function OrganizationSessionsPageContent({ organizationId }: { organizationId: string }) {
  // Seed the sessions list so the page paints sessions on first render instead
  // of flashing loading. A failed or slow prefetch is non-fatal: the client
  // query still fetches and retries.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });

  // Client-side navigations (such as an RSC refresh) re-render the page while
  // the mounted client already holds the list, so only prefetch on initial
  // document loads.
  const isRscRequest = (await headers()).get('rsc') === '1';
  if (!isRscRequest) {
    await runBoundedServerPrefetch({
      queryClient,
      timeoutMs: DEFAULT_SERVER_PREFETCH_TIMEOUT_MS,
      prefetch: async ({ isTimedOut, deadlineAt }) => {
        // getServerComponentAuth is request-cached, so this reuses the identity
        // already resolved by the layout instead of authenticating again.
        const auth = await getServerComponentAuth();
        if (isTimedOut() || Date.now() >= deadlineAt) return;
        const ctx = await createTRPCContext({ resolvedAuth: auth });
        if (isTimedOut() || Date.now() >= deadlineAt) return;
        const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
        const results = await Promise.allSettled([
          queryClient.query(
            trpc.cliSessionsV2.list.queryOptions(
              {
                limit: 50,
                orderBy: 'updated_at',
                organizationId,
                createdOnPlatform: undefined,
                includeChildren: false,
                sharedOnly: false,
              },
              { trpc: { abortOnUnmount: true } }
            )
          ),
        ]);
        for (const result of results) {
          if (result.status === 'rejected' && !isTimedOut()) {
            reportServerPrefetchError(result.reason);
          }
        }
      },
    });
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <SessionsPageContent organizationId={organizationId} />
    </HydrationBoundary>
  );
}

export default async function OrganizationSessionsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization }) => (
        <Suspense
          fallback={<div className="flex h-screen items-center justify-center">Loading...</div>}
        >
          <OrganizationSessionsPageContent organizationId={organization.id} />
        </Suspense>
      )}
    />
  );
}
