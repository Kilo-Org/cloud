import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { rootRouter } from '@/routers/root-router';
import { KiloPassReferralPageClient } from './KiloPassReferralPageClient';

export default async function KiloPassReferralPage() {
  const { auth } = await getServerComponentUserOrRedirect();

  // Seed the reward summary so the loaded page paints on first render instead of
  // flashing a loading state. A failed or slow prefetch is non-fatal: the client
  // query still fetches and retries.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      await queryClient.query(
        trpc.kiloPass.getReferralRewardSummary.queryOptions(undefined, {
          trpc: { abortOnUnmount: true },
        })
      );
    },
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <KiloPassReferralPageClient />
    </HydrationBoundary>
  );
}
