import type { QueryClient, QueryFilters, QueryKey } from '@tanstack/react-query';

export const WORKSPACE_REFRESH_DELAY_MS = 300;
export const WORKSPACE_REFRESH_BATCH_SIZE = 200;
export const WORKSPACE_REFRESH_TIMEOUT_MS = 30_000;

function trimInfiniteQueryToFirstPage(
  queryClient: QueryClient,
  queryKey: QueryKey,
  data: unknown
): void {
  if (!data || typeof data !== 'object') return;
  const infinite = data as { pages?: unknown; pageParams?: unknown };
  if (!Array.isArray(infinite.pages) || !Array.isArray(infinite.pageParams)) return;
  if (infinite.pages.length <= 1 && infinite.pageParams.length <= 1) return;
  queryClient.setQueryData(queryKey, {
    ...infinite,
    pages: infinite.pages.slice(0, 1),
    pageParams: infinite.pageParams.slice(0, 1),
  });
}

export async function refreshWorkspaceTabQueries(
  queryClient: QueryClient,
  filter: QueryFilters,
  canRefetch = () => true
) {
  const cache = queryClient.getQueryCache();
  const active = cache.findAll({ ...filter, type: 'active' });
  await queryClient.invalidateQueries({ ...filter, refetchType: 'none' });
  const results = await Promise.allSettled(
    active.map(async query => {
      const pending = query.state.fetchStatus === 'fetching' ? query.promise : undefined;
      // Preserve a pending next page, but do not let its older response absorb this refresh.
      if (pending) await Promise.allSettled([pending]);
      if (!canRefetch() || cache.get(query.queryHash) !== query || !query.isActive()) return;
      trimInfiniteQueryToFirstPage(queryClient, query.queryKey, query.state.data);
      await queryClient.refetchQueries(
        { queryKey: query.queryKey, exact: true, type: 'active' },
        { cancelRefetch: false, throwOnError: true }
      );
    })
  );
  if (results.some(result => result.status === 'rejected')) {
    throw new Error('Workspace tab refresh failed');
  }
}

export function createWorkspaceRefreshCoordinator(
  refresh: (worktreeIds: string[]) => Promise<void>,
  onError: (error: unknown, worktreeIds: string[]) => void
) {
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let refreshing = false;

  const scheduleFlush = () => {
    if (disposed || refreshing || timer || pending.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, WORKSPACE_REFRESH_DELAY_MS);
  };
  const flush = async () => {
    if (disposed || refreshing) return;
    refreshing = true;
    const ids = [...pending];
    pending.clear();
    try {
      for (let start = 0; start < ids.length && !disposed; start += WORKSPACE_REFRESH_BATCH_SIZE) {
        const batch = ids.slice(start, start + WORKSPACE_REFRESH_BATCH_SIZE);
        try {
          await refresh(batch);
        } catch (error) {
          if (!disposed) onError(error, batch);
        }
      }
    } finally {
      refreshing = false;
      scheduleFlush();
    }
  };
  return {
    schedule(worktreeId: string) {
      if (disposed) return;
      pending.add(worktreeId);
      scheduleFlush();
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      pending.clear();
    },
  };
}
