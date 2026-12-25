import { type QueryClient, useQueryClient } from '@tanstack/react-query';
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
 * Reconcile the cached review list with a fresh page one when the app returns
 * to the foreground or the route regains focus.
 *
 * With multiple retained pages, fetch only offset 0 and merge it into page one
 * when the row-ID boundary is unchanged, leaving later pages untouched. When
 * the boundary shifted, or fewer than two pages are retained, refetch the exact
 * active list query so page offsets stay contiguous. Failures resolve cleanly
 * and preserve the cached pages; a later refresh retries.
 */
export async function reconcileReviewListFirstPage(
  queryClient: QueryClient,
  listQueryKey: readonly unknown[],
  scope: string
): Promise<void> {
  try {
    const existing = queryClient.getQueryData<ReviewListData>(listQueryKey);
    const reconciledInPlace =
      existing != null && existing.pages.length > 1 && existing.pageParams[0] === 0;
    if (!reconciledInPlace) {
      await queryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
      return;
    }
    const page = await fetchReviewListPage(scope, 0);
    if (!page.success) {
      return;
    }
    const current = queryClient.getQueryData<ReviewListData>(listQueryKey);
    if (selectReviewFirstPageAction(current, page) === 'refetch') {
      await queryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
      return;
    }
    queryClient.setQueryData<ReviewListData>(listQueryKey, cache =>
      mergeReviewFirstPage(cache, page)
    );
  } catch {
    // A failed reconciliation must not reject the lifecycle refresh; the cache
    // keeps its retained pages for the next attempt.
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
