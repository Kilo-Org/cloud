import { Suspense } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { rootRouter } from '@/routers/root-router';
import { NewSessionPanel } from '@/components/cloud-agent-next/NewSessionPanel';
import {
  sidebarUpdatedSince,
  sidebarUserQueryKey,
} from '@/components/cloud-agent-next/hooks/sidebar-queries';

/** A slow backend must not hold the page; the client loads what the server did not. */
const PERSONAL_CLOUD_PREFETCH_TIMEOUT_MS = 1500;

type ResolvedAuth = Awaited<ReturnType<typeof getServerComponentUserOrRedirect>>['auth'];

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'CancelledError';
}

function reportPrefetchError(error: unknown) {
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  if (isAbortError(error)) return;
  Sentry.captureException(error);
}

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
  const deadlineAt = Date.now() + PERSONAL_CLOUD_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext({ resolvedAuth });
      if (Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const updatedSince = sidebarUpdatedSince(new Date());
      const recentRepositories = trpc.cliSessionsV2.recentRepositories.queryOptions({
        organizationId: null,
        updatedSince,
      });
      const results = await Promise.allSettled([
        queryClient.query(trpc.cloudAgentNext.checkEligibility.queryOptions()),
        queryClient.query(
          trpc.cloudAgentNext.listGitHubRepositories.queryOptions({ forceRefresh: false })
        ),
        queryClient.query(
          trpc.cloudAgentNext.listGitLabRepositories.queryOptions({ forceRefresh: false })
        ),
        queryClient.query({
          ...recentRepositories,
          queryKey: sidebarUserQueryKey(recentRepositories.queryKey, userId),
        }),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    void prefetch.catch(() => undefined);
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, PERSONAL_CLOUD_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    if (!timedOut) reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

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
