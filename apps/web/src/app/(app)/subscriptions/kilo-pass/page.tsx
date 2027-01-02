import { redirect } from 'next/navigation';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';

import { PageContainer } from '@/components/layouts/PageContainer';
import { KiloPassDetail } from '@/components/subscriptions/kilo-pass/KiloPassDetail';
import { getKiloPassProviderManagementModel } from '@/components/subscriptions/kilo-pass/KiloPassDetail.logic';
import { rootRouter } from '@/routers/root-router';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';

export default async function KiloPassSubscriptionPage() {
  const { auth, user } = await getServerComponentUserOrRedirect(
    '/users/sign_in?callbackPath=/subscriptions/kilo-pass'
  );
  const subscription = await getKiloPassStateForUser(db, user.id);

  if (!subscription) {
    redirect('/subscriptions');
  }

  // Seed the state, credit history, and provider-gated management queries so the
  // loaded page paints on first render instead of flashing loading states. A
  // failed or slow prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({
        router: rootRouter,
        ctx: { ...ctx, preloadedKiloPassState: { userId: user.id, state: subscription } },
        queryClient,
      });
      const providerManagement = getKiloPassProviderManagementModel(subscription.paymentProvider);
      const prefetchOptions = { trpc: { abortOnUnmount: true } };
      const queries: Promise<unknown>[] = [
        queryClient.query(trpc.kiloPass.getState.queryOptions(undefined, prefetchOptions)),
        queryClient.query(trpc.kiloPass.getCreditHistory.queryOptions({}, prefetchOptions)),
      ];
      if (providerManagement.canViewBillingHistory) {
        queries.push(
          queryClient.query(trpc.kiloPass.getBillingHistory.queryOptions({}, prefetchOptions))
        );
      }
      const results = await Promise.allSettled(queries);
      for (const result of results) {
        if (result.status === 'rejected' && !isTimedOut()) {
          reportServerPrefetchError(result.reason);
        }
      }
    },
  });

  return (
    <PageContainer>
      <HydrationBoundary state={dehydrate(queryClient)}>
        <KiloPassDetail initialPaymentProvider={subscription.paymentProvider} />
      </HydrationBoundary>
    </PageContainer>
  );
}
