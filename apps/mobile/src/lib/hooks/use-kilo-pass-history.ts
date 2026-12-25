import { onlineManager, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';

import { type KiloPassBillingEntry, type KiloPassCreditEntry } from '@/lib/kilo-pass/management';
import {
  hasRetentionBudget,
  reconcileFirstPage,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

/**
 * The paging state a ledger section reads and drives. The screen holds this
 * value so a ledger's first page lands before the page prints; a section that
 * owned it would grow under the first frame and push everything below it.
 */
type KiloPassLedgerQuery = {
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly isFetchingNextPage: boolean;
  readonly isFetchNextPageError: boolean;
  /** The failure the ledger's error state reports; read to tell a terminal one. */
  readonly error: unknown;
  readonly refetch: () => void;
  readonly fetchNextPage: () => void;
};

/** One ledger's first page plus the paging state its section renders. */
export type KiloPassCreditHistory = {
  query: KiloPassLedgerQuery;
  entries: KiloPassCreditEntry[];
  hasMore: boolean;
};

export type KiloPassBillingHistory = {
  query: KiloPassLedgerQuery;
  entries: KiloPassBillingEntry[];
  hasMore: boolean;
};

/**
 * The two Kilo Pass ledger lists are cursor-paged and both are rendered inside
 * one scrolling screen, so each keeps a bounded number of pages and hands the
 * screen one flat list.
 *
 * The first page passes no cursor — the provider lists every invoice from the
 * newest — so `initialPageParam` is null and each next page starts after the
 * last entry the server returned.
 */
function buildKiloPassBillingHistoryQueryOptions(trpc: ReturnType<typeof useTRPC>) {
  return withInfiniteRetention(
    trpc.kiloPass.getBillingHistory.infiniteQueryOptions(
      { limit: 10 },
      {
        getNextPageParam: (lastPage, pages) =>
          lastPage.hasMore && hasRetentionBudget(pages.length)
            ? (lastPage.cursor ?? undefined)
            : undefined,
        ...SETTLE_WHILE_OFFLINE,
        // A stale reopen reconciles page one below instead of letting React
        // Query refetch every retained page one after another.
        refetchOnMount: false,
        refetchOnReconnect: false,
      }
    )
  );
}

function buildKiloPassCreditHistoryQueryOptions(trpc: ReturnType<typeof useTRPC>) {
  return withInfiniteRetention(
    trpc.kiloPass.getCreditHistory.infiniteQueryOptions(
      {},
      {
        getNextPageParam: (lastPage, pages) =>
          lastPage.hasMore && hasRetentionBudget(pages.length)
            ? (lastPage.cursor ?? undefined)
            : undefined,
        ...SETTLE_WHILE_OFFLINE,
        refetchOnMount: false,
        refetchOnReconnect: false,
      }
    )
  );
}

/**
 * A reconnect retry of a cold open asks for page one only. The option is only
 * typed on `queryClient.infiniteQuery`, so it joins the fetch options by spread
 * rather than as a written property.
 */
const FIRST_PAGE_ONLY = { pages: 1 };

/**
 * Reconcile page one when an enabled ledger reopens or reconnects with stale
 * retained pages. Keeping the refresh to page one avoids re-requesting every
 * cached page, and `reconcileFirstPage` leaves the cached rows on screen until
 * the page-one response arrives.
 */
function useReconcileStaleFirstPage(queryKey: readonly unknown[], enabled: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    const entry = queryClient.getQueryCache().find({ queryKey, exact: true });
    if (entry?.state.data !== undefined && entry.isStale()) {
      void reconcileFirstPage(queryClient, queryKey, { exact: true });
    }
    return onlineManager.subscribe(online => {
      if (!online) {
        return;
      }
      const current = queryClient.getQueryCache().find({ queryKey, exact: true });
      if (current === undefined) {
        return;
      }
      if (current.state.data !== undefined) {
        if (current.isStale()) {
          void reconcileFirstPage(queryClient, queryKey, { exact: true });
        }
        return;
      }
      if (current.state.status !== 'error') {
        // A first load still in flight is left to finish; retrying here would
        // cancel or duplicate the request the screen is already waiting on.
        return;
      }
      const retryFirstPage = async () => {
        try {
          await current.fetch({ ...current.options, ...FIRST_PAGE_ONLY }, { cancelRefetch: false });
        } catch {
          // A failed reconnect keeps the failure surface as it was; the next
          // reconnect or Retry asks again.
        }
      };
      void retryFirstPage();
    });
  }, [enabled, queryClient, queryKey]);
}

export function useKiloPassBillingHistory(enabled: boolean): KiloPassBillingHistory {
  const trpc = useTRPC();
  const queryKey = useMemo(
    () => trpc.kiloPass.getBillingHistory.infiniteQueryKey({ limit: 10 }),
    [trpc]
  );
  const query = useInfiniteQuery({
    ...buildKiloPassBillingHistoryQueryOptions(trpc),
    enabled,
  });
  useReconcileStaleFirstPage(queryKey, enabled);

  const pages = query.data?.pages;
  const entries = useMemo<KiloPassBillingEntry[]>(
    () => (pages ?? []).flatMap(page => page.entries),
    [pages]
  );

  return { query, entries, hasMore: query.hasNextPage };
}

export function useKiloPassCreditHistory(enabled: boolean): KiloPassCreditHistory {
  const trpc = useTRPC();
  const queryKey = useMemo(() => trpc.kiloPass.getCreditHistory.infiniteQueryKey({}), [trpc]);
  const query = useInfiniteQuery({
    ...buildKiloPassCreditHistoryQueryOptions(trpc),
    enabled,
  });
  useReconcileStaleFirstPage(queryKey, enabled);

  const pages = query.data?.pages;
  const entries = useMemo<KiloPassCreditEntry[]>(
    () => (pages ?? []).flatMap(page => page.entries),
    [pages]
  );

  return { query, entries, hasMore: query.hasNextPage };
}
