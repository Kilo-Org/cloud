/* eslint-disable max-lines -- Retains existing infinite-list retention coverage alongside parent-link resolution tests. */
import {
  InfiniteQueryObserver,
  type InfiniteQueryObserverOptions,
  onlineManager,
  QueryClient,
} from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildOrgCreditTransactionsPageQueryOptions,
  buildOrgInvoicesPageQueryOptions,
  resolveOrgParentLink,
} from '@/lib/hooks/use-organization-queries';
import { INFINITE_QUERY_MAX_PAGES } from '@/lib/query/infinite-retention';

// The hook module imports its context providers (and the real tRPC client)
// transitively; the options builders are pure, so only the module-load chain
// needs these mocks. No hook is mounted.
vi.mock('@/lib/trpc', () => ({
  useTRPC: vi.fn(),
}));
vi.mock('@/lib/auth/auth-context', () => ({ useAuth: vi.fn() }));
vi.mock('@/lib/organization-context', () => ({ useOrganization: vi.fn() }));

type Page = { hasMore: boolean; nextCursor: string | null };

const echoInfiniteQueryOptions = (input: unknown, options: object) => ({ ...options, input });

type EchoedOptions = {
  maxPages: number;
  enabled: boolean;
  networkMode?: string;
  refetchOnReconnect?: boolean;
  input: { organizationId: string; period?: string };
  getNextPageParam: (lastPage: Page, pages: Page[]) => string | undefined;
};

/**
 * Fake tRPC router whose `infiniteQueryOptions` echoes the options it was
 * given alongside the input, so a builder's retention bound and the exact
 * input each procedure receives can be asserted without mounting the hook.
 */
function createTrpcStub() {
  const stub = {
    organizations: {
      creditTransactionsPage: { infiniteQueryOptions: echoInfiniteQueryOptions },
      invoicesPage: { infiniteQueryOptions: echoInfiniteQueryOptions },
    },
  };
  return stub as never;
}

function readOptions(options: object): EchoedOptions {
  return options as unknown as EchoedOptions;
}

describe('buildOrgCreditTransactionsPageQueryOptions', () => {
  it('applies the shared retention bound', () => {
    const options = readOptions(
      buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), 'org-1')
    );

    expect(options.maxPages).toBe(INFINITE_QUERY_MAX_PAGES);
  });

  it('keeps the enabled passthrough (disabled for a null organizationId)', () => {
    expect(
      readOptions(buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), 'org-1')).enabled
    ).toBe(true);
    expect(
      readOptions(buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), null)).enabled
    ).toBe(false);
    const disabled = buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), 'org-1', false);
    expect(readOptions(disabled).enabled).toBe(false);
  });

  it('lets a paused first page settle instead of waiting for connectivity', () => {
    const options = readOptions(
      buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), 'org-1')
    );

    expect(options.networkMode).toBe('always');
    expect(options.refetchOnReconnect).toBe(true);
  });

  it('passes the organizationId through to the procedure input', () => {
    expect(
      readOptions(buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), 'org-1')).input
    ).toEqual({ organizationId: 'org-1' });
  });

  it('returns the next cursor while hasMore, and stops on the last page', () => {
    const { getNextPageParam } = readOptions(
      buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), 'org-1')
    );

    expect(getNextPageParam({ hasMore: true, nextCursor: 'cursor-1' }, [])).toBe('cursor-1');
    expect(getNextPageParam({ hasMore: false, nextCursor: 'cursor-2' }, [])).toBeUndefined();
    expect(getNextPageParam({ hasMore: true, nextCursor: null }, [])).toBeUndefined();
  });

  it('stops forward paging at the retention bound instead of evicting the newest page', () => {
    const { getNextPageParam } = readOptions(
      buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), 'org-1')
    );
    const page: Page = { hasMore: true, nextCursor: 'cursor-1' };
    const atBound = Array.from({ length: INFINITE_QUERY_MAX_PAGES }, () => page);
    const belowBound = atBound.slice(0, INFINITE_QUERY_MAX_PAGES - 1);

    // The list is newest-first, so React Query's `maxPages` trim on a forward
    // fetch (`addToEnd` slices index 0) would drop page one — the newest page.
    // Refusing the next page keeps every loaded page, newest rows included.
    expect(getNextPageParam(page, atBound)).toBeUndefined();
    expect(getNextPageParam(page, belowBound)).toBe('cursor-1');
  });
});

