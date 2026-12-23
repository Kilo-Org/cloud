import 'server-only';
import type { ReactNode } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import {
  createdOnPlatformForFilter,
  sidebarListInput,
  sidebarUserQueryKey,
  sidebarWorkspaceListInput,
  workspaceFoldersQueryKey,
} from '../hooks/sidebar-queries';
import { DEFAULT_SIDEBAR_PREFERENCES } from '../sidebar-preferences';
import type { SidebarPreferences } from '../sidebar-preferences';

/** A slow backend must not hold the page; the client loads what the server did not. */
const SIDEBAR_PREFETCH_TIMEOUT_MS = 1500;

type SidebarScope = {
  userId: string;
  organizationId: string | null;
  updatedSince: string;
  preferences: SidebarPreferences | null;
};

/**
 * Prefetches what the Cloud Agent sidebar reads first, under the client's own
 * keys, so it renders its rows during SSR instead of a loading skeleton.
 */
export async function PrefetchedCloudSidebar({
  children,
  ...scope
}: SidebarScope & { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const controller = new AbortController();
  const deadlineAt = Date.now() + SIDEBAR_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let failed = false;
  const prefetch = prefetchSidebar(queryClient, scope, deadlineAt, controller.signal).catch(
    (error: unknown) => {
      // Any early exit must cancel siblings still running past dehydrate.
      failed = true;
      if (controller.signal.aborted || isAbortError(error)) return;
      // The client fetches whatever is missing; still report real server failures.
      Sentry.captureException(error);
    }
  );
  try {
    const outcome = await Promise.race([
      prefetch.then(() => 'done' as const),
      new Promise<'timeout'>(resolve => {
        timeout = setTimeout(() => {
          controller.abort();
          resolve('timeout');
        }, SIDEBAR_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (outcome === 'timeout' || failed) {
      controller.abort();
      await queryClient.cancelQueries();
    }
  } finally {
    clearTimeout(timeout);
  }
  return <HydrationBoundary state={dehydrate(queryClient)}>{children}</HydrationBoundary>;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'CancelledError');
}

async function prefetchSidebar(
  queryClient: QueryClient,
  { userId, organizationId, updatedSince, preferences }: SidebarScope,
  deadlineAt: number,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return;
  const { platformFilter, projectFilter } = preferences ?? DEFAULT_SIDEBAR_PREFERENCES;
  const ctx = await createTRPCContext();
  if (signal.aborted || Date.now() >= deadlineAt) return;
  const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
  const filters = {
    organizationId,
    createdOnPlatform: createdOnPlatformForFilter(platformFilter),
    gitUrl: projectFilter.length > 0 ? projectFilter : undefined,
  };
  const foldersOptions = trpc.workspaceFolders.list.queryOptions({ organizationId });
  const listOptions = trpc.cliSessionsV2.list.queryOptions(
    sidebarListInput({ updatedSince, ...filters })
  );
  const workspacesOptions = trpc.cliSessionsV2.listWorkspaces.infiniteQueryOptions(
    sidebarWorkspaceListInput(filters),
    { getNextPageParam: lastPage => lastPage.nextCursor ?? undefined }
  );
  await Promise.all([
    queryClient.query({
      ...listOptions,
      queryKey: sidebarUserQueryKey(listOptions.queryKey, userId),
    }),
    queryClient.query({
      ...foldersOptions,
      queryKey: workspaceFoldersQueryKey(foldersOptions.queryKey, userId),
    }),
    queryClient
      .fetchInfiniteQuery({
        ...workspacesOptions,
        queryKey: sidebarUserQueryKey(workspacesOptions.queryKey, userId),
      })
      .catch(() => undefined),
  ]);
}
