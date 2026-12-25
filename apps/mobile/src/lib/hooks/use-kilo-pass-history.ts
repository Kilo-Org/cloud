import { onlineManager, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';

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
        // A stale reopen or reconnect reconciles page one below: React Query's
        // own mount/reconnect refetch walks every retained page one after
        // another.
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
        // A stale reopen or reconnect reconciles page one below: React Query's
        // own mount/reconnect refetch walks every retained page one after
        // another.
        refetchOnMount: false,
        refetchOnReconnect: false,
      }
    )
  );
}

/** A page-one refresh reads one page from the start. */
const FIRST_PAGE_ONLY = { pages: 1 };

/**
 * Whether this render enables a ledger that was disabled on the previous
 * render. React Query's observer refetches a stale query when `enabled` flips
 * from false to true, and that refetch walks every retained page unless the
 * fetch is limited to page one for this one render. Latching the flag keeps
 * StrictMode's double render from clearing it before the observer sees it.
 */
function useEnabledTransitionFirstPage(enabled: boolean): boolean {
  const wasEnabledRef = useRef(enabled);
  const firstEnabledRef = useRef(false);
  if (enabled && !wasEnabledRef.current) {
    firstEnabledRef.current = true;
  }
  wasEnabledRef.current = enabled;
  useEffect(() => {
    firstEnabledRef.current = false;
  }, [enabled]);
  return firstEnabledRef.current;
}

/**
 * Reconcile page one of a ledger when a reopen or reconnect finds stale
 * retained pages. Fresh cached pages stay untouched, and a failed cold load
 * retries its first page on reconnect.
 */
function useKiloPassLedgerReconcile(
  enabled: boolean,
  pathKey: readonly unknown[],
  queryKey: readonly unknown[]
) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    const findQuery = () => queryClient.getQueryCache().find({ queryKey, exact: true });
    const reconcileStalePages = (query: NonNullable<ReturnType<typeof findQuery>>) => {
      if (query.state.data === undefined) {
        return;
      }
      // The observer still carries the disabled options while the effect that
      // enables it has not run, so read staleness from the cached entry rather
      // than from the observer's last result. These ledgers never set a
      // callback staleTime.
      const staleTime = (query.options as { staleTime?: number | 'static' }).staleTime;
      if (!query.isStaleByTime(staleTime)) {
        return;
      }
      // Re-anchors page one and replaces the retained pages only when the page
      // arrives, so rows stay on screen through a slow or failed refresh.
      void reconcileFirstPage(queryClient, pathKey);
    };

    const cached = findQuery();
    if (cached !== undefined) {
      reconcileStalePages(cached);
    }
    return onlineManager.subscribe(online => {
      if (!online) {
        return;
      }
      const query = findQuery();
      if (query === undefined) {
        return;
      }
      if (query.state.data !== undefined) {
        reconcileStalePages(query);
        return;
      }
      if (query.state.status !== 'error') {
        return;
      }
      const retryFirstPage = async () => {
        try {
          // A cold load has no cached pages, so this reads page one.
          await query.fetch(query.options);
        } catch {
          // Keep the failure surface as it was; the next reconnect or Retry
          // asks again.
        }
      };
      void retryFirstPage();
    });
  }, [enabled, pathKey, queryKey, queryClient]);
}

export function useKiloPassBillingHistory(enabled: boolean): KiloPassBillingHistory {
  const trpc = useTRPC();
  const pathKey = useMemo(() => trpc.kiloPass.getBillingHistory.pathFilter().queryKey, [trpc]);
  const queryKey = useMemo(
    () => trpc.kiloPass.getBillingHistory.infiniteQueryKey({ limit: 10 }),
    [trpc]
  );
  const firstPageOnEnable = useEnabledTransitionFirstPage(enabled);
  useKiloPassLedgerReconcile(enabled, pathKey, queryKey);
  const query = useInfiniteQuery({
    ...buildKiloPassBillingHistoryQueryOptions(trpc),
    enabled,
    ...(firstPageOnEnable ? FIRST_PAGE_ONLY : {}),
  });

  const pages = query.data?.pages;
  const entries = useMemo<KiloPassBillingEntry[]>(
    () => (pages ?? []).flatMap(page => page.entries),
    [pages]
  );

  return { query, entries, hasMore: query.hasNextPage };
}

export function useKiloPassCreditHistory(enabled: boolean): KiloPassCreditHistory {
  const trpc = useTRPC();
  const pathKey = useMemo(() => trpc.kiloPass.getCreditHistory.pathFilter().queryKey, [trpc]);
  const queryKey = useMemo(() => trpc.kiloPass.getCreditHistory.infiniteQueryKey({}), [trpc]);
  const firstPageOnEnable = useEnabledTransitionFirstPage(enabled);
  useKiloPassLedgerReconcile(enabled, pathKey, queryKey);
  const query = useInfiniteQuery({
    ...buildKiloPassCreditHistoryQueryOptions(trpc),
    enabled,
    ...(firstPageOnEnable ? FIRST_PAGE_ONLY : {}),
  });

  const pages = query.data?.pages;
  const entries = useMemo<KiloPassCreditEntry[]>(
    () => (pages ?? []).flatMap(page => page.entries),
    [pages]
  );

  return { query, entries, hasMore: query.hasNextPage };
}