describe('buildOrgInvoicesPageQueryOptions', () => {
  it('applies the shared retention bound', () => {
    const options = readOptions(buildOrgInvoicesPageQueryOptions(createTrpcStub(), 'org-1'));

    expect(options.maxPages).toBe(INFINITE_QUERY_MAX_PAGES);
  });

  it('keeps the enabled passthrough (disabled for a null organizationId)', () => {
    expect(readOptions(buildOrgInvoicesPageQueryOptions(createTrpcStub(), 'org-1')).enabled).toBe(
      true
    );
    expect(readOptions(buildOrgInvoicesPageQueryOptions(createTrpcStub(), null)).enabled).toBe(
      false
    );
  });

  it("keeps the fixed period: 'year' input and the organizationId", () => {
    expect(readOptions(buildOrgInvoicesPageQueryOptions(createTrpcStub(), 'org-1')).input).toEqual({
      organizationId: 'org-1',
      period: 'year',
    });
  });

  it('returns the next cursor while hasMore, and stops on the last page', () => {
    const { getNextPageParam } = readOptions(
      buildOrgInvoicesPageQueryOptions(createTrpcStub(), 'org-1')
    );

    expect(getNextPageParam({ hasMore: true, nextCursor: 'cursor-1' }, [])).toBe('cursor-1');
    expect(getNextPageParam({ hasMore: false, nextCursor: 'cursor-2' }, [])).toBeUndefined();
    expect(getNextPageParam({ hasMore: true, nextCursor: null }, [])).toBeUndefined();
  });

  it('stops forward paging at the retention bound instead of evicting the newest page', () => {
    const { getNextPageParam } = readOptions(
      buildOrgInvoicesPageQueryOptions(createTrpcStub(), 'org-1')
    );
    const page: Page = { hasMore: true, nextCursor: 'cursor-1' };
    const atBound = Array.from({ length: INFINITE_QUERY_MAX_PAGES }, () => page);
    const belowBound = atBound.slice(0, INFINITE_QUERY_MAX_PAGES - 1);

    // Stripe lists invoices newest-first, so `maxPages` would trim page one (the
    // newest page) on a forward fetch. Refusing the next page at the bound keeps
    // the newest invoices retained.
    expect(getNextPageParam(page, atBound)).toBeUndefined();
    expect(getNextPageParam(page, belowBound)).toBe('cursor-1');
  });
});

/**
 * Drive the builder's real options through React Query's infinite-query
 * behavior while the online manager reports offline: a read that pauses there
 * is pending without fetching, which is the screen's skeleton branch with no
 * exit, so the builder has to let the request go out and settle.
 */
