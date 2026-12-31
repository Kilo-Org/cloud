import { notifyManager, type QueryClient, type QueryFilters } from '@tanstack/react-query';

export const WORKSPACE_REFRESH_DELAY_MS = 300;
export const WORKSPACE_REFRESH_BATCH_SIZE = 200;
export const WORKSPACE_REFRESH_TIMEOUT_MS = 30_000;

export async function refreshWorkspaceTabQueries(
  queryClient: QueryClient,
  filter: QueryFilters,
  canRefetch = () => true
) {
  const cache = queryClient.getQueryCache();
  const matched = cache.findAll(filter);
  const active = matched.filter(query => query.isActive());
  notifyManager.batch(() => {
    for (const query of matched) query.invalidate();
  });
  const results = await Promise.allSettled(
    active.map(async query => {
      const pending = query.state.fetchStatus === 'fetching' ? query.promise : undefined;
      // Preserve a pending next page and do not let an older in-flight response absorb this refresh.
      if (pending) await Promise.allSettled([pending]);
      if (
        !canRefetch() ||
        cache.get(query.queryHash) !== query ||
        !query.isActive() ||
        query.isDisabled() ||
        query.isStatic()
      ) {
        return;
      }
      const fetchOptions = { cancelRefetch: false };
      let promise: Promise<unknown>;
      let restoreOptions: (() => void) | undefined;
      if (query.queryType === 'infinite') {
        // Refetch only the first page so later pages are dropped after success, not before.
        const previousOptions = query.options;
        const firstPageOptions = { ...previousOptions, pages: 1 } as typeof previousOptions;
        promise = query.fetch(firstPageOptions, fetchOptions);
        // `fetch` only applies the new options when it starts the fetch; overlapping calls reuse
        // the in-flight fetch and must not restore or overwrite its options.
        const appliedOptions = query.options;
        if (appliedOptions !== previousOptions) {
          // Keep first-page options through retries and paused resumes, which re-read query.options.
          // Restore only if no newer options replaced ours while the fetch was pending or paused.
          restoreOptions = () => {
            if (query.options === appliedOptions) query.setOptions(previousOptions);
          };
        }
      } else {
        promise = query.fetch(undefined, fetchOptions);
      }
      if (query.state.fetchStatus === 'paused') {
        void promise.then(
          () => restoreOptions?.(),
          () => restoreOptions?.()
        );
        return;
      }
      try {
        await promise;
      } finally {
        restoreOptions?.();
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
