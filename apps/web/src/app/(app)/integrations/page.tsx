import * as Sentry from '@sentry/nextjs';
import type { Metadata } from 'next';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import { IntegrationsPageClient } from './IntegrationsPageClient';

export const metadata: Metadata = {
  title: 'Integrations | Kilo Code',
  description: 'Connect your development tools and workflows with Kilo Code.',
};

/** A slow backend must not hold the page; the client loads what the server did not. */
const INTEGRATIONS_PAGE_PREFETCH_TIMEOUT_MS = 1500;

export default async function UserIntegrationsPage() {
  const user = await getUserFromAuthOrRedirect('/users/sign_in');

  // Seed the integration status and GitHub authorization queries so the loaded
  // platform cards paint on first render instead of flashing loading skeletons.
  // A failed or slow prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: { user }, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(trpc.platformIntegrations.listSetupStatus.queryOptions(undefined)),
        queryClient.query(trpc.githubApps.getUserAuthorization.queryOptions()),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') Sentry.captureException(result.reason);
      }
    })();
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(resolve, INTEGRATIONS_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    Sentry.captureException(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <IntegrationsPageClient />
    </HydrationBoundary>
  );
}
