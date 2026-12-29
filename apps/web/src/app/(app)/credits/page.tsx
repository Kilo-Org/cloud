import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import CreditsPageClient from './CreditsPageClient';

export default async function CreditsPage() {
  const user = await getUserFromAuthOrRedirect('/users/sign_in?callbackPath=/credits');

  // Seed the balance summary, deduction history, purchase history, grant history, policy, and
  // auto top-up payment method queries so the loaded credits screen paints on first render
  // instead of flashing the loading skeleton or disabling auto top-up. A failed or slow prefetch
  // is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async () => {
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: { user }, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(trpc.user.getCreditSummary.queryOptions({})),
        queryClient.query(trpc.user.getCreditDeductionHistory.queryOptions({})),
        queryClient.query(trpc.user.getCreditPurchaseHistory.queryOptions({ cursor: 0 })),
        queryClient.query(trpc.user.getCreditGrantHistory.queryOptions({})),
        queryClient.query(trpc.user.getPaidCreditPolicy.queryOptions()),
        queryClient.query(trpc.user.getAutoTopUpPaymentMethod.queryOptions()),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportServerPrefetchError(result.reason);
      }
    },
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <CreditsPageClient />
    </HydrationBoundary>
  );
}
