import { InfiniteQueryObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_HISTORY_MAX_PAGES } from '@/lib/agent-session-pages';
import {
  buildAgentSessionSearchQueryOptions,
  buildStoredSessionsQueryOptions,
} from '@/lib/agent-session-queries';
import { setActiveAccountUserId } from '@/lib/auth/active-account-state';
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { INFINITE_QUERY_MAX_PAGES } from '@/lib/query/infinite-retention';

function createTrpcStub(infiniteQueryOptions: unknown) {
  const stub = { cliSessionsV2: { list: { infiniteQueryOptions } } };
  return stub as never;
}

function createSearchTrpcStub(infiniteQueryOptions: unknown) {
  const stub = { cliSessionsV2: { search: { infiniteQueryOptions } } };
  return stub as never;
}

describe('buildStoredSessionsQueryOptions', () => {
  it('leaves the native window-focus refetch off by default so the hook owns the foreground reconcile', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildStoredSessionsQueryOptions(createTrpcStub(infiniteQueryOptions), {});

    expect(infiniteQueryOptions).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 30 }),
      expect.objectContaining({ refetchOnWindowFocus: false })
    );
    expect(result.refetchOnWindowFocus).toBe(false);
  });

  it('keeps the native window-focus refetch off when the caller opts out of the hook edge', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildStoredSessionsQueryOptions(createTrpcStub(infiniteQueryOptions), {
      refetchOnWindowFocus: false,
    });

    expect(infiniteQueryOptions).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 30 }),
      expect.objectContaining({ refetchOnWindowFocus: false })
    );
    expect(result.refetchOnWindowFocus).toBe(false);
  });

  it('keeps the explicit fetch paths enabled (enabled passthrough)', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildStoredSessionsQueryOptions(createTrpcStub(infiniteQueryOptions), {
      enabled: false,
    });

    expect(result.enabled).toBe(false);
  });

  it('retains the browsable history past the shared front-eviction bound', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildStoredSessionsQueryOptions(createTrpcStub(infiniteQueryOptions), {});

    // The signed-in e2e history needs 8 pages of 30 sessions.
    expect(result.maxPages).toBeGreaterThan(INFINITE_QUERY_MAX_PAGES);
    expect(result.maxPages).toBeGreaterThanOrEqual(8);
  });

  it('caps retention so one focus/foreground refetch stays bounded', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildStoredSessionsQueryOptions(createTrpcStub(infiniteQueryOptions), {});

    expect(result.maxPages).toBeLessThanOrEqual(20);
  });
});

type SearchOptionsShape = {
  meta: Record<string, unknown> | undefined;
  placeholderData: (
    previousData: unknown,
    previousQuery: { meta?: unknown } | undefined
  ) => unknown;
};

function readSearchOptions(options: object): SearchOptionsShape {
  return options as unknown as SearchOptionsShape;
}

const previousSearchData = {
  pages: [{ results: [{ session_id: 'ses-previous' }], nextCursor: 30 }],
  pageParams: [undefined],
};

