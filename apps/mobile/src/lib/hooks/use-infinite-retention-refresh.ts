import { onlineManager, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { reconcileFirstPage, retryFailedInfiniteFirstPage } from '@/lib/query/infinite-retention';

import { useManualRefresh } from './use-manual-refresh';

type UseInfiniteRetentionRefreshOptions = {
  /** Exact key of the infinite query entry this screen observes. */
  queryKey: readonly unknown[];
  /** Key or prefix reconciled on mount and reconnect. */
  reconcileKey: readonly unknown[];
  /** Procedure path reconciled on pull-to-refresh. */
  refreshKey: readonly unknown[];
  /** Match only `reconcileKey` itself instead of every key under its prefix. */
  exact?: boolean;
  /** Reconcile a cached entry only while it is stale. */
  staleOnly?: boolean;
  /** Whether the screen may reconcile its read. */
  enabled?: boolean;
};

/**
 * Shared reconnect and pull-to-refresh lifecycle for a retention-bounded
 * infinite list: page-one reconciliation over retained rows, a one-page retry
 * after a failed cold open, and the failure toast when a pull settles in error.
 */
export function useInfiniteRetentionRefresh({
  queryKey,
  reconcileKey,
  refreshKey,
  exact = false,
  staleOnly = false,
  enabled = true,
}: UseInfiniteRetentionRefreshOptions): [boolean, () => void] {
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  const reconcile = useCallback(() => {
    void reconcileFirstPage(queryClient, reconcileKey, exact ? { exact: true } : {});
  }, [exact, queryClient, reconcileKey]);

  // Returning to a cached screen or changing category reads the server, and
  // reads one page of it. The reconcile keeps the retained rows until that page
  // arrives, so a paused or failed refresh never blanks the list; a cold open
  // has nothing cached, so its own page-one fetch is left alone.
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    const cache = queryClient.getQueryCache();
    if (staleOnly) {
      const entry = cache.find({ queryKey, exact: true });
      if (entry?.state.data !== undefined && entry.isStale()) {
        reconcile();
      }
    } else {
      reconcile();
    }
    return onlineManager.subscribe(online => {
      if (!online) {
        return;
      }
      const entry = cache.find({ queryKey, exact: true });
      if (entry === undefined) {
        return;
      }
      if (entry.state.data !== undefined) {
        // A reconnect over retained pages is the same refresh as a reopen: page
        // one replaces the pages only when it arrives, so the rows stay put.
        if (!staleOnly || entry.isStale()) {
          reconcile();
        }
        return;
      }
      if (entry.state.status !== 'error') {
        // A first load still in flight is left to finish; retrying here would
        // cancel or duplicate the request the screen is already waiting on.
        return;
      }
      void retryFailedInfiniteFirstPage(entry);
    });
  }, [enabled, queryClient, queryKey, reconcile, staleOnly]);

  // A retained page is a keyset window that only stays contiguous with the page
  // above it while page one's newest row is unchanged, so a pull collapses the
  // list and reloads from the newest row on the procedure path.
  const refresh = useCallback(async () => {
    await reconcileFirstPage(queryClient, refreshKey);
    return { isError: queryClient.getQueryState(queryKey)?.status === 'error' };
  }, [queryClient, queryKey, refreshKey]);

  return useManualRefresh(refresh, t('common.couldNotRefresh'));
}
