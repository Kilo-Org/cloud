import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { rootRouter } from '@/routers/root-router';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { CustomModesLayout } from '@/components/organizations/custom-modes/CustomModesLayout';
import { toClientOrganizationSettings } from '@/lib/organizations/client-organization';
import type { Organization } from '@kilocode/db/schema';

async function OrganizationCustomModesPageContent({
  organizationId,
  role,
  initialOrganization,
}: {
  organizationId: string;
  role: OrganizationRole;
  initialOrganization: Pick<Organization, 'id' | 'name' | 'plan' | 'settings'>;
}) {
  // Seed the modes query so a deep-link reload paints the mode lists on first
  // render instead of flashing loading or error states. A failed or slow
  // prefetch is non-fatal: the client query still fetches and retries.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      // getServerComponentAuth is request-cached, so this reuses the identity
      // already resolved by the layout instead of authenticating again.
      const auth = await getServerComponentAuth();
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(trpc.organizations.modes.list.queryOptions({ organizationId })),
      ]);
      for (const result of results) {
        if (result.status === 'rejected' && !isTimedOut()) {
          reportServerPrefetchError(result.reason);
        }
      }
    },
  });

  const dehydratedState = dehydrate(queryClient);
  queryClient.clear();

  return (
    <HydrationBoundary state={dehydratedState}>
      <CustomModesLayout
        organizationId={organizationId}
        role={role}
        initialOrganization={initialOrganization}
      />
    </HydrationBoundary>
  );
}

export default async function OrganizationCustomModesPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization, role }) => (
        <Suspense>
          <OrganizationCustomModesPageContent
            organizationId={organization.id}
            role={role}
            initialOrganization={{
              id: organization.id,
              name: organization.name,
              plan: organization.plan,
              settings: toClientOrganizationSettings(organization.plan, organization.settings),
            }}
          />
        </Suspense>
      )}
    />
  );
}