describe('buildAgentSessionSearchQueryOptions', () => {
  beforeEach(() => {
    setActiveAccountUserId('user-a');
  });

  afterEach(() => {
    setActiveAccountUserId(null);
  });

  it('keeps the search-text gating (enabled passthrough)', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildAgentSessionSearchQueryOptions(createSearchTrpcStub(infiniteQueryOptions), {
      searchQuery: 'hello',
    });

    expect(result.enabled).toBe(true);
  });

  it('keeps previous data for same-scope search-text refinements', () => {
    const options = { organizationId: 'org-a', sortBy: 'created_at' as const };
    const previousOptions = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        ...options,
        searchQuery: 'hel',
      })
    );
    const currentOptions = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        ...options,
        searchQuery: 'hello',
      })
    );

    expect(currentOptions.meta).toMatchObject({
      authEpoch: currentAuthEpoch(),
      accountUserId: 'user-a',
      organizationId: 'org-a',
      createdOnPlatform: null,
      gitUrl: null,
      orderBy: 'created_at',
    });
    expect(currentOptions.placeholderData(previousSearchData, { meta: previousOptions.meta })).toBe(
      previousSearchData
    );
  });

  it('drops previous data after an auth-epoch change', () => {
    const previousOptions = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        searchQuery: 'hello',
        organizationId: 'org-a',
      })
    );
    bumpAuthEpoch();
    const currentOptions = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        searchQuery: 'hello',
        organizationId: 'org-a',
      })
    );

    expect(
      previousOptions.placeholderData(previousSearchData, { meta: previousOptions.meta })
    ).toBeUndefined();
    expect(
      currentOptions.placeholderData(previousSearchData, { meta: previousOptions.meta })
    ).toBeUndefined();
  });

  it('drops previous data after the active account changes', () => {
    const previousOptions = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        searchQuery: 'hello',
        organizationId: 'org-a',
      })
    );
    setActiveAccountUserId('user-b');
    const currentOptions = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        searchQuery: 'hello',
        organizationId: 'org-a',
      })
    );

    expect(
      previousOptions.placeholderData(previousSearchData, { meta: previousOptions.meta })
    ).toBeUndefined();
    expect(
      currentOptions.placeholderData(previousSearchData, { meta: previousOptions.meta })
    ).toBeUndefined();
  });

  it.each([
    ['organizationId', { organizationId: 'org-a' }, { organizationId: 'org-b' }],
    ['createdOnPlatform', { createdOnPlatform: 'cli' }, { createdOnPlatform: 'vscode' }],
    ['gitUrl', { gitUrl: 'https://example.com/repo-a' }, { gitUrl: 'https://example.com/repo-b' }],
    ['sortBy', { sortBy: 'created_at' as const }, { sortBy: 'updated_at' as const }],
  ])('drops previous data when %s changes', (_field, previousScope, currentScope) => {
    const previousOptions = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        ...previousScope,
        searchQuery: 'hello',
      })
    );
    const currentOptions = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        ...currentScope,
        searchQuery: 'hello',
      })
    );

    expect(
      currentOptions.placeholderData(previousSearchData, { meta: previousOptions.meta })
    ).toBeUndefined();
  });

  it('drops previous data when previous query metadata is missing', () => {
    const options = readSearchOptions(
      buildAgentSessionSearchQueryOptions(createSearchTrpcStub(echoInfiniteQueryOptions), {
        searchQuery: 'hello',
      })
    );

    expect(options.placeholderData(previousSearchData, undefined)).toBeUndefined();
    expect(options.placeholderData(previousSearchData, {})).toBeUndefined();
    expect(options.placeholderData(previousSearchData, { meta: {} })).toBeUndefined();
  });
});

type SessionPage = {
  cliSessions: { session_id: string }[];
  nextCursor: string;
};

const echoInfiniteQueryOptions = (input: unknown, options: object) => ({ ...options, input });

type StoredOptions = {
  maxPages: number;
  getNextPageParam: (lastPage: SessionPage, pages: SessionPage[]) => string | undefined;
};

function readStoredOptions(options: object): StoredOptions {
  return options as unknown as StoredOptions;
}

/**
 * One page of the retention walk. The walker serves both session lists, so a
 * page carries the stored list (`cliSessions`) and the search results
 * (`results`); `readRows` picks the one the builder under test produces.
 */
type RetentionWalkPage = {
  cliSessions: { session_id: string }[];
  results: { session_id: string }[];
  nextCursor: string;
};

/**
 * Drive a builder's real options through React Query's infinite-query
 * behavior, paging forward past the retention bound. React Query trims index 0
 * of the pages array on a forward fetch (`addToEnd`), and index 0 is page one —
 * the newest page — so this walk is what proves the head stays cached.
 */
