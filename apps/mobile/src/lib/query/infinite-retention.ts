import { partialMatchKey, type Query, type QueryClient, skipToken } from '@tanstack/react-query';

/** The query-client surface the page-one reconcile relies on. */
export type ReconcileQueryClient = Pick<
  QueryClient,
  'getQueryCache' | 'invalidateQueries' | 'removeQueries'
>;

/**
 * The default number of pages an infinite query keeps in memory.
 *
 * Bounded retention keeps long-lived session and findings lists from growing
 * without limit while a user pages through them.
 */
export const INFINITE_QUERY_MAX_PAGES = 5;

/**
 * Merge the retention bound into an infinite-query options object.
 *
 * Returns the same options with a numeric `maxPages` added, so every
 * in-scope owner states the same retention contract.
 */
export function withInfiniteRetention<T extends object>(
  options: T,
  maxPages: number = INFINITE_QUERY_MAX_PAGES
): T & { maxPages: number } {
  return { ...options, maxPages };
}

/**
 * Whether an infinite list may load another page under its retention bound.
 *
 * A newest-first list has to reach its bound by refusing the next page, not by
 * letting `maxPages` trim: a forward fetch runs `addToEnd`, which drops index 0
 * of the pages array once the bound is exceeded, and index 0 is page one — the
 * newest page. Fold this into `getNextPageParam` so the cursor ends at the
 * bound, every loaded page stays cached, and the newest rows stay reachable.
 */
export function hasRetentionBudget(
  pageCount: number,
  maxPages: number = INFINITE_QUERY_MAX_PAGES
): boolean {
  return pageCount < maxPages;
}

/**
 * The next cursor for a newest-first infinite list that reports `hasMore`.
 *
 * Returns the cursor only while the list still has retention budget, so a
 * forward fetch never exceeds `maxPages` and never trims page one. Once the
 * bound is reached the cursor is withheld and the retained pages stay cached.
 */
export function getNextRetainedPageParam(
  lastPage: { hasMore: boolean; nextCursor: string | null },
  pages: readonly unknown[],
  maxPages: number = INFINITE_QUERY_MAX_PAGES
): string | undefined {
  return lastPage.hasMore && hasRetentionBudget(pages.length, maxPages)
    ? (lastPage.nextCursor ?? undefined)
    : undefined;
}

/**
 * Whether a list stopped at the retention bound rather than at the end of its
 * history.
 *
 * The bound is reached by refusing the next page while the server still reports
 * older rows, so a list with no further page to load looks the same whether the
 * cursor was withheld by the bound or the server had nothing left. The last
 * loaded page carries the server's answer (`hasMore`), so this predicate
 * recovers the distinction: a list at the bound whose last page still reports
 * more is retention-limited, and a surface can say so instead of presenting the
 * truncated history as complete.
 */
export function stoppedAtRetentionBound(
  pageCount: number,
  serverHasMore: boolean,
  maxPages: number = INFINITE_QUERY_MAX_PAGES
): boolean {
  return serverHasMore && !hasRetentionBudget(pageCount, maxPages);
}

/**
 * A page-one refetch is one page from the start. `infiniteQueryBehavior` reads
 * the page count from the options, and without it a plain refetch re-requests
 * every retained page (up to the retention bound).
 *
 * The option is only typed on `queryClient.infiniteQuery`, so it joins the
 * fetch options by spread rather than as a written property.
 */
const FIRST_PAGE_ONLY = { pages: 1 };

/**
 * Queries with a page-one fetch started by this module still in flight.
 *
 * `query.fetch` takes the one-page override as a per-fetch argument, so callers
 * that later inspect an in-flight fetch cannot recover that intent from
 * `query.options`. Counting active fetches per query tells them a reconcile is
 * fetching page one even while retained pages remain cached.
 */
const firstPageFetchCounts = new WeakMap<Query, number>();

function beginFirstPageFetch(query: Query): () => void {
  const count = (firstPageFetchCounts.get(query) ?? 0) + 1;
  firstPageFetchCounts.set(query, count);
  return () => {
    const remaining = (firstPageFetchCounts.get(query) ?? 1) - 1;
    if (remaining > 0) {
      firstPageFetchCounts.set(query, remaining);
    } else {
      firstPageFetchCounts.delete(query);
    }
  };
}

