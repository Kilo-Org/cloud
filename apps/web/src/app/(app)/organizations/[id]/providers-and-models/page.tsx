import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { rootRouter } from '@/routers/root-router';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { OrganizationProvidersAndModelsPage } from '@/components/organizations/providers-and-models/OrganizationProvidersAndModelsPage';
import { toClientOrganizationSettings } from '@/lib/organizations/client-organization';

async function OrganizationProvidersAndModelsPageContent({
  organization,
  role,
}: {
  organization: Pick<Organization, 'id' | 'plan' | 'settings'>;
  role: OrganizationRole;
}) {
  // Seed BYOK rules and gateway settings so a reload paints accurate model
  // protections on first render. A failed or slow prefetch is non-fatal: the
  // client queries still fetch and retry. Never schedule GC timers on this
  // per-request client: they would retain the request context after the response.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async ({ isTimedOut }) => {
      if (organization.plan !== 'enterprise') return;
      const ctx = await createTRPCContext();
      if (isTimedOut()) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const scopedInput = { organizationId: organization.id };
      const queryOptions = { trpc: { abortOnUnmount: true } };
      const results = await Promise.allSettled([
        queryClient.query(
          trpc.organizations.settings.getKiloByokOnlyProviderRules.queryOptions(
            scopedInput,
            queryOptions
          )
        ),
        queryClient.query(
          trpc.organizations.settings.getGatewaySettings.queryOptions(scopedInput, queryOptions)
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportServerPrefetchError(result.reason);
      }
    },
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <OrganizationProvidersAndModelsPage
        organizationId={organization.id}
        role={role}
        initialOrganization={{
          plan: organization.plan,
          settings: toClientOrganizationSettings(organization.plan, organization.settings),
        }}
      />
    </HydrationBoundary>
  );
}

export default async function ProvidersAndModelsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ role, organization }) => (
        <Suspense>
          <OrganizationProvidersAndModelsPageContent organization={organization} role={role} />
        </Suspense>
      )}
    />
  );
}
