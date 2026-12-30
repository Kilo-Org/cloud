import { CancelledError, QueryClient, QueryObserver } from '@tanstack/react-query';
import {
  createWorkspaceRefreshCoordinator,
  refreshWorkspaceTabQueries,
  WORKSPACE_REFRESH_DELAY_MS,
} from './workspace-refresh';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('coalesces workspace IDs and sends bounded batches after 300ms', async () => {
  const refresh = jest.fn(async (_ids: string[]) => {});
  const coordinator = createWorkspaceRefreshCoordinator(refresh, jest.fn());
  for (let index = 0; index < 401; index++) {
    coordinator.schedule(String(index));
    coordinator.schedule(String(index));
  }
  await jest.advanceTimersByTimeAsync(WORKSPACE_REFRESH_DELAY_MS - 1);
  expect(refresh).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(refresh.mock.calls.map(([ids]) => ids.length)).toEqual([200, 200, 1]);
  coordinator.dispose();
});

it('retains events received while a refresh is in progress', async () => {
  let finish: (() => void) | undefined;
  const refresh = jest.fn(async (_ids: string[]) => {
    await new Promise<void>(resolve => {
      finish = resolve;
    });
  });
  const coordinator = createWorkspaceRefreshCoordinator(refresh, jest.fn());
  coordinator.schedule('first');
  await jest.advanceTimersByTimeAsync(300);
  coordinator.schedule('second');
  finish?.();
  await jest.advanceTimersByTimeAsync(300);
  expect(refresh.mock.calls.map(([ids]) => ids)).toEqual([['first'], ['second']]);
  finish?.();
  coordinator.dispose();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function createRefreshHarness(
  queries: Array<{
    queryHash: string;
    active?: boolean;
    removed?: boolean;
    fetching?: boolean;
    fetchMore?: boolean;
    promise?: Promise<unknown>;
    cancel?: jest.Mock;
    fetch?: jest.Mock;
  }>
) {
  const cacheEntries = new Map<string, object>();
  const active = queries.map(input => {
    const query = {
      queryKey: [input.queryHash],
      queryHash: input.queryHash,
      state: {
        fetchStatus: input.fetching ? ('fetching' as const) : ('idle' as const),
        fetchMeta: input.fetchMore ? { fetchMore: true } : undefined,
      },
      promise: input.promise,
      isActive: jest.fn(() => input.active ?? true),
      cancel: input.cancel ?? jest.fn(async () => undefined),
      fetch: input.fetch ?? jest.fn(async () => undefined),
    };
    if (!input.removed) cacheEntries.set(query.queryHash, query);
    return query;
  });
  const cache = {
    findAll: jest.fn(() => active),
    get: jest.fn((queryHash: string) => cacheEntries.get(queryHash)),
  };
  const invalidateQueries = jest.fn(async () => undefined);
  const refetchQueries = jest.fn(async () => undefined);
  const queryClient = {
    getQueryCache: () => cache,
    invalidateQueries,
    refetchQueries,
  } as unknown as QueryClient;
  return { queryClient, active, cache, invalidateQueries, refetchQueries };
}

async function flushMicrotasks() {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

it('cancels and replaces a non-pagination in-flight fetch without awaiting it', async () => {
  const pending = deferred();
  const cancel = jest.fn(async () => undefined);
  const { queryClient, active } = createRefreshHarness([
    { queryHash: 'tab', fetching: true, promise: pending.promise, cancel },
  ]);
  const refresh = refreshWorkspaceTabQueries(queryClient, { queryKey: ['tabs'] });
  await flushMicrotasks();
  expect(cancel).toHaveBeenCalledWith({ revert: true });
  expect(active[0].fetch).toHaveBeenCalledTimes(1);
  pending.resolve();
  await refresh;
});

it('awaits a pending pagination fetch before refreshing the first page', async () => {
  const pending = deferred();
  const events: string[] = [];
  const cancel = jest.fn(async () => {
    events.push('cancel');
  });
  const fetch = jest.fn(async () => {
    events.push('fetch');
  });
  const promise = pending.promise.then(() => {
    events.push('pending');
  });
  const { queryClient } = createRefreshHarness([
    { queryHash: 'tab', fetching: true, fetchMore: true, promise, cancel, fetch },
  ]);
  const refresh = refreshWorkspaceTabQueries(queryClient, { queryKey: ['tabs'] });
  await flushMicrotasks();
  expect(cancel).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  pending.resolve();
  await refresh;
  expect(events).toEqual(['pending', 'fetch']);
});

it('refetches each active query directly without per-query cache scans', async () => {
  const { queryClient, active, cache, refetchQueries } = createRefreshHarness([
    { queryHash: 'tab-a' },
    { queryHash: 'tab-b' },
  ]);
  await refreshWorkspaceTabQueries(queryClient, { queryKey: ['tabs'] });
  expect(refetchQueries).not.toHaveBeenCalled();
  expect(active[0].fetch).toHaveBeenCalledTimes(1);
  expect(active[1].fetch).toHaveBeenCalledTimes(1);
  expect(cache.findAll).toHaveBeenCalledTimes(1);
});

it('skips queries that are inactive, removed from the cache, or blocked', async () => {
  const { queryClient, active } = createRefreshHarness([
    { queryHash: 'inactive', active: false },
    { queryHash: 'removed', removed: true },
  ]);
  await refreshWorkspaceTabQueries(queryClient, { queryKey: ['tabs'] });
  expect(active[0].fetch).not.toHaveBeenCalled();
  expect(active[1].fetch).not.toHaveBeenCalled();

  const blocked = createRefreshHarness([{ queryHash: 'blocked' }]);
  await refreshWorkspaceTabQueries(blocked.queryClient, { queryKey: ['tabs'] }, () => false);
  expect(blocked.active[0].fetch).not.toHaveBeenCalled();
});

it('skips a query whose refetch becomes blocked while cancellation is pending', async () => {
  let allowed = true;
  const cancel = jest.fn(async () => {
    allowed = false;
  });
  const { queryClient, active } = createRefreshHarness([
    { queryHash: 'tab', fetching: true, cancel },
  ]);
  await refreshWorkspaceTabQueries(queryClient, { queryKey: ['tabs'] }, () => allowed);
  expect(cancel).toHaveBeenCalledWith({ revert: true });
  expect(active[0].fetch).not.toHaveBeenCalled();
});

it('ignores a fetch cancelled by a superseding refresh', async () => {
  const fetch = jest.fn(async () => {
    throw new CancelledError();
  });
  const { queryClient } = createRefreshHarness([{ queryHash: 'tab', fetch }]);
  await expect(
    refreshWorkspaceTabQueries(queryClient, { queryKey: ['tabs'] })
  ).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('aggregates rejected refreshes into the workspace refresh error', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const queryFn = jest.fn(async () => {
    throw new Error('unavailable');
  });
  const observer = new QueryObserver(queryClient, {
    queryKey: ['tabs'],
    queryFn,
    initialData: [],
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await expect(refreshWorkspaceTabQueries(queryClient, { queryKey: ['tabs'] })).rejects.toThrow(
      'Workspace tab refresh failed'
    );
    expect(queryFn).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
    queryClient.clear();
  }
});

it('cancels pending work on disposal and reports failures', async () => {
  const error = new Error('Unavailable');
  const onError = jest.fn();
  const refresh = jest.fn(async () => {
    throw error;
  });
  const coordinator = createWorkspaceRefreshCoordinator(refresh, onError);
  coordinator.schedule('first');
  await jest.advanceTimersByTimeAsync(300);
  expect(onError).toHaveBeenCalledWith(error, ['first']);
  coordinator.schedule('cancelled');
  coordinator.dispose();
  await jest.advanceTimersByTimeAsync(300);
  expect(refresh).toHaveBeenCalledTimes(1);
});