/**
 * Track a page-one fetch only when `query.fetch` will actually start one, or
 * will join a fetch this module already tracks as page one.
 *
 * `query.fetch` joins any in-flight fetch when `cancelRefetch` is not set, so
 * an existing focus/stale refetch over retained pages is not a page-one fetch.
 * Marking it as one would tell callers to cancel it and replay a page-one
 * reconcile, replacing the retained pages with page one.
 */
function beginStartedFirstPageFetch(query: Query): (() => void) | null {
  if (query.state.fetchStatus !== 'idle' && !hasInFlightFirstPageFetch(query)) {
    return null;
  }
  return beginFirstPageFetch(query);
}

/** Whether a page-one fetch started by this module is in flight for `query`. */
export function hasInFlightFirstPageFetch(query: Query): boolean {
  return (firstPageFetchCounts.get(query) ?? 0) > 0;
}

/**
 * Which page param produced a rejected infinite-query fetch.
 *
 * `infiniteQueryBehavior` refetches every retained page and rejects the whole
 * fetch when any page fails, without saying which page failed. A WeakMap keeps
 * the page tag off the error's own shape and lets it be collected with the
 * error.
 */
const failedPageParams = new WeakMap<object, unknown>();

/** Remember the page a rejected fetch came from before rethrowing it. */
export function tagInfiniteQueryPageError<T>(error: T, pageParam: unknown): T {
  if (error instanceof Object) {
    failedPageParams.set(error, pageParam);
  }
  return error;
}

/** Whether a tagged failure came from a page after the first page. */
export function isLaterInfinitePageError(error: unknown, firstPageParam: unknown): boolean {
  return (
    error instanceof Object &&
    failedPageParams.has(error) &&
    failedPageParams.get(error) !== firstPageParam
  );
}

/**
 * Whether a cached entry is an infinite query at all, and the start cursor it
 * carries. Only infinite queries have `initialPageParam`; the shared
 * `QueryOptions` type does not declare it, so the property decides. Its value
 * cannot decide on its own: `undefined` is a legitimate page param for a
 * cursor list.
 */
type InitialPageParamProbe = { present: false } | { present: true; value: unknown };

function readInitialPageParam(query: Query): InitialPageParamProbe {
  const options: unknown = query.options;
  if (!(options instanceof Object) || Array.isArray(options) || !('initialPageParam' in options)) {
    return { present: false };
  }
  return { present: true, value: (options as { initialPageParam?: unknown }).initialPageParam };
}

type RetainedInfiniteData = { pages: unknown[]; pageParams: unknown[] };

type ReconcilableInfiniteQuery = {
  data: RetainedInfiniteData;
  initialPageParam: { present: true; value: unknown };
};

function readRetainedInfiniteData(data: unknown): RetainedInfiniteData | null {
  if (
    !(data instanceof Object) ||
    Array.isArray(data) ||
    !('pages' in data) ||
    !('pageParams' in data)
  ) {
    return null;
  }
  const { pages, pageParams } = data as { pages?: unknown; pageParams?: unknown };
  if (!Array.isArray(pages) || !Array.isArray(pageParams)) {
    return null;
  }
  return { pages, pageParams };
}

/**
 * The cached entry's infinite-query parts, or null when the entry is not an
 * infinite query with retained pages. Shared by `isReconcilableInfiniteQuery`
 * and `reconcileEntry` so recovery partitions entries by the same rule the
 * reconcile uses.
 */
function readReconcilableInfiniteQuery(query: Query): ReconcilableInfiniteQuery | null {
  const data = readRetainedInfiniteData(query.state.data);
  if (data === null) {
    return null;
  }
  const initialPageParam = readInitialPageParam(query);
  if (!initialPageParam.present) {
    return null;
  }
  return {
    data,
    initialPageParam,
  };
}

