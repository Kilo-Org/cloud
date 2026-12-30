import { InfiniteQueryObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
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