describe('org invoices first page on a flaky connection', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  /**
   * Mount the builder's options on a real query client with a failing first
   * page. `QueryClient` subscribes to the online manager on `mount()` (React's
   * provider does this for the app); without it the online edge reaches no
   * cache and the reconnect refetch cannot happen.
   */
  function observeInvoicesPage(queryFn: () => Promise<never>) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.mount();
    const options = {
      // The builder is driven by a `never`-typed stub, so its declared page
      // types come from the real router; the observer only needs the contract
      // the behavior under test exercises.
      ...(buildOrgInvoicesPageQueryOptions(
        createTrpcStub(),
        'org-1'
      ) as unknown as InfiniteQueryObserverOptions<never>),
      queryKey: ['org-invoices-flaky-connection'],
      queryFn,
      initialPageParam: undefined,
      retry: false,
    };
    const observer = new InfiniteQueryObserver(queryClient, options);
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});
    return {
      observer,
      stop: () => {
        unsubscribe();
        queryClient.unmount();
      },
    };
  }

  function failingPage() {
    return vi.fn<() => Promise<never>>().mockRejectedValue(new Error('Network request failed'));
  }

  it('settles to the error state while the manager reports offline', async () => {
    onlineManager.setOnline(false);
    const queryFn = failingPage();
    const { observer, stop } = observeInvoicesPage(queryFn);

    const settled = observer.refetch();
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().isError).toBe(true);
    });
    await settled;

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().isPending).toBe(false);
    stop();
  });

  it('retries the failed first page when connectivity returns', async () => {
    onlineManager.setOnline(false);
    const queryFn = failingPage();
    const { observer, stop } = observeInvoicesPage(queryFn);

    const settled = observer.refetch();
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().isError).toBe(true);
    });
    await settled;

    onlineManager.setOnline(true);

    await vi.waitFor(() => {
      expect(queryFn).toHaveBeenCalledTimes(2);
    });
    stop();
  });
});

/**
 * The same offline check for the credit-transactions builder: its first page
 * has to settle while the manager reports offline, or the history screen keeps
 * its skeleton with no exit.
 */
describe('org credit transactions first page on a flaky connection', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  function observeCreditTransactionsPage(queryFn: () => Promise<never>) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.mount();
    const options = {
      // The builder is driven by a `never`-typed stub, so its declared page
      // types come from the real router; the observer only needs the contract
      // the behavior under test exercises.
      ...(buildOrgCreditTransactionsPageQueryOptions(
        createTrpcStub(),
        'org-1'
      ) as unknown as InfiniteQueryObserverOptions<never>),
      queryKey: ['org-credit-transactions-flaky-connection'],
      queryFn,
      initialPageParam: undefined,
      retry: false,
    };
    const observer = new InfiniteQueryObserver(queryClient, options);
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});
    return {
      observer,
      stop: () => {
        unsubscribe();
        queryClient.unmount();
      },
    };
  }

  function failingPage() {
    return vi.fn<() => Promise<never>>().mockRejectedValue(new Error('Network request failed'));
  }

  it('settles to the error state while the manager reports offline', async () => {
    onlineManager.setOnline(false);
    const queryFn = failingPage();
    const { observer, stop } = observeCreditTransactionsPage(queryFn);

    const settled = observer.refetch();
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().isError).toBe(true);
    });
    await settled;

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().isPending).toBe(false);
    stop();
  });

  it('retries the failed first page when connectivity returns', async () => {
    onlineManager.setOnline(false);
    const queryFn = failingPage();
    const { observer, stop } = observeCreditTransactionsPage(queryFn);

    const settled = observer.refetch();
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().isError).toBe(true);
    });
    await settled;

    onlineManager.setOnline(true);

    await vi.waitFor(() => {
      expect(queryFn).toHaveBeenCalledTimes(2);
    });
    stop();
  });
});

/**
 * Drive the builder's real `getNextPageParam` and `maxPages` through React
 * Query's infinite-query behavior, so the front-trim hazard the finding
 * describes is reproduced against the cache rather than asserted on the
 * callback alone: without the refusal bound the sixth forward fetch runs
 * `addToEnd(pages, page, 5)`, which drops index 0 — page one, the newest page.
 */