/**
 * Whether a cached entry is an infinite query with retained pages that
 * `reconcileFirstPage` can refresh from page one.
 *
 * Render-error recovery uses this to partition active entries: reconcilable
 * infinite queries are handed to `reconcileFirstPage`, while every other
 * active read takes the plain refetch path. Sharing the detection avoids
 * fetching a reconcilable infinite query twice.
 */
export function isReconcilableInfiniteQuery(query: Query): boolean {
  return readReconcilableInfiniteQuery(query) !== null;
}

/**
 * Build a fetch behavior for a trimmed infinite query that fetches only page
 * one from `initialPageParam` without rewriting `pageParams[0]` in the cached
 * entry.
 *
 * `infiniteQueryBehavior` reads the first page param from the cached
 * `pageParams[0]`. Rewriting the cached cursor before the fetch would expose a
 * page-one cursor beside stale pages: consumers use `pageParams[0]` to tell
 * whether page one is loaded, and would treat an older retained page as page
 * one while the fetch is slow, paused, or failing. Fetching with a one-page
 * behavior keeps the cached entry untouched until page one arrives, so a failed
 * fetch leaves both the retained pages and their cursors in place.
 */
type InfiniteQueryBehavior = NonNullable<Query['options']['behavior']>;
type InfiniteFetchContext = Parameters<NonNullable<InfiniteQueryBehavior['onFetch']>>[0];
type InfiniteFetchOwner = Parameters<NonNullable<InfiniteQueryBehavior['onFetch']>>[1];

function buildFirstPageFetchBehavior(query: Query): InfiniteQueryBehavior | null {
  const reconcilable = readReconcilableInfiniteQuery(query);
  if (
    reconcilable === null ||
    reconcilable.data.pageParams.length === 0 ||
    reconcilable.data.pageParams[0] === reconcilable.initialPageParam.value
  ) {
    return null;
  }
  const initialPageParam = reconcilable.initialPageParam.value;
  return {
    onFetch: (context: InfiniteFetchContext, owner: InfiniteFetchOwner) => {
      const options = context.options;
      const fetchFn = async () => {
        const queryFn = options.queryFn;
        if (queryFn === undefined || queryFn === skipToken) {
          throw new Error('Missing queryFn');
        }
        const queryFnContext = {
          client: context.client,
          queryKey: context.queryKey,
          pageParam: initialPageParam,
          direction: 'forward' as const,
          meta: options.meta,
        };
        Object.defineProperty(queryFnContext, 'signal', {
          enumerable: true,
          get: () => context.signal,
        });
        const page = await queryFn(queryFnContext as never);
        return { pages: [page], pageParams: [initialPageParam] };
      };
      const persister = options.persister;
      context.fetchFn =
        persister === undefined
          ? fetchFn
          : () =>
              persister(
                fetchFn as never,
                {
                  client: context.client,
                  queryKey: context.queryKey,
                  meta: options.meta,
                  signal: context.signal,
                },
                owner
              ) as never;
    },
  };
}

type ReconciledFirstPageFetch = {
  end: () => void;
  cancelRefetch?: boolean;
  joinedUntracked: boolean;
};

function beginReconciledFirstPageFetch(query: Query): ReconciledFirstPageFetch {
  if (query.state.fetchStatus === 'idle' || hasInFlightFirstPageFetch(query)) {
    return { end: beginFirstPageFetch(query), joinedUntracked: false };
  }
  if (query.state.fetchMeta?.fetchMore) {
    // A later-page fetch is not a page-one refresh: cancel it so the page-one
    // fetch starts instead of joining the next-page request and inheriting its
    // multi-page options. That fetch's rejection is expected.
    return { end: beginFirstPageFetch(query), cancelRefetch: true, joinedUntracked: false };
  }
  // Join an untracked multi-page refetch without claiming page-one intent.
  return { end: () => undefined, joinedUntracked: true };
}

