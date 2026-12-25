import { InfiniteQueryObserver, QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { reconcileFirstPage } from '@/lib/query/infinite-retention';

type Page = {
  items: { id: string; title: string }[];
};

const page = (id: string): Page => ({ items: [{ id, title: id }] });

describe('reconcileFirstPage exact matching', () => {
  const prefix = ['trpc', 'securityAgent', 'listFindings'];

  it('reconciles only the exact key, leaving sibling filter variants intact', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const broadKey = [...prefix, { status: 'open', limit: 50, offset: 0 }];
    const narrowKey = [...prefix, { status: 'open', limit: 50, offset: 0, severity: 'high' }];
    const calls = {
      broad: [] as number[],
      narrow: [] as number[],
    };
    const makeObserver = (queryKey: readonly unknown[], target: number[]) =>
      new InfiniteQueryObserver(queryClient, {
        queryKey,
        queryFn: ({ pageParam }: { pageParam: number }): Promise<Page> => {
          target.push(pageParam);
          return Promise.resolve(page(`p${pageParam}`));
        },
        initialPageParam: 0,
        getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
          lastPageParam + 1,
      });
    const broad = makeObserver(broadKey, calls.broad);
    const narrow = makeObserver(narrowKey, calls.narrow);
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribeBroad = broad.subscribe(() => {});
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribeNarrow = narrow.subscribe(() => {});

    await broad.refetch();
    await narrow.refetch();
    await broad.fetchNextPage();
    await narrow.fetchNextPage();
    expect(broad.getCurrentResult().data?.pages).toHaveLength(2);
    expect(narrow.getCurrentResult().data?.pages).toHaveLength(2);
    calls.broad.length = 0;
    calls.narrow.length = 0;

    await reconcileFirstPage(queryClient, broadKey, { exact: true });

    // The retried list refreshes page one...
    expect(calls.broad).toEqual([0]);
    expect(broad.getCurrentResult().data?.pages).toHaveLength(1);
    // ...while the narrower filter variant keeps its retained pages and is not
    // marked stale.
    expect(calls.narrow).toEqual([]);
    expect(queryClient.getQueryState(narrowKey)?.isInvalidated).toBe(false);
    expect(narrow.getCurrentResult().data?.pages).toHaveLength(2);

    unsubscribeBroad();
    unsubscribeNarrow();
  });
});