async function walkPastRetentionBound(
  options: StoredOptions,
  readRows: (page: RetentionWalkPage) => { session_id: string }[]
) {
  const queryClient = new QueryClient();
  let fetched = 0;
  const observer = new InfiniteQueryObserver<RetentionWalkPage>(queryClient, {
    queryKey: ['session-history-retention'],
    initialPageParam: 'cursor-0',
    // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
    queryFn: async ({ pageParam }: { pageParam: unknown }) => {
      const index = Number(String(pageParam).replace('cursor-', ''));
      fetched += 1;
      const rows = [{ session_id: `ses-${index}` }];
      return { cliSessions: rows, results: rows, nextCursor: `cursor-${index + 1}` };
    },
    getNextPageParam: options.getNextPageParam,
    maxPages: options.maxPages,
    staleTime: Infinity,
    retry: false,
  });
  // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
  const unsubscribe = observer.subscribe(() => {});

  await observer.refetch();
  for (let loaded = 1; loaded <= SESSION_HISTORY_MAX_PAGES + 2; loaded += 1) {
    // eslint-disable-next-line no-await-in-loop -- each page's cursor is the previous page's result.
    await observer.fetchNextPage();
  }

  const result = observer.getCurrentResult();
  const ids = (result.data?.pages ?? []).flatMap(page =>
    readRows(page).map(session => session.session_id)
  );
  unsubscribe();
  return { ids, fetched, hasNextPage: result.hasNextPage };
}

describe('newest-first session paging at the retention bound', () => {
  it('refuses the page after the bound in the stored history query', () => {
    const { getNextPageParam } = readStoredOptions(
      buildStoredSessionsQueryOptions(createTrpcStub(echoInfiniteQueryOptions), {})
    );
    const page: SessionPage = { cliSessions: [], nextCursor: 'cursor-1' };
    const atBound = Array.from({ length: SESSION_HISTORY_MAX_PAGES }, () => page);
    const belowBound = atBound.slice(0, SESSION_HISTORY_MAX_PAGES - 1);

    expect(getNextPageParam(page, belowBound)).toBe('cursor-1');
    expect(getNextPageParam(page, atBound)).toBeUndefined();
  });

  it('refuses the page after the bound in the search query', () => {
    const searchOptions = buildAgentSessionSearchQueryOptions(
      createSearchTrpcStub(echoInfiniteQueryOptions),
      { searchQuery: 'hello' }
    ) as unknown as { getNextPageParam: (lastPage: unknown, pages: unknown[]) => unknown };
    const page = { results: [], nextCursor: 30 };
    const atBound = Array.from({ length: SESSION_HISTORY_MAX_PAGES }, () => page);
    const belowBound = atBound.slice(0, SESSION_HISTORY_MAX_PAGES - 1);

    expect(searchOptions.getNextPageParam(page, belowBound)).toBe(30);
    expect(searchOptions.getNextPageParam(page, atBound)).toBeUndefined();
  });

  it('keeps page one cached when the list pages past the bound', async () => {
    const { ids, fetched, hasNextPage } = await walkPastRetentionBound(
      readStoredOptions(
        buildStoredSessionsQueryOptions(createTrpcStub(echoInfiniteQueryOptions), {})
      ),
      page => page.cliSessions
    );

    expect(ids[0]).toBe('ses-0');
    expect(ids).toHaveLength(SESSION_HISTORY_MAX_PAGES);
    expect(fetched).toBe(SESSION_HISTORY_MAX_PAGES);
    expect(hasNextPage).toBe(false);
  });

  it('keeps the first search page cached when the results page past the bound', async () => {
    const searchOptions = buildAgentSessionSearchQueryOptions(
      createSearchTrpcStub(echoInfiniteQueryOptions),
      { searchQuery: 'hello' }
    ) as unknown as StoredOptions;
    const { ids, fetched, hasNextPage } = await walkPastRetentionBound(
      searchOptions,
      page => page.results
    );

    expect(ids[0]).toBe('ses-0');
    expect(ids).toHaveLength(SESSION_HISTORY_MAX_PAGES);
    expect(fetched).toBe(SESSION_HISTORY_MAX_PAGES);
    expect(hasNextPage).toBe(false);
  });
});