async function refetchFirstPage(query: Query): Promise<void> {
  const { end, cancelRefetch, joinedUntracked } = beginReconciledFirstPageFetch(query);
  const fetchOptions = cancelRefetch === undefined ? undefined : { cancelRefetch };
  try {
    const behavior = joinedUntracked ? null : buildFirstPageFetchBehavior(query);
    if (behavior === null) {
      await query.fetch({ ...query.options, ...FIRST_PAGE_ONLY }, fetchOptions);
    } else {
      // The built-in infinite behavior reads the first page param from the
      // cached `pageParams`, so a trimmed query needs this one-page behavior.
      // TanStack only consults `options.behavior` for finite queries, so mark
      // this single fetch as such. Keep those options active for the whole
      // fetch: retries and resumed paused fetches re-read `query.options` on
      // every attempt, and restoring the infinite behavior early would make
      // them fetch from the stale trimmed `pageParams[0]` instead of page one.
      const previousOptions = query.options;
      const customFetchOptions = {
        ...previousOptions,
        ...FIRST_PAGE_ONLY,
        behavior,
        _type: 'finite',
      };
      const fetching = query.fetch(customFetchOptions as never, fetchOptions);
      // `fetch` only applies the new options when it starts the fetch;
      // overlapping calls reuse the in-flight fetch and must not restore or
      // overwrite its options. Keep the one-page options through retries and
      // paused resumes, restoring only if no newer options replaced ours.
      const appliedOptions = query.options;
      const restoreOptions =
        appliedOptions !== previousOptions
          ? () => {
              if (query.options === appliedOptions) {
                query.setOptions(previousOptions);
              }
            }
          : undefined;
      try {
        await fetching;
      } finally {
        restoreOptions?.();
      }
    }
  } catch {
    // A failed page-one refetch keeps the retained pages in place. A reconcile
    // is a refresh, and pull-to-refresh or Retry reports the failure; clearing
    // the rows here would make a failed refresh look like an empty list.
  } finally {
    end();
  }
}

/**
 * Retry page one of a mounted infinite query whose cold open failed, without
 * cancelling a fetch already in flight.
 *
 * A failed reconnect keeps the failure surface as it was; the next reconnect
 * or Retry asks again.
 */
export async function retryFailedInfiniteFirstPage(query: Query): Promise<void> {
  const endFirstPageFetch = beginStartedFirstPageFetch(query);
  try {
    await query.fetch({ ...query.options, ...FIRST_PAGE_ONLY }, { cancelRefetch: false });
  } catch {
    // The next reconnect or Retry asks again.
  } finally {
    endFirstPageFetch?.();
  }
}

async function refetchFiniteEntry(query: Query): Promise<void> {
  try {
    await query.fetch();
  } catch {
    // A failed refresh keeps the cached value and leaves the entry stale.
  }
}

/**
 * Start a mounted entry's page-one refetch, or refetch a mounted finite entry
 * sharing the same prefix.
 *
 * Returns the in-flight refetch, or null when the entry has no observer, when
 * the entry is disabled, or when nothing may fetch it.
 */
function reconcileEntry(queryClient: ReconcileQueryClient, query: Query): Promise<void> | null {
  const reconcilable = readReconcilableInfiniteQuery(query);
  if (reconcilable === null) {
    const initialPageParam = readInitialPageParam(query);
    if (!initialPageParam.present) {
      // Only a finite query sharing the prefix takes the plain refetch path.
      if (query.observers.length === 0 || query.isDisabled()) {
        return null;
      }
      return refetchFiniteEntry(query);
    }
    // An infinite query with no retained pages has either not loaded yet or
    // failed its first load. Retry the mounted, enabled failure so foreground
    // and focus regain recover a cold-load error without tapping Retry; a
    // first load still in flight is left to finish.
    if (query.state.status !== 'error' || query.observers.length === 0 || query.isDisabled()) {
      return null;
    }
    return refetchFirstPage(query);
  }
  if (query.observers.length === 0) {
    // Nothing renders these rows, so the entry goes rather than keeping pages
    // whose next mount would fan out over all of them. Dropping it, instead of
    // emptying its pages, matters: a zero-page success reads as "loaded, and
    // there is nothing" to every consumer, and the read cache would persist
    // that snapshot. A removed entry is simply not loaded until its next mount.
    queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
    return null;
  }
  // A read its observer has not enabled yet (the screen waits on filters, on an
  // organization, or on a session) must not run: `query.fetch` ignores
  // `enabled`, unlike the refetch an invalidation would have started.
  return query.isDisabled() ? null : refetchFirstPage(query);
}

