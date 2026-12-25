import { Suspense } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { rootRouter } from '@/routers/root-router';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { CustomModesLayout } from '@/components/organizations/custom-modes/CustomModesLayout';

/** A slow backend must not hold the page; the client loads what the server did not. */
const CUSTOM_MODES_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  // OrganizationByPageLayout redirects signed-out requests to sign-in before this
  // prefetch runs. Auth refusals from the prefetch itself are not reported.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

async function OrganizationCustomModesPageContent({
  organizationId,
  role,
}: {
  organizationId: string;
  role: OrganizationRole;
}) {
  // Seed the modes query so a deep-link reload paints the mode lists on first
  // render instead of flashing loading or error states. A failed or slow
  // prefetch is non-fatal: the client query still fetches and retries.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + CUSTOM_MODES_PAGE_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext();
      if (timedOut || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(trpc.organizations.modes.list.queryOptions({ organizationId })),
      ]);
      for (const result of results) {
        if (result.status === 'rejected' && !timedOut) reportPrefetchError(result.reason);
      }
    })();
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, CUSTOM_MODES_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (timedOut) {
      // Abort in-flight work so the query does not keep running server-side
      // after dehydration while the client issues its own fetch.
      await queryClient.cancelQueries();
    }
  } catch (error) {
    if (!timedOut) reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <CustomModesLayout organizationId={organizationId} role={role} />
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
          <OrganizationCustomModesPageContent organizationId={organization.id} role={role} />
        </Suspense>
      )}
    />
  );
}
