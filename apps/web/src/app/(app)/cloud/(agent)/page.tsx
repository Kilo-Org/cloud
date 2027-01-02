import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { rootRouter } from '@/routers/root-router';
import { NewSessionPanel } from '@/components/cloud-agent-next/NewSessionPanel';
import {
  sidebarUpdatedSince,
  sidebarUserQueryKey,
} from '@/components/cloud-agent-next/hooks/sidebar-queries';

/** A slow backend must not hold the page; the client loads what the server did not. */
const PERSONAL_CLOUD_PREFETCH_TIMEOUT_MS = 1500;

type ResolvedAuth = Awaited<ReturnType<typeof getServerComponentUserOrRedirect>>['auth'];

async function PersonalCloudMetadataPrefetch({
  userId,
  resolvedAuth,
}: {
  userId: string;
  resolvedAuth: ResolvedAuth;
}) {
  // Seed the independent new-session metadata queries in a sibling boundary so
  // the panel renders immediately and hydrates from the streamed state. A
  // failed or slow prefetch is non-fatal: the client queries still fetch.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await runBoundedServerPrefetch({
    queryClient,
    timeoutMs: PERSONAL_CLOUD_PREFETCH_TIMEOUT_MS,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext({ resolvedAuth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const updatedSince = sidebarUpdatedSince(new Date());
      const queryOptions = { trpc: { abortOnUnmount: true } };
      const recentRepositories = trpc.cliSessionsV2.recentRepositories.queryOptions(
        {
          organizationId: null,
          updatedSince,
        },
        queryOptions
      );
      const results = await Promise.allSettled([
        queryClient.query(
          trpc.cloudAgentNext.checkEligibility.queryOptions(undefined, queryOptions)
        ),
        queryClient.query(
          trpc.cloudAgentNext.listGitHubRepositories.queryOptions(
            { forceRefresh: false },
            queryOptions
          )
        ),
        queryClient.query(
          trpc.cloudAgentNext.listGitLabRepositories.queryOptions(
            { forceRefresh: false },
            queryOptions
          )
        ),
        queryClient.query({
          ...recentRepositories,
          queryKey: sidebarUserQueryKey(recentRepositories.queryKey, userId),
        }),
      ]);
      for (const result of results) {
        if (result.status === 'rejected' && !isTimedOut() && Date.now() < deadlineAt) {
          reportServerPrefetchError(result.reason);
        }
      }
    },
  });

  return <HydrationBoundary state={dehydrate(queryClient)}>{null}</HydrationBoundary>;
}

type PageProps = {
  searchParams: Promise<{ settings?: string }>;
};

export default async function PersonalCloudPage({ searchParams }: PageProps) {
  const { settings } = await searchParams;
  const callbackPath =
    settings === undefined ? '/cloud' : `/cloud?settings=${encodeURIComponent(settings)}`;
  const { auth, user } = await getServerComponentUserOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );
  return (
    <>
      <NewSessionPanel userId={user.id} />
      <Suspense fallback={null}>
        <PersonalCloudMetadataPrefetch userId={user.id} resolvedAuth={auth} />
      </Suspense>
    </>
  );
}
