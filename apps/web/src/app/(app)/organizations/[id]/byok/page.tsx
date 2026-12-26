import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { rootRouter } from '@/routers/root-router';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { BYOKContent } from '@/components/organizations/BYOKContent';

async function OrganizationBYOKPageContent({
  organizationId,
  role,
}: {
  organizationId: string;
  role: OrganizationRole;
}) {
  // Seed the connection and fallback queries so the loaded page paints on
  // first render instead of flashing loading or error states. A failed or slow
  // prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await runBoundedServerPrefetch({
    queryClient,
    reportErrorsAfterTimeout: true,
    prefetch: async ({ isTimedOut }) => {
      const ctx = await createTRPCContext();
      if (isTimedOut()) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const scopedInput = { organizationId };
      const queries: Promise<unknown>[] = [
        queryClient.query(trpc.openAiChatGpt.status.queryOptions(scopedInput)),
        queryClient.query(trpc.claudeBilling.status.queryOptions(scopedInput)),
        queryClient.query(trpc.byok.getKiloCreditsFallback.queryOptions(scopedInput)),
      ];
      if (canManageOrganization(role)) {
        queries.push(
          queryClient.query(
            trpc.openAiChatGpt.status.queryOptions({
              organizationId,
              scope: 'shared_services' as const,
            })
          ),
          queryClient.query(trpc.byok.list.queryOptions(scopedInput)),
          queryClient.query(trpc.byok.privateProvidersEnabled.queryOptions(scopedInput))
        );
      }
      const results = await Promise.allSettled(queries);
      for (const result of results) {
        if (result.status === 'rejected') reportServerPrefetchError(result.reason);
      }
    },
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <BYOKContent organizationId={organizationId} role={role} />
    </HydrationBoundary>
  );
}

export default async function OrganizationBYOKPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ role, organization }) => (
        <Suspense>
          <OrganizationBYOKPageContent organizationId={organization.id} role={role} />
        </Suspense>
      )}
    />
  );
}
