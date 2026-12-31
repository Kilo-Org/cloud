import {
  InfiniteQueryObserver,
  notifyManager,
  onlineManager,
  QueryClient,
  QueryObserver,
} from '@tanstack/react-query';
import {
  createWorkspaceRefreshCoordinator,
  refreshWorkspaceTabQueries,
  WORKSPACE_REFRESH_DELAY_MS,
} from './workspace-refresh';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const getPagesOption = (queryClient: QueryClient, queryKey: unknown[]) =>
  (queryClient.getQueryCache().find({ queryKey })?.options as { pages?: number } | undefined)
    ?.pages;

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

it('captures active queries before synchronous invalidation notifications run', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'snapshot'];
  const activeKey = [...queryKey, 'active'];
  const deactivatedKey = [...queryKey, 'deactivated'];
  const deactivatedPending = Promise.withResolvers<{ value: string }>();
  const activePending = Promise.withResolvers<{ value: string }>();
  const deactivatedFn = jest
    .fn<Promise<{ value: string }>, []>()
    .mockImplementationOnce(() => deactivatedPending.promise);
  const activeFn = jest.fn(() => activePending.promise);
  queryClient.setQueryData(activeKey, { value: 'stale' });
  const deactivatedObserver = new QueryObserver(queryClient, {
    queryKey: deactivatedKey,
    queryFn: deactivatedFn,
  });
  const unsubscribeDeactivated = deactivatedObserver.subscribe(() => undefined);
  const activeObserver = new QueryObserver(queryClient, {
    queryKey: activeKey,
    queryFn: activeFn,
  });
  const unsubscribeActive = activeObserver.subscribe(() => undefined);
  const originalScheduler = (callback: () => void) => setTimeout(callback, 0);
  notifyManager.setScheduler(callback => callback());
  const unsubscribeCache = queryClient.getQueryCache().subscribe(event => {
    if (
      event.type === 'updated' &&
      event.action.type === 'invalidate' &&
      event.query.queryKey === activeKey
    ) {
      unsubscribeDeactivated();
      deactivatedObserver.destroy();
    }
  });
  try {
    for (let attempt = 0; attempt < 20 && deactivatedFn.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(deactivatedFn).toHaveBeenCalledTimes(1);

    const flush = async () => {
      for (let tick = 0; tick < 50; tick++) await Promise.resolve();
    };

    let settled = false;
    const refresh = refreshWorkspaceTabQueries(queryClient, { queryKey }).then(() => {
      settled = true;
    });
    for (let attempt = 0; attempt < 20 && activeFn.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(activeFn).toHaveBeenCalledTimes(1);
    activePending.resolve({ value: 'fresh' });
    await flush();
    expect(queryClient.getQueryData(activeKey)).toEqual({ value: 'fresh' });
    expect(settled).toBe(false);

    deactivatedPending.resolve({ value: 'fresh' });
    await refresh;
    expect(settled).toBe(true);
    expect(deactivatedFn).toHaveBeenCalledTimes(1);
    expect(activeFn).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribeCache();
    notifyManager.setScheduler(originalScheduler);
    unsubscribeActive();
    activeObserver.destroy();
    unsubscribeDeactivated();
    deactivatedObserver.destroy();
    queryClient.clear();
  }
});

it('invalidates all matched queries inside a single notification batch', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(['workspaceChats', 'one'], { value: 1 });
  queryClient.setQueryData(['workspaceChats', 'two'], { value: 2 });
  const queries = queryClient.getQueryCache().findAll({ queryKey: ['workspaceChats'] });
  const invalidateSpies = queries.map(query => jest.spyOn(query, 'invalidate'));

  const originalBatch = notifyManager.batch.bind(notifyManager);
  let depth = 0;
  let outerBatchCalls = 0;
  const batchSpy = jest.spyOn(notifyManager, 'batch').mockImplementation(callback => {
    if (depth === 0) outerBatchCalls++;
    depth++;
    try {
      return originalBatch(callback);
    } finally {
      depth--;
    }
  });

  try {
    await refreshWorkspaceTabQueries(queryClient, { queryKey: ['workspaceChats'] });
    expect(invalidateSpies.map(spy => spy.mock.calls.length)).toEqual([1, 1]);
    expect(outerBatchCalls).toBe(1);
  } finally {
    batchSpy.mockRestore();
    invalidateSpies.forEach(spy => spy.mockRestore());
    queryClient.clear();
  }
});

