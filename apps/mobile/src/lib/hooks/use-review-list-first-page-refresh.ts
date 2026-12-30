import { onlineManager, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { useTRPC } from '@/lib/trpc';
import {
  buildReviewListQueryKey,
  fetchReviewListPage,
  mergeReviewFirstPage,
  type ReviewListData,
  selectReviewFirstPageAction,
} from './use-code-reviews';

/**
 * Per-client sequence of reconciliation attempts, keyed by the list query key.
 * A foreground/focus trigger can overlap another reconciliation; only the
 * latest attempt may write to the cache or publish a failure.
 */
const reconcileAttempts = new WeakMap<QueryClient, Map<string, object>>();

type ReconcileAttempt = {
  isCurrent: () => boolean;
  finish: () => void;
};

function beginReconcileAttempt(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[]
): ReconcileAttempt {
  const key = JSON.stringify(listQueryKey);
  let attempts = reconcileAttempts.get(queryClient);
  if (attempts === undefined) {
    attempts = new Map();
    reconcileAttempts.set(queryClient, attempts);
  }
  // A unique token per attempt: deleting the key on finish cannot let a later
  // attempt reuse an earlier attempt's identity and un-supersede it.
  const token = {};
  attempts.set(key, token);
  return {
    isCurrent: () => attempts.get(key) === token,
    finish: () => {
      if (attempts.get(key) === token) {
        attempts.delete(key);
      }
    },
  };
}

/**
 * Publish a failed reconciliation on the list query through React Query's own
 * failure path, so the query enters its error state (keeping the cached pages)
 * and `QueryCache.onError` runs the app's auth, permission-denied, and
 * reporting handlers.
 */
async function publishReconcileFailure(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  error: unknown
): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey: listQueryKey, exact: true });
  // An authoritative fetch already in flight owns this query's outcome.
  if (query === undefined || query.state.fetchStatus === 'fetching') {
    return;
  }
  if (query.state.fetchStatus === 'paused') {
    await queryClient.cancelQueries({ queryKey: listQueryKey, exact: true });
    const current = queryClient.getQueryCache().find({ queryKey: listQueryKey, exact: true });
    if (current !== query || current.state.fetchStatus !== 'idle') {
      return;
    }
  }
  const previousOptions = query.options;
  try {
    await queryClient.query({
      queryKey: listQueryKey,
      queryFn: () => Promise.reject(error as Error),
      networkMode: 'always',
      retry: false,
      staleTime: 0,
    });
  } catch {
    // The refusal is the outcome being published; its rejection is expected.
  } finally {
    if (queryClient.getQueryCache().find({ queryKey: listQueryKey, exact: true }) === query) {
      query.setOptions(previousOptions);
    }
  }
}

/**
 * Mark the exact list query stale without starting a fetch. A later mount then
 * refetches it, while an active observer's full refetch still replaces the
 * cached pages on delivery.
 */
async function markReviewListStale(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[]
): Promise<void> {
  await queryClient.invalidateQueries({
    queryKey: listQueryKey,
    exact: true,
    refetchType: 'none',
  });
}

/**
 * Mark the exact list query stale and refetch it so every retained page stays
 * consistent. Marking stale happens first so an unmounted query still refetches
 * on its next mount even though `refetchQueries` only targets active observers.
 */
async function refetchExactReviewList(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[]
): Promise<void> {
  const stale = markReviewListStale(queryClient, listQueryKey);
  await queryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
  await stale;
}

/**
 * Refresh every retained page of the exact review list after a mutation.
 * Mutations can change an existing row's status in place without shifting the
 * page-one row-ID boundary, so page-one reconciliation would leave later cached
 * pages stale.
 */
export async function refreshReviewListPages(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[]
): Promise<void> {
  const attempt = beginReconcileAttempt(queryClient, listQueryKey);
  try {
    if (attempt.isCurrent()) {
      await refetchExactReviewList(queryClient, listQueryKey);
    }
  } catch {
    // A failed mutation refresh must not reject the mutation lifecycle; the
    // query was marked stale first, so the next mount still refetches it.
  } finally {
    attempt.finish();
  }
}

/**
 * Reconcile the cached review list with a fresh page one when the app returns
 * to the foreground or the route regains focus.
 *
 * With multiple retained pages, fetch only the first page (no cursor) and merge
 * it into page one when the row-ID boundary is unchanged, leaving later pages
 * untouched. When the boundary shifted, or fewer than two pages are retained,
 * mark the exact list query stale and refetch it so cursor pages stay
 * contiguous and an unmounted list refetches on its next mount. Failures are
 * published on the list query (and routed through `QueryCache.onError`) while
 * the cached pages stay in place, so the screen shows its stale/offline notice
 * and Retry.
 * Failure publication runs even when a newer cache write such as the page-one
 * probe landed during the request: a failed query fetch keeps its cached data,
 * so the newer rows stay while the refusal still reaches the cache handlers. A
 * superseded attempt, or a successful refresh racing a newer cache write,
 * leaves the newer data untouched.
 */
export async function reconcileReviewListFirstPage(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  scope: string
): Promise<void> {
  const attempt = beginReconcileAttempt(queryClient, listQueryKey);
  try {
    const existing = queryClient.getQueryData<ReviewListData>(listQueryKey);
    const reconciledInPlace =
      existing != null && existing.pages.length > 1 && existing.pageParams[0] === undefined;
    if (!reconciledInPlace) {
      if (attempt.isCurrent()) {
        await refetchExactReviewList(queryClient, listQueryKey);
      }
      return;
    }
    if (!onlineManager.isOnline()) {
      // Let React Query's online manager hold the list query paused instead of
      // firing a direct request that bypasses the offline state; the reconnect
      // path refreshes the retained query.
      void markReviewListStale(queryClient, listQueryKey);
      void queryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
      return;
    }
    const result = await fetchReviewListPage(scope).then(
      page => ({ ok: true as const, page }),
      (error: unknown) => ({ ok: false as const, error })
    );
    if (!result.ok) {
      if (attempt.isCurrent()) {
        await publishReconcileFailure(queryClient, listQueryKey, result.error);
      }
      return;
    }
    const { page } = result;
    if (!attempt.isCurrent()) {
      return;
    }
    if (!page.success) {
      await publishReconcileFailure(queryClient, listQueryKey, new Error(page.error));
      return;
    }
    const current = queryClient.getQueryData<ReviewListData>(listQueryKey);
    if (current !== existing) {
      // A newer writer (another refresh or the page-one probe) landed while
      // this request was in flight; do not overwrite it with this response.
      return;
    }
    if (selectReviewFirstPageAction(current, page) === 'refetch') {
      await refetchExactReviewList(queryClient, listQueryKey);
      return;
    }
    queryClient.setQueryData<ReviewListData>(listQueryKey, cache =>
      mergeReviewFirstPage(cache, page)
    );
  } catch {
    // A failed reconciliation must not reject the lifecycle refresh; the cache
    // keeps its retained pages for the next attempt.
  } finally {
    attempt.finish();
  }
}

export function useReviewListFirstPageRefresh(scope: string): () => Promise<void> {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listKey = useMemo<readonly unknown[]>(
    () => buildReviewListQueryKey(trpc, scope),
    [trpc, scope]
  );
  return useCallback(
    () => reconcileReviewListFirstPage(queryClient, listKey, scope),
    [queryClient, listKey, scope]
  );
}
