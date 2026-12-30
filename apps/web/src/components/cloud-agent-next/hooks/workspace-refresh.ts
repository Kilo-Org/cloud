import { isCancelledError, type QueryClient, type QueryFilters } from '@tanstack/react-query';

export const WORKSPACE_REFRESH_DELAY_MS = 300;
export const WORKSPACE_REFRESH_BATCH_SIZE = 200;
export const WORKSPACE_REFRESH_TIMEOUT_MS = 30_000;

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
      const isCurrent = () => query.isActive() && cache.get(query.queryHash) === query;
      if (!isCurrent() || !canRefetch()) return;
      if (query.state.fetchStatus === 'fetching') {
        if (query.state.fetchMeta?.fetchMore) {
          // Preserve a pending next page, but do not let its older response absorb this refresh.
          await Promise.allSettled([query.promise]);
          if (!isCurrent() || !canRefetch()) return;
        } else {
          // A stale non-pagination fetch must not delay the fresh first-page request.
          await query.cancel({ revert: true });
          if (!isCurrent() || !canRefetch()) return;
        }
      }
      try {
        await query.fetch(undefined, { cancelRefetch: false });
      } catch (error) {
        // A concurrent refresh can cancel this fetch; the replacing refresh covers it.
        if (!isCancelledError(error)) throw error;
      }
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
