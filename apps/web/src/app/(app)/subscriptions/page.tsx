import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { PersonalSubscriptions } from '@/components/subscriptions/PersonalSubscriptions';
import { rootRouter } from '@/routers/root-router';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';

export default async function SubscriptionsPage() {
  const { auth } = await getServerComponentUserOrRedirect(
    '/users/sign_in?callbackPath=/subscriptions'
  );

  // Seed the coding plan subscription list so CodingPlansGroup can request its
  // usage batch immediately when it mounts instead of waiting for a serial
  // client waterfall. The usage batch itself is left to the client so visitors
  // on the default tab never block SSR on the provider usage API. A failed or
  // slow prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      try {
        await queryClient.query(trpc.codingPlans.listSubscriptions.queryOptions());
      } catch (error) {
        reportServerPrefetchError(error);
      }
    },
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <PersonalSubscriptions />
    </HydrationBoundary>
  );
}
