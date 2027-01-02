/* eslint-disable max-lines -- retention helpers and page-one reconcile behaviors share one observer harness. */
import { InfiniteQueryObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import {
  getNextRetainedPageParam,
  hasInFlightFirstPageFetch,
  hasRetentionBudget,
  INFINITE_QUERY_MAX_PAGES,
  isReconcilableInfiniteQuery,
  reconcileFirstPage,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';

type Item = {
  id: string;
  title: string;
};

type Page = {
  items: Item[];
};

const page = (items: Item[]): Page => ({ items });

describe('withInfiniteRetention', () => {
  it('merges the default maxPages into the options', () => {
    const options = { staleTime: 1000, queryKey: ['sessions'] };
    const result = withInfiniteRetention(options);

    expect(result.maxPages).toBe(INFINITE_QUERY_MAX_PAGES);
    expect(result.staleTime).toBe(1000);
    expect(result.queryKey).toEqual(['sessions']);
  });

  it('uses the explicit maxPages when provided', () => {
    const result = withInfiniteRetention({ staleTime: 1000 }, 10);

    expect(result.maxPages).toBe(10);
  });
});

describe('hasRetentionBudget', () => {
  it('allows a page while the retained count is below the bound', () => {
    expect(hasRetentionBudget(0, 5)).toBe(true);
    expect(hasRetentionBudget(4, 5)).toBe(true);
  });

  it('refuses a page at or past the bound', () => {
    expect(hasRetentionBudget(5, 5)).toBe(false);
    expect(hasRetentionBudget(6, 5)).toBe(false);
  });

  it('defaults to the shared retention constant', () => {
    expect(hasRetentionBudget(INFINITE_QUERY_MAX_PAGES - 1)).toBe(true);
    expect(hasRetentionBudget(INFINITE_QUERY_MAX_PAGES)).toBe(false);
  });
});

describe('getNextRetainedPageParam', () => {
  const firstPage = { hasMore: true, nextCursor: 'cursor-1' };
  const pages = (count: number) => Array.from({ length: count }, () => firstPage);

  it('returns the next cursor while the server reports more within budget', () => {
    expect(getNextRetainedPageParam(firstPage, [])).toBe('cursor-1');
    expect(getNextRetainedPageParam(firstPage, pages(INFINITE_QUERY_MAX_PAGES - 1))).toBe(
      'cursor-1'
    );
  });

  it('stops at the last page or when the server has no cursor', () => {
    expect(
      getNextRetainedPageParam({ hasMore: false, nextCursor: 'cursor-1' }, [])
    ).toBeUndefined();
    expect(getNextRetainedPageParam({ hasMore: true, nextCursor: null }, [])).toBeUndefined();
  });

  it('stops forward paging at the retention bound instead of evicting the newest page', () => {
    expect(getNextRetainedPageParam(firstPage, pages(INFINITE_QUERY_MAX_PAGES))).toBeUndefined();
    expect(getNextRetainedPageParam(firstPage, pages(1), 2)).toBe('cursor-1');
    expect(getNextRetainedPageParam(firstPage, pages(2), 2)).toBeUndefined();
  });
});

describe('stoppedAtRetentionBound', () => {
  it('is false before any page has loaded', () => {
    expect(stoppedAtRetentionBound(0, false)).toBe(false);
  });

  it('is false while the list still has budget left', () => {
    expect(stoppedAtRetentionBound(4, true, 5)).toBe(false);
    expect(stoppedAtRetentionBound(4, false, 5)).toBe(false);
  });

  it('is true at the bound when the server still reports more', () => {
    expect(stoppedAtRetentionBound(5, true, 5)).toBe(true);
  });

  it('is false at the bound when the server reports the end', () => {
    expect(stoppedAtRetentionBound(5, false, 5)).toBe(false);
  });

  it('honours a custom maxPages', () => {
    expect(stoppedAtRetentionBound(2, true, 2)).toBe(true);
    expect(stoppedAtRetentionBound(1, true, 2)).toBe(false);
    expect(stoppedAtRetentionBound(2, false, 2)).toBe(false);
  });
});

describe('reconcileFirstPage', () => {
  const prefix = ['trpc', 'cliSessionsV2', 'list'];
  const fullKey = [...prefix, { input: { organizationId: 'org-1' } }];

  it('keeps the retained pages while page one refetches, then replaces them with page one', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // A holder rather than a captured `let`: the recipe assigns `release` from
    // inside the query function, and only a property read is re-checked there.
    const gate: { release?: () => void } = {};
    let hold = false;
    const calls: number[] = [];
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      if (hold) {
        await new Promise<void>(resolve => {
          gate.release = resolve;
        });
      }
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    const retained = queryClient.getQueryCache().find({ queryKey: fullKey, exact: true });
    expect(retained && hasInFlightFirstPageFetch(retained)).toBe(false);

    calls.length = 0;
    hold = true;
    const reconcile = reconcileFirstPage(queryClient, prefix);
    await vi.waitFor(() => {
      expect(gate.release).toBeTypeOf('function');
    });

    // The reader's rows are still on screen while page one is in flight.
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    expect(queryClient.getQueryState(fullKey)?.fetchStatus).toBe('fetching');
    expect(retained && hasInFlightFirstPageFetch(retained)).toBe(true);

    gate.release?.();
    await reconcile;
    expect(retained && hasInFlightFirstPageFetch(retained)).toBe(false);

    // One request, from page one, replacing the pages only when it arrives.
    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [page([{ id: 'p0', title: 'p0' }])],
      pageParams: [0],
    });

    unsubscribe();
  });

  it('does not mark a joined multi-page refetch as a page-one fetch', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const releases: (() => void)[] = [];
    let hold = false;
    const calls: number[] = [];
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      if (hold) {
        await new Promise<void>(resolve => {
          releases.push(resolve);
        });
      }
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    const retained = queryClient.getQueryCache().find({ queryKey: fullKey, exact: true });

    calls.length = 0;
    hold = true;
    const backgroundRefetch = observer.refetch();
    // The behavior fetches retained pages sequentially, so only page zero is
    // pending while the reconcile joins the in-flight refetch.
    await vi.waitFor(() => {
      expect(releases).toHaveLength(1);
    });

    const reconcile = reconcileFirstPage(queryClient, prefix);
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    // The reconcile joined the in-flight multi-page refetch, which is not a
    // page-one fetch whose cancellation should replay a page-one reconcile.
    expect(retained && hasInFlightFirstPageFetch(retained)).toBe(false);
    expect(calls).toEqual([0]);

    // Let each retained page finish so the multi-page refetch completes.
    releases.shift()?.();
    await vi.waitFor(() => {
      expect(releases).toHaveLength(1);
    });
    releases.shift()?.();
    await vi.waitFor(() => {
      expect(releases).toHaveLength(1);
    });
    releases.shift()?.();
    await Promise.all([backgroundRefetch, reconcile]);

    expect(calls).toEqual([0, 1, 2]);

    expect(retained && hasInFlightFirstPageFetch(retained)).toBe(false);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);

    unsubscribe();
  });

  it('fetches page one from the start cursor without rewriting cached params', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const gate: { release?: () => void } = {};
    let hold = false;
    const calls: number[] = [];
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      if (hold) {
        await new Promise<void>(resolve => {
          gate.release = resolve;
        });
      }
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 2,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    await observer.fetchNextPage();
    // `maxPages: 2` evicts page one, so index 0 is now page two's cursor.
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pageParams).toEqual([1, 2]);
    const retained = queryClient.getQueryCache().find({ queryKey: fullKey, exact: true });
    expect(retained && isReconcilableInfiniteQuery(retained)).toBe(true);

    calls.length = 0;
    hold = true;
    const reconcile = reconcileFirstPage(queryClient, prefix);
    await vi.waitFor(() => {
      expect(gate.release).toBeTypeOf('function');
    });

    // While page one is in flight, the cache keeps the retained pages and their
    // trimmed cursors: no page-one cursor is exposed beside stale pages.
    expect(observer.getCurrentResult().data).toEqual({
      pages: [page([{ id: 'p1', title: 'p1' }]), page([{ id: 'p2', title: 'p2' }])],
      pageParams: [1, 2],
    });

    gate.release?.();
    await reconcile;

    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [page([{ id: 'p0', title: 'p0' }])],
      pageParams: [0],
    });

    unsubscribe();
  });

  it('keeps the one-page behavior through a retried page-one refresh', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls: number[] = [];
    const optionsDuringRetry: { pages?: unknown; type?: string }[] = [];
    let failFirstPage = false;
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn that fails on demand.
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      if (failFirstPage && pageParam === 0) {
        failFirstPage = false;
        throw new Error('transient');
      }
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 2,
      retry: 1,
      retryDelay: () => {
        const retained = queryClient.getQueryCache().find({ queryKey: fullKey, exact: true });
        const options = retained?.options as { pages?: unknown; _type?: string } | undefined;
        optionsDuringRetry.push({ pages: options?.pages, type: options?._type });
        return 0;
      },
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pageParams).toEqual([1, 2]);

    calls.length = 0;
    failFirstPage = true;
    await reconcileFirstPage(queryClient, prefix);

    // The one-page override stays active through the retry delay rather than
    // reverting to the infinite behavior mid-fetch, and the original options
    // are restored only once the refresh settles.
    expect(optionsDuringRetry).toEqual([{ pages: 1, type: 'finite' }]);
    expect(calls).toEqual([0, 0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [page([{ id: 'p0', title: 'p0' }])],
      pageParams: [0],
    });
    const restored = queryClient.getQueryCache().find({ queryKey: fullKey, exact: true })
      ?.options as { _type?: string } | undefined;
    expect(restored?._type).toBe('infinite');

    unsubscribe();
  });

  it('restores the original options when a second reconcile joins the page-one refresh', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const gate: { release?: () => void } = {};
    let hold = false;
    const calls: number[] = [];
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      if (hold) {
        await new Promise<void>(resolve => {
          gate.release = resolve;
        });
      }
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 2,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pageParams).toEqual([1, 2]);

    calls.length = 0;
    hold = true;
    const first = reconcileFirstPage(queryClient, prefix);
    await vi.waitFor(() => {
      expect(gate.release).toBeTypeOf('function');
    });
    // A second reconcile joins the in-flight page-one fetch. It must not
    // capture the temporary finite options as the ones to restore.
    const second = reconcileFirstPage(queryClient, prefix);

    gate.release?.();
    await Promise.all([first, second]);

    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [page([{ id: 'p0', title: 'p0' }])],
      pageParams: [0],
    });
    const restored = queryClient.getQueryCache().find({ queryKey: fullKey, exact: true })
      ?.options as { pages?: unknown; _type?: string } | undefined;
    expect(restored?._type).toBe('infinite');
    expect(restored?.pages).toBeUndefined();

    unsubscribe();
  });

  it('retries a mounted infinite entry whose first load failed with no cached data', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let fail = true;
    const calls: number[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn that fails on demand.
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      if (fail) {
        throw new Error('offline');
      }
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
      // The observer stays mounted through a failure; it must not remount-retry
      // here, so the reconcile below is what recovers it.
      retryOnMount: false,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    // The cold load fails and leaves no cached data.
    await expect(observer.refetch({ throwOnError: true })).rejects.toThrow('offline');
    expect(observer.getCurrentResult().status).toBe('error');
    expect(observer.getCurrentResult().data).toBeUndefined();

    fail = false;
    calls.length = 0;
    await reconcileFirstPage(queryClient, prefix);

    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [page([{ id: 'p0', title: 'p0' }])],
      pageParams: [0],
    });
    expect(queryClient.getQueryState(fullKey)?.isInvalidated).toBe(false);

    unsubscribe();
  });

  it('keeps the rows and trimmed cursors when the page-one refetch fails', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let fail = false;
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn that fails on demand.
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      if (fail) {
        throw new Error('offline');
      }
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 2,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    const before = observer.getCurrentResult().data;
    expect(before?.pageParams).toEqual([1, 2]);

    fail = true;
    await reconcileFirstPage(queryClient, prefix);

    // A failed refresh is not an empty list: the rows and their cursors stay.
    expect(observer.getCurrentResult().data).toEqual(before);
    expect(queryClient.getQueryState(fullKey)?.isInvalidated).toBe(true);

    unsubscribe();
  });

  it('refreshes page one when a later-page fetch is in flight', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const gate: { release?: () => void } = {};
    let holdNext = false;
    const calls: number[] = [];
    const queryFn = ({
      pageParam,
      signal,
    }: {
      pageParam: number;
      signal: AbortSignal;
    }): Promise<Page> => {
      calls.push(pageParam);
      if (holdNext && pageParam === 2) {
        return new Promise<Page>((resolve, reject) => {
          gate.release = () => {
            resolve(page([{ id: 'p2', title: 'p2' }]));
          };
          signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        });
      }
      return Promise.resolve(page([{ id: `p${pageParam}`, title: `p${pageParam}` }]));
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pageParams).toEqual([0, 1]);
    calls.length = 0;
    holdNext = true;
    const nextPage = (async () => {
      try {
        await observer.fetchNextPage();
      } catch {
        // The later-page fetch was cancelled for the page-one refresh.
      }
    })();
    await vi.waitFor(() => {
      expect(gate.release).toBeTypeOf('function');
    });
    expect(calls).toEqual([2]);

    await reconcileFirstPage(queryClient, prefix);

    // The in-flight next-page request was cancelled so page one refreshed with
    // its own one-page options instead of joining the later-page fetch.
    expect(calls).toEqual([2, 0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [page([{ id: 'p0', title: 'p0' }])],
      pageParams: [0],
    });
    expect(queryClient.getQueryState(fullKey)?.isInvalidated).toBe(false);
    await nextPage;

    unsubscribe();
  });

  it('removes an entry no list is showing so its next mount starts unloaded', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls: number[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: () => undefined,
    });
    queryClient.setQueryData(fullKey, {
      pages: [page([{ id: 'a', title: 'a' }])],
      pageParams: [0],
    });

    await reconcileFirstPage(queryClient, prefix);

    expect(calls).toEqual([]);
    expect(queryClient.getQueryState(fullKey)).toBeUndefined();
    expect(queryClient.getQueryData(fullKey)).toBeUndefined();
    observer.destroy();
  });

  it('does not run a read its observer has not enabled', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls: number[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
        lastPageParam + 1,
      // The screen waits on filters or an organization before it reads.
      enabled: false,
    });
    queryClient.setQueryData(fullKey, {
      pages: [page([{ id: 'a', title: 'a' }])],
      pageParams: [0],
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await reconcileFirstPage(queryClient, prefix);

    expect(calls).toEqual([]);
    // The rows stay, because the mounted list is only waiting to enable.
    expect(queryClient.getQueryData(fullKey)).toEqual({
      pages: [page([{ id: 'a', title: 'a' }])],
      pageParams: [0],
    });

    unsubscribe();
  });

  it('marks the entries stale without fetching any of them', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls: number[] = [];
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    const queryFn = async ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      return page([{ id: `p${pageParam}`, title: `p${pageParam}` }]);
    };
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: fullKey,
      queryFn,
      initialPageParam: 0,
      getNextPageParam: () => undefined,
      // A screen still waiting on its filters: nothing here may fetch.
      enabled: false,
    });
    const seeded = {
      pages: [page([{ id: 'a', title: 'a' }])],
      pageParams: [0],
    };
    queryClient.setQueryData(fullKey, seeded);
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});
    // Another list's entry: the reconcile marks stale only its own prefix.
    const otherKey = ['trpc', 'cliSessionsV3', 'list', { input: {} }];
    queryClient.setQueryData(otherKey, { items: [] });

    await reconcileFirstPage(queryClient, prefix);

    // Stale, so its next mount refetches, and unfetched: nothing ran now.
    expect(queryClient.getQueryState(fullKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(fullKey)?.fetchStatus).toBe('idle');
    expect(calls).toEqual([]);
    // The rows stay for the screen that is about to show them.
    expect(queryClient.getQueryData(fullKey)).toEqual(seeded);
    expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false);
    const plain = queryClient.getQueryCache().find({ queryKey: otherKey, exact: true });
    expect(plain && isReconcilableInfiniteQuery(plain)).toBe(false);

    unsubscribe();
  });

  it('leaves an unmounted non-infinite entry under the same prefix cached and stale', async () => {
    const queryClient = new QueryClient();
    const nonInfiniteKey = [...prefix, { input: { organizationId: 'org-2' } }];
    const nonInfinite = { repos: [{ name: 'r' }] };
    queryClient.setQueryData(nonInfiniteKey, nonInfinite);

    await reconcileFirstPage(queryClient, prefix);

    expect(queryClient.getQueryData(nonInfiniteKey)).toBe(nonInfinite);
    expect(queryClient.getQueryState(nonInfiniteKey)?.isInvalidated).toBe(true);
  });

  it('refetches a mounted finite entry under the same prefix', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const nonInfiniteKey = [...prefix, { input: { status: 'open', limit: 1 } }];
    let calls = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: nonInfiniteKey,
      queryFn: () => {
        calls += 1;
        return Promise.resolve({ rows: [{ id: 'r1' }] });
      },
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    calls = 0;
    await reconcileFirstPage(queryClient, prefix);

    expect(calls).toBe(1);
    expect(queryClient.getQueryState(nonInfiniteKey)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it('resolves when nothing is cached under the prefix', async () => {
    const queryClient = new QueryClient();

    await expect(reconcileFirstPage(queryClient, prefix)).resolves.toBeUndefined();
  });

  it('skips excluded prefixes without marking them stale or refetching', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const excludedKey = [...prefix, { input: { organizationId: 'org-3' } }];
    const includedKey = [...prefix, { input: { organizationId: 'org-4' } }];
    const calls = { excluded: 0, included: 0 };
    const makeObserver = (queryKey: readonly unknown[], counter: 'excluded' | 'included') =>
      new QueryObserver(queryClient, {
        queryKey,
        queryFn: () => {
          calls[counter] += 1;
          return Promise.resolve({ rows: [] });
        },
      });
    const excluded = makeObserver(excludedKey, 'excluded');
    const included = makeObserver(includedKey, 'included');
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribeExcluded = excluded.subscribe(() => {});
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribeIncluded = included.subscribe(() => {});

    await Promise.all([excluded.refetch(), included.refetch()]);
    calls.excluded = 0;
    calls.included = 0;
    await reconcileFirstPage(queryClient, prefix, { excludeQueryKeys: [excludedKey] });

    expect(calls.included).toBe(1);
    expect(calls.excluded).toBe(0);
    expect(queryClient.getQueryState(includedKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(excludedKey)?.isInvalidated).toBe(false);
    unsubscribeExcluded();
    unsubscribeIncluded();
  });
});

