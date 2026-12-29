import * as Sentry from '@sentry/nextjs';
import { redirect } from 'next/navigation';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';

import { PageContainer } from '@/components/layouts/PageContainer';
import { KiloPassDetail } from '@/components/subscriptions/kilo-pass/KiloPassDetail';
import { getKiloPassProviderManagementModel } from '@/components/subscriptions/kilo-pass/KiloPassDetail.logic';
import { rootRouter } from '@/routers/root-router';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

/** A slow backend must not hold the page; the client loads what the server did not. */
const KILO_PASS_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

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
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + KILO_PASS_PAGE_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({
        router: rootRouter,
        ctx: { ...ctx, preloadedKiloPassState: { userId: user.id, state: subscription } },
        queryClient,
      });
      const providerManagement = getKiloPassProviderManagementModel(subscription.paymentProvider);
      const queries: Promise<unknown>[] = [
        queryClient.query(trpc.kiloPass.getState.queryOptions()),
        queryClient.query(trpc.kiloPass.getCreditHistory.queryOptions({})),
      ];
      if (providerManagement.canUseScheduledChanges) {
        queries.push(queryClient.query(trpc.kiloPass.getScheduledChange.queryOptions()));
      }
      if (providerManagement.canViewBillingHistory) {
        queries.push(queryClient.query(trpc.kiloPass.getBillingHistory.queryOptions({})));
      }
      const results = await Promise.allSettled(queries);
      for (const result of results) {
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    await Promise.race([
      prefetch,
      new Promise(resolve => {
        timeout = setTimeout(resolve, KILO_PASS_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <PageContainer>
      <HydrationBoundary state={dehydrate(queryClient)}>
        <KiloPassDetail initialPaymentProvider={subscription.paymentProvider} />
      </HydrationBoundary>
    </PageContainer>
  );
}