describe('org infinite-list retention', () => {
  type RetentionPage = {
    entries: { id: string }[];
    hasMore: boolean;
    nextCursor: string | null;
  };

  type RetentionGetNextPageParam = (
    lastPage: RetentionPage,
    pages: RetentionPage[]
  ) => string | undefined;

  async function collectPageIds(
    getNextPageParam: RetentionGetNextPageParam,
    forwards: number
  ): Promise<{ ids: string[]; fetched: number; hasNextPage: boolean }> {
    const queryClient = new QueryClient();
    let fetched = 0;
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: ['org-list-retention-test'],
      initialPageParam: '0',
      // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
      queryFn: async ({ pageParam }: { pageParam: string }) => {
        const index = Number(pageParam);
        fetched += 1;
        return {
          entries: [{ id: `entry-${index}` }],
          hasMore: true,
          nextCursor: String(index + 1),
        };
      },
      getNextPageParam,
      maxPages: INFINITE_QUERY_MAX_PAGES,
      staleTime: Infinity,
      retry: false,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    for (let loaded = 1; loaded <= forwards; loaded += 1) {
      // eslint-disable-next-line no-await-in-loop -- each page's cursor is the previous page's result.
      await observer.fetchNextPage();
    }

    const result = observer.getCurrentResult();
    const ids = (result.data?.pages ?? []).flatMap(page => page.entries.map(entry => entry.id));
    unsubscribe();
    return { ids, fetched, hasNextPage: result.hasNextPage };
  }

  it('keeps the newest page instead of letting maxPages front-trim it', async () => {
    const { getNextPageParam } = readOptions(
      buildOrgCreditTransactionsPageQueryOptions(createTrpcStub(), 'org-1')
    ) as unknown as { getNextPageParam: RetentionGetNextPageParam };

    const { ids, fetched, hasNextPage } = await collectPageIds(
      getNextPageParam,
      INFINITE_QUERY_MAX_PAGES + 2
    );

    expect(ids).toEqual(['entry-0', 'entry-1', 'entry-2', 'entry-3', 'entry-4']);
    expect(fetched).toBe(INFINITE_QUERY_MAX_PAGES);
    expect(hasNextPage).toBe(false);
  });
});

describe('resolveOrgParentLink', () => {
  const snapshot = (parentLink: string | null | undefined, updatedAt: number) => ({
    parentLink,
    updatedAt,
  });

  it('prefers a newer list null over a stale membership parent id', () => {
    expect(resolveOrgParentLink(snapshot(null, 2_000), snapshot('parent-1', 1_000))).toBeNull();
  });

  it('prefers a newer membership null over a stale list parent id', () => {
    expect(resolveOrgParentLink(snapshot('parent-1', 1_000), snapshot(null, 2_000))).toBeNull();
  });

  it('prefers a newer list parent link over a stale membership null', () => {
    expect(resolveOrgParentLink(snapshot('parent-1', 2_000), snapshot(null, 1_000))).toBe(
      'parent-1'
    );
  });

  it('prefers a newer membership parent link over a stale list null', () => {
    expect(resolveOrgParentLink(snapshot(null, 1_000), snapshot('parent-1', 2_000))).toBe(
      'parent-1'
    );
  });

  it('keeps non-null precedence when timestamps tie or are unknown', () => {
    expect(resolveOrgParentLink(snapshot(null, 0), snapshot('parent-1', 0))).toBe('parent-1');
    expect(resolveOrgParentLink(snapshot('parent-1', 0), snapshot(null, 0))).toBe('parent-1');
    expect(
      resolveOrgParentLink(snapshot('parent-list', 1_000), snapshot('parent-membership', 1_000))
    ).toBe('parent-list');
    expect(resolveOrgParentLink(snapshot(null, 0), snapshot(null, 0))).toBeNull();
  });

  it('leaves a null list link unknown until membership reports one', () => {
    expect(resolveOrgParentLink(snapshot(null, 1_000), snapshot(undefined, 0))).toBeUndefined();
    expect(
      resolveOrgParentLink(snapshot(undefined, 1_000), snapshot(undefined, 0))
    ).toBeUndefined();
    expect(resolveOrgParentLink(snapshot('parent-1', 1_000), snapshot(undefined, 0))).toBe(
      'parent-1'
    );
  });

  it('accepts either payload alone when the other is absent', () => {
    expect(resolveOrgParentLink(snapshot(undefined, 1_000), snapshot(null, 2_000))).toBeNull();
    expect(resolveOrgParentLink(snapshot(undefined, 1_000), snapshot('parent-1', 2_000))).toBe(
      'parent-1'
    );
  });
});