describe('infinite-query refetch fan-out through withInfiniteRetention', () => {
  it('re-requests every retained page, so maxPages bounds a single refetch', async () => {
    const queryClient = new QueryClient();
    let calls = 0;
    const baseOptions = {
      queryKey: ['refetch-fanout'],
      // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
      queryFn: async ({ pageParam }: { pageParam: number }) => {
        calls += 1;
        return page([{ id: String(pageParam), title: 'x' }]);
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage: Page, pages: Page[]) => pages.length,
      staleTime: Infinity,
      retry: false,
    } as const;
    // The observer options come from this module's own helper, so the
    // retention bound the app actually uses is what this test exercises.
    const observer = new InfiniteQueryObserver(queryClient, {
      ...baseOptions,
      ...withInfiniteRetention(baseOptions, 3),
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    for (let loaded = 1; loaded < 3; loaded += 1) {
      // eslint-disable-next-line no-await-in-loop -- each page's cursor is the previous page's result.
      await observer.fetchNextPage();
    }
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);

    // A 4th page exists; the cap of 3 must evict the oldest page instead of
    // retaining it. Without the helper's maxPages, the pages array would grow
    // to 4 and the refetch below would fan out 4 requests.
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);

    calls = 0;
    await observer.refetch();

    // `refetch()` walks every page still in the cache: a focus/foreground
    // refetch of the session history issues one request per retained page, so
    // `maxPages` is the fan-out cap, not just a memory bound.
    expect(calls).toBe(3);

    unsubscribe();
  });
});
