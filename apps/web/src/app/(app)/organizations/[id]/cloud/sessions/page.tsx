import { Suspense } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { SessionsPageContent } from '@/app/(app)/cloud/sessions/SessionsPageContent';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';

/** A slow backend must not hold the page; the client loads what the server did not. */
const SESSIONS_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function reportPrefetchError(error: unknown) {
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

async function OrganizationSessionsPageContent({ organizationId }: { organizationId: string }) {
  // Seed the sessions list so the page paints sessions on first render instead
  // of flashing loading. A failed or slow prefetch is non-fatal: the client
  // query still fetches and retries.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + SESSIONS_PAGE_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext();
      if (Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(
          trpc.cliSessionsV2.list.queryOptions({
            limit: 50,
            orderBy: 'updated_at',
            organizationId,
            createdOnPlatform: undefined,
            includeChildren: false,
            sharedOnly: false,
          })
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    await Promise.race([
      prefetch,
      new Promise(resolve => {
        timeout = setTimeout(resolve, SESSIONS_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <SessionsPageContent organizationId={organizationId} />
    </HydrationBoundary>
  );
}

export default async function OrganizationSessionsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization }) => (
        <Suspense
          fallback={<div className="flex h-screen items-center justify-center">Loading...</div>}
        >
          <OrganizationSessionsPageContent organizationId={organization.id} />
        </Suspense>
      )}
    />
  );
}
