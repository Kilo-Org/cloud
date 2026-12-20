import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { BYOKContent } from '@/components/organizations/BYOKContent';
import { rootRouter } from '@/routers/root-router';

/** A slow backend must not hold the page; the client loads what the server did not. */
const BYOK_STATUS_PREFETCH_TIMEOUT_MS = 1500;

async function prefetchByokStatuses(organizationId: string, role: OrganizationRole) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + BYOK_STATUS_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      try {
        const ctx = await createTRPCContext();
        if (Date.now() >= deadlineAt) return;
        const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
        const queries: Promise<unknown>[] = [
          queryClient.query(trpc.openAiChatGpt.status.queryOptions({ organizationId })),
          queryClient.query(trpc.claudeBilling.status.queryOptions({ organizationId })),
        ];
        if (canManageOrganization(role)) {
          queries.push(
            queryClient.query(
              trpc.openAiChatGpt.status.queryOptions({
                organizationId,
                scope: 'shared_services' as const,
              })
            )
          );
        }
        const results = await Promise.allSettled(queries);
        for (const result of results) {
          if (result.status === 'rejected') Sentry.captureException(result.reason);
        }
      } catch (error) {
        Sentry.captureException(error);
      }
    })();
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(resolve, Math.max(0, deadlineAt - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  return queryClient;
}

async function OrganizationBYOKContent({
  organizationId,
  role,
}: {
  organizationId: string;
  role: OrganizationRole;
}) {
  const queryClient = await prefetchByokStatuses(organizationId, role);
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
        <OrganizationBYOKContent organizationId={organization.id} role={role} />
      )}
    />
  );
}
