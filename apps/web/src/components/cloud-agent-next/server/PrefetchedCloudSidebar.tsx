import 'server-only';
import type { ReactNode } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { rootRouter } from '@/routers/root-router';
import {
  bindSidebarPrefetchAccessScope,
  createSidebarPrefetchAccessScope,
  type SidebarPrefetchAccessScope,
} from '@/routers/sidebar-prefetch-access';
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
  /** Request auth already resolved by the layout; ignored when a context requires UTS. */
  resolvedAuth?: GetAuthResponse;
};

/**
 * Prefetches what the Cloud Agent sidebar reads first, under the client's own
 * keys, so it renders its rows during SSR instead of a loading skeleton.
 */
export async function PrefetchedCloudSidebar({
  children,
  ...scope
}: SidebarScope & {
  /**
   * Optional subtree to hydrate. A layout can also render this component as a
   * sibling of the sidebar shell, where the shared query client receives the
   * streamed state without remounting the shell.
   */
  children?: ReactNode;
}) {
  // Never schedule GC timers on this per-request client: they would retain query
  // options and `queryFn` closures that capture the request auth after the response.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const controller = new AbortController();
  const deadlineAt = Date.now() + SIDEBAR_PREFETCH_TIMEOUT_MS;
  const accessScope = createSidebarPrefetchAccessScope(deadlineAt);
  const prefetch = prefetchSidebar(
    queryClient,
    scope,
    deadlineAt,
    controller.signal,
    accessScope
  ).catch((error: unknown) => {
    if (controller.signal.aborted || isCancelledError(error) || isAbortError(error)) return;
    // The client fetches whatever is missing; still report real server failures.
    Sentry.captureException(error);
  });
  const cutoff = Promise.withResolvers<'cutoff'>();
  const timeout = setTimeout(() => {
    controller.abort();
    accessScope.invalidate();
    cutoff.resolve('cutoff');
  }, SIDEBAR_PREFETCH_TIMEOUT_MS);
  const outcome = await Promise.race([prefetch, cutoff.promise]);
  clearTimeout(timeout);
  accessScope.invalidate();
  if (outcome === 'cutoff') {
    controller.abort();
    await queryClient.cancelQueries();
  }
  return <HydrationBoundary state={dehydrate(queryClient)}>{children}</HydrationBoundary>;
}

function isAbortError(error: unknown): boolean {
  return (error instanceof Error || error instanceof DOMException) && error.name === 'AbortError';
}

async function prefetchSidebar(
  queryClient: QueryClient,
  { userId, organizationId, updatedSince, preferences, resolvedAuth }: SidebarScope,
  deadlineAt: number,
  signal: AbortSignal,
  accessScope: SidebarPrefetchAccessScope
): Promise<void> {
  const { platformFilter, projectFilter } = preferences ?? DEFAULT_SIDEBAR_PREFERENCES;
  const ctx = await createTRPCContext(resolvedAuth === undefined ? undefined : { resolvedAuth });
  if (signal.aborted || Date.now() >= deadlineAt) {
    accessScope.invalidate();
    return;
  }
  bindSidebarPrefetchAccessScope(ctx, accessScope);
  const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
  const filters = {
    organizationId,
    createdOnPlatform: createdOnPlatformForFilter(platformFilter),
    gitUrl: projectFilter.length > 0 ? projectFilter : undefined,
  };
  const prefetchOptions = { trpc: { abortOnUnmount: true } };
  const foldersOptions = trpc.workspaceFolders.list.queryOptions(
    { organizationId },
    prefetchOptions
  );
  const listOptions = trpc.cliSessionsV2.list.queryOptions(
    sidebarListInput({ updatedSince, ...filters }),
    prefetchOptions
  );
  const workspacesOptions = trpc.cliSessionsV2.listWorkspaces.infiniteQueryOptions(
    sidebarWorkspaceListInput(filters),
    {
      getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
      trpc: { abortOnUnmount: true },
    }
  );
  try {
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
  } catch (error) {
    // A failed query must not leave its siblings running and holding the request
    // context after the component dehydrates and returns.
    await queryClient.cancelQueries();
    throw error;
  } finally {
    accessScope.invalidate();
  }
}
