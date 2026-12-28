import { Suspense } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { OrganizationProvidersAndModelsPage } from '@/components/organizations/providers-and-models/OrganizationProvidersAndModelsPage';
import { toClientOrganizationSettings } from '@/lib/organizations/client-organization';

/** A slow backend must not hold the page; the client loads what the server did not. */
const PROVIDERS_AND_MODELS_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  // Timeout cancellations are expected; only genuine prefetch failures are useful.
  if (isCancelledError(error)) return;
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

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
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = (async () => {
      if (organization.plan !== 'enterprise') return;
      const ctx = await createTRPCContext();
      if (timedOut) return;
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
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    // Once the race settles on timeout, a late rejection from this promise must
    // not surface as an unhandled rejection.
    void prefetch.catch(error => {
      if (!timedOut) reportPrefetchError(error);
    });
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, PROVIDERS_AND_MODELS_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (timedOut) {
      // Abort in-flight prefetches so they do not duplicate the client's refetches.
      await queryClient.cancelQueries();
    }
  } catch (error) {
    if (!timedOut) reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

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
