import { InfiniteQueryObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { SESSION_HISTORY_MAX_PAGES, sessionNextPageParam } from '@/lib/agent-session-pages';

import { invalidateAgentSessionQueries } from './agent-session-cache';

type Session = { session_id: string; title: string };
type SearchPage = { results: Session[]; nextCursor: string | null };

const searchPrefix = ['cliSessionsV2', 'search'];
const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});

function makeClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return client;
}

function createTrpcStub() {
  return {
    cliSessionsV2: {
      list: { pathFilter: () => ({ queryKey: ['cliSessionsV2', 'list'] }) },
      search: { pathFilter: () => ({ queryKey: searchPrefix }) },
      recentRepositories: {
        pathFilter: () => ({ queryKey: ['cliSessionsV2', 'recentRepositories'] }),
      },
    },
    activeSessions: { list: { pathFilter: () => ({ queryKey: ['activeSessions', 'list'] }) } },
  };
}

function makeSearchPage(pageParam: string | null, nextCursor: string | null): SearchPage {
  return {
    results: [{ session_id: `session-${pageParam ?? 'first'}`, title: 'Session' }],
    nextCursor,
  };
}

function mountSearchObserver(
  client: QueryClient,
  queryKey: readonly unknown[],
  queryFn: (pageParam: string | null) => Promise<SearchPage>
) {
  const observer = new InfiniteQueryObserver<SearchPage>(client, {
    queryKey,
    queryFn: ({ pageParam }) => queryFn(pageParam as string | null),
    initialPageParam: null as string | null,
    getNextPageParam: sessionNextPageParam,
    maxPages: SESSION_HISTORY_MAX_PAGES,
    staleTime: Infinity,
    retry: false,
  });
  // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
  const unsubscribe = observer.subscribe(() => {});
  return { observer, unsubscribe };
}

