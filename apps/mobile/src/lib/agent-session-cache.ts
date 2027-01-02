import { type QueryClient } from '@tanstack/react-query';

import { reconcileFirstPage, type ReconcileQueryClient } from '@/lib/query/infinite-retention';

type PathFilter = {
  pathFilter: () => { queryKey: readonly unknown[] };
};

type AgentSessionTrpcQueries = {
  cliSessionsV2: { list: PathFilter; search: PathFilter; recentRepositories: PathFilter };
  activeSessions: { list: PathFilter };
};

async function settleInBackground(refresh: Promise<void>): Promise<void> {
  try {
    await refresh;
  } catch {
    // Cache refreshes are ancillary; a failed refetch must not surface as an
    // unhandled rejection or block callers that already navigated.
  }
}

export type AgentSessionInvalidationScope = 'full' | 'search';

export async function invalidateAgentSessionQueries(
  queryClient: ReconcileQueryClient,
  trpc: AgentSessionTrpcQueries,
  options: { scope?: AgentSessionInvalidationScope } = {}
): Promise<void> {
  const searchOnly = options.scope === 'search';
  // Delete and create run the full refresh: trim the stored list to page one
  // (dropping later pages) and refetch that page. Rename is title-only, so its
  // optimistically patched list and active tray stay as they are and only
  // unpatched search results reconcile. Every refresh is background work:
  // callers on the session create path need the queries marked stale
  // immediately, not the refetches to finish before navigation.
  if (!searchOnly) {
    void settleInBackground(
      reconcileFirstPage(queryClient, trpc.cliSessionsV2.list.pathFilter().queryKey)
    );
  }
  void settleInBackground(
    reconcileFirstPage(queryClient, trpc.cliSessionsV2.search.pathFilter().queryKey)
  );
  if (!searchOnly) {
    void settleInBackground(
      queryClient.invalidateQueries(trpc.cliSessionsV2.recentRepositories.pathFilter())
    );
    void settleInBackground(queryClient.invalidateQueries(trpc.activeSessions.list.pathFilter()));
  }
  // The returned promise settles on the next microtask without waiting on any
  // of the background refreshes dispatched above.
  await Promise.resolve();
}

/**
 * How long a prefetched transcript stays fresh. The preview query shares this
 * value, so reopening a card paints from the react-query cache instead of
 * refetching.
 */
export const SESSION_TRANSCRIPT_STALE_TIME_MS = 60_000;

/**
 * Warm the transcript cache for a session without rendering it. Used when the
 * long-press gesture starts, so the preview opens from cache rather than
 * fetching on the critical path.
 */
export async function prefetchSessionTranscript(
  queryClient: Pick<QueryClient, 'query'>,
  options: { queryKey: readonly unknown[] }
): Promise<void> {
  await queryClient
    .query({
      ...options,
      staleTime: SESSION_TRANSCRIPT_STALE_TIME_MS,
    })
    .catch(() => undefined);
}