/**
 * Refresh page one of every infinite query under `queryKeyPrefix`, keeping the
 * rows already on screen until that page arrives.
 *
 * A plain `invalidateQueries` on an infinite query refetches every retained
 * page (`infiniteQueryBehavior` starts a fetch of the cached page count), so
 * this used to empty `pages`/`pageParams` first and let the invalidate refill
 * page one. An emptied cache is indistinguishable from a successful empty
 * result: any list reading it painted its "nothing here" state while the
 * refetch was paused by lost connectivity or had failed, and replaced the rows
 * the reader was looking at.
 *
 * So a reconcile is a refresh, not a reset:
 *
 * - The cached pages stay, so a list keeps its rows through a paused or failed
 *   refetch.
 * - The page-one fetch starts at `initialPageParam` without rewriting the
 *   cached `pageParams[0]`. `maxPages` trims from the front, so once a page was
 *   evicted index 0 is no longer page one, and a refetch started from it would
 *   reload the oldest retained page and replace the newest rows with it. The
 *   cached cursors stay untouched until page one arrives, so a slow, paused,
 *   or failed refresh never pairs a page-one cursor with a stale retained page.
 * - The prefix is marked stale without refetching it, so an entry no list is
 *   showing refetches on its next mount.
 * - Each mounted, enabled infinite entry fetches page one from the start; the
 *   pages are replaced only when that page is delivered. Mounted, enabled
 *   finite queries under the prefix refetch normally so a shared-path probe is
 *   not left merely stale.
 * - An infinite entry no list is showing has nothing to keep on screen, so it
 *   is removed and its next mount fetches page one rather than fanning out over
 *   every retained page. Removing it, rather than emptying its pages, keeps "no
 *   rows yet" distinct from "loaded, and empty".
 *
 * The returned promise settles once the page-one fetches settle, so a caller
 * that needs the refresh finished (pull-to-refresh, foreground resume) can
 * await it.
 *
 * By default the prefix partial-matches cached keys, which refreshes every
 * filter variant under one path. Pass `exact: true` when the key carries a
 * filter object whose extra keys on a cached sibling must not be reconciled.
 *
 * Pass `excludeQueryKeys` to skip more specific prefixes: excluded entries are
 * neither marked stale nor refetched, so a regain honors their `staleTime`.
 */
export async function reconcileFirstPage(
  queryClient: ReconcileQueryClient,
  queryKeyPrefix: readonly unknown[],
  options: {
    exact?: boolean;
    excludeQueryKeys?: readonly (readonly unknown[])[];
  } = {}
): Promise<void> {
  const { exact = false, excludeQueryKeys = [] } = options;
  const isExcluded = (queryKey: readonly unknown[]) =>
    excludeQueryKeys.some(excluded => partialMatchKey(queryKey, excluded));
  const entries = queryClient
    .getQueryCache()
    .findAll({ queryKey: queryKeyPrefix, exact })
    .filter(query => !isExcluded(query.queryKey));
  // Mark the prefix stale first: a page-one fetch that succeeds clears its own
  // entry's invalidation, so the rows it delivered are fresh, while an entry no
  // list is showing stays stale and refetches on its next mount.
  const invalidated = queryClient.invalidateQueries({
    queryKey: queryKeyPrefix,
    ...(exact ? { exact: true } : {}),
    refetchType: 'none',
    ...(excludeQueryKeys.length > 0
      ? {
          predicate: (query: { queryKey: readonly unknown[] }) => !isExcluded(query.queryKey),
        }
      : {}),
  });
  const refetches: Promise<void>[] = [];

  for (const query of entries) {
    const refetch = reconcileEntry(queryClient, query);
    if (refetch !== null) {
      refetches.push(refetch);
    }
  }

  await Promise.all([invalidated, ...refetches]);
}
