import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';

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
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      // `getServerComponentAuth` is request-cached, so this reuses the identity
      // already resolved by the page layout instead of authenticating again.
      const [auth, { createTRPCContext }, { rootRouter }] = await Promise.all([
        getServerComponentAuth(),
        import('@kilocode/web-shared/lib/trpc/init'),
        import('@/routers/root-router'),
      ]);
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      await queryClient.query(
        trpc.organizations.bitbucket.getStatus.queryOptions(
          { organizationId, includeRepositoriesPreview: false },
          { trpc: { abortOnUnmount: true } }
        )
      );
    },
  });

  const { BitbucketIntegrationDetails } =
    await import('@/components/integrations/BitbucketIntegrationDetails');
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <BitbucketIntegrationDetails organizationId={organizationId} error={error} />
    </HydrationBoundary>
  );
}