it('refreshes only the first page of an active infinite query and resets pagination', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'infinite'];
  const queryFn = jest.fn(async ({ pageParam }: { pageParam: unknown }) => ({
    page: pageParam ?? 'first',
    nextCursor: pageParam === null ? 'next' : null,
  }));
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn,
    initialData: {
      pages: [
        { page: 'first', nextCursor: 'next' },
        { page: 'second', nextCursor: 'later' },
        { page: 'third', nextCursor: null },
      ],
      pageParams: [null, 'next', 'later'],
    },
    initialPageParam: null as string | null,
    getNextPageParam: page => page.nextCursor,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await refreshWorkspaceTabQueries(queryClient, { queryKey });
    expect(queryFn.mock.calls.map(([context]) => context.pageParam)).toEqual([null]);
    expect(queryClient.getQueryData(queryKey)).toEqual({
      pages: [{ page: 'first', nextCursor: 'next' }],
      pageParams: [null],
    });
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('keeps first-page options through retries and restores them after settling', async () => {
  jest.useRealTimers();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: 1, retryDelay: 0, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'retrying-refresh'];
  const retryOptions: Array<{ pages?: number }> = [];
  const queryFn = jest
    .fn<Promise<{ page: string; nextCursor: string | null }>, [{ pageParam: unknown }]>()
    .mockRejectedValueOnce(new Error('Transient'))
    .mockImplementation(async ({ pageParam }: { pageParam: unknown }) => {
      retryOptions.push(
        queryClient.getQueryCache().find({ queryKey })?.options as { pages?: number }
      );
      return {
        page: String(pageParam ?? 'first'),
        nextCursor: null,
      };
    });
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn,
    initialData: {
      pages: [
        { page: 'first', nextCursor: 'next' },
        { page: 'second', nextCursor: null },
      ],
      pageParams: [null, 'next'],
    },
    initialPageParam: null as string | null,
    getNextPageParam: page => page.nextCursor,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await refreshWorkspaceTabQueries(queryClient, { queryKey });
    expect(queryFn.mock.calls.map(([context]) => context.pageParam)).toEqual([null, null]);
    expect(retryOptions.map(options => options.pages)).toEqual([1]);
    expect(queryClient.getQueryData(queryKey)).toEqual({
      pages: [{ page: 'first', nextCursor: null }],
      pageParams: [null],
    });
    expect(getPagesOption(queryClient, queryKey)).toBeUndefined();
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('keeps first-page options while a paused fetch resumes and overlapping refreshes settle', async () => {
  jest.useRealTimers();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'paused-refresh'];
  type Page = { page: string; nextCursor: string | null };
  const optionsSeen: Array<number | undefined> = [];
  const queryFn = jest.fn(async ({ pageParam }: { pageParam: unknown }): Promise<Page> => {
    optionsSeen.push(getPagesOption(queryClient, queryKey));
    return { page: pageParam === null ? 'first' : String(pageParam), nextCursor: null };
  });
  const initialData: { pages: Page[]; pageParams: Array<string | null> } = {
    pages: [
      { page: 'first', nextCursor: 'next' },
      { page: 'second', nextCursor: null },
    ],
    pageParams: [null, 'next'],
  };
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn,
    initialData,
    initialPageParam: null as string | null,
    getNextPageParam: page => page.nextCursor,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  queryClient.mount();
  onlineManager.setOnline(false);
  try {
    await Promise.all([
      refreshWorkspaceTabQueries(queryClient, { queryKey }),
      refreshWorkspaceTabQueries(queryClient, { queryKey }),
    ]);
    expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('paused');
    expect(getPagesOption(queryClient, queryKey)).toBe(1);
    expect(queryClient.getQueryData(queryKey)).toEqual(initialData);

    onlineManager.setOnline(true);
    for (let attempt = 0; attempt < 20 && optionsSeen.length === 0; attempt++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise(resolve => setImmediate(resolve));
      if (getPagesOption(queryClient, queryKey) === undefined) break;
    }

    expect(optionsSeen).toEqual([1]);
    expect(getPagesOption(queryClient, queryKey)).toBeUndefined();
    expect(queryClient.getQueryData(queryKey)).toEqual({
      pages: [{ page: 'first', nextCursor: null }],
      pageParams: [null],
    });
  } finally {
    onlineManager.setOnline(true);
    queryClient.unmount();
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('restores first-page options when a paused infinite refetch rejects on resume', async () => {
  jest.useRealTimers();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'paused-infinite-rejection'];
  type Page = { page: string; nextCursor: string | null };
  const initialData: { pages: Page[]; pageParams: Array<string | null> } = {
    pages: [
      { page: 'first', nextCursor: 'next' },
      { page: 'second', nextCursor: null },
    ],
    pageParams: [null, 'next'],
  };
  const queryFn = jest.fn(async ({ pageParam }: { pageParam: unknown }): Promise<Page> => {
    throw new Error(`Offline:${String(pageParam)}`);
  });
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn,
    initialData,
    initialPageParam: null as string | null,
    getNextPageParam: page => page.nextCursor,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  queryClient.mount();
  onlineManager.setOnline(false);
  try {
    await refreshWorkspaceTabQueries(queryClient, { queryKey });
    expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('paused');
    expect(getPagesOption(queryClient, queryKey)).toBe(1);

    process.on('unhandledRejection', onUnhandled);
    try {
      onlineManager.setOnline(true);
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise(resolve => setImmediate(resolve));
        if (getPagesOption(queryClient, queryKey) === undefined) break;
      }
      expect(queryFn).toHaveBeenCalledTimes(1);
      expect(queryFn.mock.calls[0]?.[0].pageParam).toBeNull();
      expect(getPagesOption(queryClient, queryKey)).toBeUndefined();
      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        status: 'error',
        error: new Error('Offline:null'),
        fetchStatus: 'idle',
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    onlineManager.setOnline(true);
    queryClient.unmount();
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('absorbs a paused non-infinite refetch rejection when it resumes', async () => {
  jest.useRealTimers();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceSummaries', 'paused-rejection'];
  queryClient.setQueryData(queryKey, { value: 'stale' });
  const queryFn = jest.fn(async () => {
    throw new Error('Offline');
  });
  const observer = new QueryObserver(queryClient, { queryKey, queryFn });
  const unsubscribe = observer.subscribe(() => undefined);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  queryClient.mount();
  onlineManager.setOnline(false);
  try {
    await refreshWorkspaceTabQueries(queryClient, { queryKey });
    expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('paused');

    process.on('unhandledRejection', onUnhandled);
    try {
      onlineManager.setOnline(true);
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      expect(queryClient.getQueryState(queryKey)?.status).toBe('error');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    onlineManager.setOnline(true);
    queryClient.unmount();
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('restores truncated pages when the first-page refetch fails', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'failing-refresh'];
  const initialData = {
    pages: [
      { page: 'first', nextCursor: 'next' },
      { page: 'second', nextCursor: 'later' },
      { page: 'third', nextCursor: null },
    ],
    pageParams: [null, 'next', 'later'],
  };
  const queryFn = jest.fn(async () => {
    throw new Error('Offline');
  });
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn,
    initialData,
    initialPageParam: null as string | null,
    getNextPageParam: (page: { nextCursor: string | null }) => page.nextCursor,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    const priorState = queryClient.getQueryState(queryKey);
    expect(priorState).toBeDefined();
    jest.advanceTimersByTime(5_000);
    await expect(refreshWorkspaceTabQueries(queryClient, { queryKey })).rejects.toThrow(
      'Workspace tab refresh failed'
    );
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(queryKey)).toEqual(initialData);
    const restoredState = queryClient.getQueryState(queryKey);
    expect(restoredState).toMatchObject({
      status: 'error',
      error: new Error('Offline'),
      dataUpdatedAt: priorState?.dataUpdatedAt,
      dataUpdateCount: priorState?.dataUpdateCount,
      isInvalidated: true,
    });
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('preserves concurrent cache updates when the first-page refetch fails', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'concurrent-update'];
  const pending = Promise.withResolvers<never>();
  const queryFn = jest.fn(() => pending.promise);
  const initialData = {
    pages: [
      { page: 'first', nextCursor: 'next' },
      { page: 'second', nextCursor: null },
    ],
    pageParams: [null, 'next'],
  };
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn,
    initialData,
    initialPageParam: null as string | null,
    getNextPageParam: (page: { nextCursor: string | null }) => page.nextCursor,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    const refresh = refreshWorkspaceTabQueries(queryClient, { queryKey });
    for (let attempt = 0; attempt < 20 && queryFn.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(queryKey)).toEqual(initialData);
    const updatedData = {
      pages: [
        { page: 'updated-first', nextCursor: 'next' },
        { page: 'updated-second', nextCursor: null },
      ],
      pageParams: [null, 'next'],
    };
    queryClient.setQueryData(queryKey, updatedData);
    pending.reject(new Error('Offline'));
    await expect(refresh).rejects.toThrow('Workspace tab refresh failed');
    expect(queryClient.getQueryData(queryKey)).toEqual(updatedData);
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('keeps all loaded pages cached while an overlapping failed retry is pending', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'overlapping-refresh'];
  const initialData = {
    pages: [
      { page: 'first', nextCursor: 'next' },
      { page: 'second', nextCursor: null },
    ],
    pageParams: [null, 'next'],
  };
  const firstAttempt = Promise.withResolvers<never>();
  const secondAttempt = Promise.withResolvers<never>();
  const queryFn = jest
    .fn<Promise<never>, [{ pageParam: unknown }]>()
    .mockImplementationOnce(() => firstAttempt.promise)
    .mockImplementationOnce(() => secondAttempt.promise);
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn,
    initialData,
    initialPageParam: null as string | null,
    getNextPageParam: (page: { nextCursor: string | null }) => page.nextCursor,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    const firstRefresh = refreshWorkspaceTabQueries(queryClient, { queryKey });
    for (let attempt = 0; attempt < 20 && queryFn.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    firstAttempt.reject(new Error('Offline'));
    await expect(firstRefresh).rejects.toThrow('Workspace tab refresh failed');
    expect(queryClient.getQueryData(queryKey)).toEqual(initialData);

    const secondRefresh = refreshWorkspaceTabQueries(queryClient, { queryKey });
    for (let attempt = 0; attempt < 20 && queryFn.mock.calls.length < 2; attempt++) {
      await Promise.resolve();
    }
    expect(queryClient.getQueryData(queryKey)).toEqual(initialData);
    secondAttempt.reject(new Error('Offline'));
    await expect(secondRefresh).rejects.toThrow('Workspace tab refresh failed');
    expect(queryClient.getQueryData(queryKey)).toEqual(initialData);
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('keeps exact refetch for non-infinite queries and leaves inactive queries unrefetched', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceSummaries'];
  const activeKey = [...queryKey, 'active'];
  const inactiveKey = [...queryKey, 'inactive'];
  const activeFn = jest.fn(async () => ({ value: 'fresh' }));
  const inactiveFn = jest.fn(async () => ({ value: 'inactive' }));
  queryClient.setQueryData(activeKey, { value: 'stale' });
  const observer = new QueryObserver(queryClient, {
    queryKey: activeKey,
    queryFn: activeFn,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await queryClient.fetchQuery({
      queryKey: inactiveKey,
      queryFn: inactiveFn,
    });
    inactiveFn.mockClear();

    await refreshWorkspaceTabQueries(queryClient, { queryKey });

    expect(activeFn).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(activeKey)).toEqual({ value: 'fresh' });
    expect(inactiveFn).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(inactiveKey)).toEqual({ value: 'inactive' });
    expect(queryClient.getQueryState(inactiveKey)?.isInvalidated).toBe(true);
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('does not trim or refetch an infinite query that becomes inactive while a fetch is pending', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceChats', 'deactivated'];
  type Page = { page: string; nextCursor: string | null };
  const firstPage: Page = { page: 'first', nextCursor: 'next' };
  const nextPage: Page = { page: 'second', nextCursor: null };
  const pendingNext = Promise.withResolvers<Page>();
  const queryFn = jest
    .fn<Promise<Page>, [{ pageParam: unknown }]>()
    .mockImplementationOnce(() => pendingNext.promise)
    .mockResolvedValue(nextPage);
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn,
    initialData: { pages: [firstPage], pageParams: [null] },
    initialPageParam: null as string | null,
    getNextPageParam: page => page.nextCursor,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    const pagination = observer.fetchNextPage();
    const refresh = refreshWorkspaceTabQueries(queryClient, { queryKey });
    await Promise.resolve();
    unsubscribe();
    observer.destroy();
    pendingNext.resolve(nextPage);
    await pagination;
    await refresh;

    expect(queryFn.mock.calls.map(([context]) => context.pageParam)).toEqual(['next']);
    expect(queryClient.getQueryData(queryKey)).toEqual({
      pages: [firstPage, nextPage],
      pageParams: [null, 'next'],
    });
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('waits for a non-pagination fetch that is already in flight before refetching', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ['workspaceSummaries', 'in-flight'];
  const pending = Promise.withResolvers<{ value: string }>();
  const queryFn = jest
    .fn<Promise<{ value: string }>, []>()
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValue({ value: 'fresh' });
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    for (let attempt = 0; attempt < 20 && queryFn.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(queryFn).toHaveBeenCalledTimes(1);

    const refresh = refreshWorkspaceTabQueries(queryClient, { queryKey });
    for (let attempt = 0; attempt < 5; attempt++) await Promise.resolve();
    expect(queryFn).toHaveBeenCalledTimes(1);
    pending.resolve({ value: 'stale' });
    await refresh;

    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(queryKey)).toEqual({ value: 'fresh' });
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});

it('evaluates the filter predicate once per cached query', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const activeKey = ['workspaceSummaries', 'active'];
  const inactiveKey = ['workspaceSummaries', 'inactive'];
  const unrelatedKey = ['otherSummaries'];
  queryClient.setQueryData(inactiveKey, { value: 'inactive' });
  queryClient.setQueryData(unrelatedKey, { value: 'unrelated' });
  const activeFn = jest.fn(async () => ({ value: 'fresh' }));
  const observer = new QueryObserver(queryClient, {
    queryKey: activeKey,
    queryFn: activeFn,
    initialData: { value: 'stale' },
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    const predicate = jest.fn(
      (query: { queryKey: readonly unknown[] }) => query.queryKey[0] === 'workspaceSummaries'
    );
    await refreshWorkspaceTabQueries(queryClient, { predicate });

    expect(predicate).toHaveBeenCalledTimes(3);
    expect(activeFn).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(activeKey)).toEqual({ value: 'fresh' });
    expect(queryClient.getQueryState(inactiveKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
  } finally {
    unsubscribe();
    observer.destroy();
    queryClient.clear();
  }
});