describe('session mutations refresh active search results', () => {
  it('removes a deleted session from active search results', async () => {
    const client = makeClient();
    const deleted = { session_id: 'deleted', title: 'Empty session fixture' };
    const remaining = { session_id: 'remaining', title: 'Other session' };
    const key = [...searchPrefix, { account: 'primary', searchQuery: 'session' }];
    const unrelatedKey = ['unrelated', 'search'];
    let results = [deleted, remaining];
    const calls: (string | null)[] = [];
    const { observer, unsubscribe } = mountSearchObserver(client, key, pageParam => {
      calls.push(pageParam);
      return Promise.resolve({ results, nextCursor: null });
    });
    try {
      await observer.refetch();
      client.setQueryData(unrelatedKey, { results: [deleted] });
      results = [remaining];
      calls.length = 0;

      await invalidateAgentSessionQueries(client, createTrpcStub());

      await vi.waitFor(() => {
        expect(calls).toEqual([null]);
        expect(observer.getCurrentResult().data).toEqual({
          pages: [{ results: [remaining], nextCursor: null }],
          pageParams: [null],
        });
      });
      expect(client.getQueryData(unrelatedKey)).toEqual({ results: [deleted] });
    } finally {
      unsubscribe();
    }
  });

  it('refetches only page one of a multi-page active search', async () => {
    const client = makeClient();
    const key = [...searchPrefix, { account: 'primary', searchQuery: 'session' }];
    const calls: (string | null)[] = [];
    const { observer, unsubscribe } = mountSearchObserver(client, key, pageParam => {
      calls.push(pageParam);
      if (pageParam === null) {
        return Promise.resolve(makeSearchPage(pageParam, 'cursor-1'));
      }
      if (pageParam === 'cursor-1') {
        return Promise.resolve(makeSearchPage(pageParam, 'cursor-2'));
      }
      return Promise.resolve(makeSearchPage(pageParam, null));
    });
    try {
      await observer.refetch();
      await observer.fetchNextPage();
      await observer.fetchNextPage();
      expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
      calls.length = 0;

      await invalidateAgentSessionQueries(client, createTrpcStub());

      await vi.waitFor(() => {
        expect(calls).toEqual([null]);
        expect(observer.getCurrentResult().data).toEqual({
          pages: [
            {
              results: [{ session_id: 'session-first', title: 'Session' }],
              nextCursor: 'cursor-1',
            },
          ],
          pageParams: [null],
        });
      });
    } finally {
      unsubscribe();
    }
  });

  it('removes an inactive multi-page search entry', async () => {
    const client = makeClient();
    const key = [...searchPrefix, { account: 'primary', searchQuery: 'session' }];
    const calls: (string | null)[] = [];
    const { observer, unsubscribe } = mountSearchObserver(client, key, pageParam => {
      calls.push(pageParam);
      return Promise.resolve(makeSearchPage(pageParam, pageParam === null ? 'cursor-1' : null));
    });
    await observer.refetch();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(2);
    unsubscribe();
    calls.length = 0;

    await invalidateAgentSessionQueries(client, createTrpcStub());

    await vi.waitFor(() => {
      expect(calls).toEqual([]);
      expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBeUndefined();
    });
  });

  it('settles immediately while ancillary cache refreshes are still pending', async () => {
    const client = makeClient();
    const key = [...searchPrefix, { account: 'primary', searchQuery: 'session' }];
    const calls: (string | null)[] = [];
    let holdSearch = false;
    const { observer, unsubscribe } = mountSearchObserver(client, key, pageParam => {
      calls.push(pageParam);
      return holdSearch
        ? new Promise<SearchPage>(() => undefined)
        : Promise.resolve(makeSearchPage(pageParam, 'cursor-1'));
    });
    const pending = new Promise<void>(() => undefined);
    const invalidatedKeys: (readonly unknown[])[] = [];
    const realInvalidate = client.invalidateQueries.bind(client);
    const invalidateSpy = vi
      .spyOn(client, 'invalidateQueries')
      .mockImplementation((filters, options) => {
        if (filters?.refetchType === 'none') {
          return realInvalidate(filters, options);
        }
        const queryKey = (filters?.queryKey ?? []) as readonly unknown[];
        if (
          queryKey[0] === 'activeSessions' ||
          (queryKey[0] === 'cliSessionsV2' && queryKey[1] === 'recentRepositories')
        ) {
          invalidatedKeys.push(queryKey);
          return pending;
        }
        return realInvalidate(filters, options);
      });
    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().isSuccess).toBe(true);
      });
      holdSearch = true;
      calls.length = 0;
      const settled = await Promise.race([
        invalidateAgentSessionQueries(client, createTrpcStub()).then(() => 'settled'),
        new Promise<string>(resolve => {
          setTimeout(() => {
            resolve('pending');
          }, 0);
        }),
      ]);

      expect(settled).toBe('settled');
      await vi.waitFor(() => {
        expect(calls).toEqual([null]);
        expect(invalidatedKeys).toEqual([
          ['cliSessionsV2', 'recentRepositories'],
          ['activeSessions', 'list'],
        ]);
      });
    } finally {
      invalidateSpy.mockRestore();
      unsubscribe();
    }
  });

  it('reconciles only search results in the search scope', async () => {
    const client = makeClient();
    const key = [...searchPrefix, { account: 'primary', searchQuery: 'session' }];
    const listKey = ['cliSessionsV2', 'list'];
    const listData = { pages: [makeSearchPage(null, 'cursor-1')], pageParams: [null] };
    client.setQueryData(listKey, listData);
    const calls: (string | null)[] = [];
    const { observer, unsubscribe } = mountSearchObserver(client, key, pageParam => {
      calls.push(pageParam);
      return Promise.resolve(makeSearchPage(pageParam, null));
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    try {
      await observer.refetch();
      calls.length = 0;
      invalidateSpy.mockClear();

      await invalidateAgentSessionQueries(client, createTrpcStub(), { scope: 'search' });

      await vi.waitFor(() => {
        expect(calls).toEqual([null]);
      });
      expect(invalidateSpy.mock.calls.map(([filters]) => filters)).toEqual([
        { queryKey: searchPrefix, refetchType: 'none' },
      ]);
      expect(client.getQueryData(listKey)).toEqual(listData);
    } finally {
      invalidateSpy.mockRestore();
      unsubscribe();
    }
  });

  it('swallows background refresh rejections', async () => {
    const client = makeClient();
    const realInvalidate = client.invalidateQueries.bind(client);
    const invalidateSpy = vi
      .spyOn(client, 'invalidateQueries')
      .mockImplementation((filters, options) => {
        if (filters?.refetchType === 'none') {
          return realInvalidate(filters, options);
        }
        return Promise.reject(new Error('refresh failed'));
      });
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      await expect(
        invalidateAgentSessionQueries(client, createTrpcStub())
      ).resolves.toBeUndefined();
      await new Promise(resolve => {
        setImmediate(resolve);
      });

      expect(unhandledRejections).toEqual([]);
    } finally {
      invalidateSpy.mockRestore();
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});

describe('agent session query client contract', () => {
  it('narrows the client to the methods page-one reconciliation calls', () => {
    expectTypeOf<keyof Parameters<typeof invalidateAgentSessionQueries>[0]>().toEqualTypeOf<
      'getQueryCache' | 'invalidateQueries' | 'removeQueries'
    >();
  });
});
