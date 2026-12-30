import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { PersonalSubscriptions } from '@/components/subscriptions/PersonalSubscriptions';
import { getCodingPlanUsageEligibleIds } from '@/components/subscriptions/helpers';
import { rootRouter } from '@/routers/root-router';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';

export default async function SubscriptionsPage() {
  const { auth } = await getServerComponentUserOrRedirect(
    '/users/sign_in?callbackPath=/subscriptions'
  );

  // Seed the coding plan subscription list and usage batch so the loaded page
  // paints usage on first render instead of waiting for a serial client
  // waterfall. A failed or slow prefetch is non-fatal: the client queries still
  // fetch and retry.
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
        const subscriptions = await queryClient.query(
          trpc.codingPlans.listSubscriptions.queryOptions()
        );
        if (isTimedOut() || Date.now() >= deadlineAt) return;
        const subscriptionIds = getCodingPlanUsageEligibleIds(subscriptions);
        if (subscriptionIds.length === 0) return;
        await queryClient.query(trpc.codingPlans.getUsageBatch.queryOptions({ subscriptionIds }));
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
