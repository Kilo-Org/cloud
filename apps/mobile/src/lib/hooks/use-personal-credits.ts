import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { creditGrantHistoryQueryFn } from '@/lib/credits/credit-grant-history-read';
import { type CreditDeduction, type CreditPurchaseEntry } from '@/lib/credits/credit-history';
import {
  hasRetentionBudget,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** One personal invoice, the same shape the organization invoice screen reads. */
export type PersonalInvoice = RouterOutputs['user']['invoicesPage']['entries'][number];

/**
 * The balance, its blocks, and the deductions the personal credit history
 * shows. The profile credits card reads the same key, so both surfaces share
 * one cache entry and the history opens on what the card already loaded.
 */
export function usePersonalCreditBlocks(enabled: boolean) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.user.getCreditBlocks.queryOptions({}),
    enabled,
    ...SETTLE_WHILE_OFFLINE,
  });
}

/**
 * Build the deduction-history infinite-query options. The server pages by
 * `(createdAt, id)` keyset cursor and reports `hasMore`, so page one starts
 * without a cursor and each next page passes the cursor the server returned.
 */
function buildCreditDeductionHistoryQueryOptions(trpc: ReturnType<typeof useTRPC>) {
  return withInfiniteRetention(
    trpc.user.getCreditDeductionHistory.infiniteQueryOptions(
      {},
      {
        getNextPageParam: (lastPage, pages) =>
          lastPage.hasMore && hasRetentionBudget(pages.length)
            ? (lastPage.nextCursor ?? undefined)
            : undefined,
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

/** Cursor-paginated personal deductions, flattened across loaded pages. */
export function useCreditDeductionHistory(enabled: boolean) {
  const trpc = useTRPC();
  const query = useInfiniteQuery({
    ...buildCreditDeductionHistoryQueryOptions(trpc),
    enabled,
  });

  const pages = query.data?.pages;
  const deductions = useMemo<CreditDeduction[]>(
    () => (pages ?? []).flatMap(page => page.deductions),
    [pages]
  );
  const isRetentionLimited = stoppedAtRetentionBound(
    pages?.length ?? 0,
    pages?.at(-1)?.hasMore === true
  );

  return { query, deductions, hasMore: query.hasNextPage, isRetentionLimited };
}

/**
 * The positive free grants the personal credit history lists. They are their
 * own bounded read, so a screen that never renders history does not fetch them.
 *
 * A server that predates the procedure answers `NOT_FOUND`; that one answer is
 * read as an empty page so a grant-only account still lists its history, while
 * every other failure keeps the screen's own error state (`queryFn` is
 * replaced, the key is not, so the cache entry stays the one the tRPC options
 * name).
 */
export function useCreditGrantHistory(enabled: boolean) {
  const trpc = useTRPC();
  const options = trpc.user.getCreditGrantHistory.queryOptions({});
  const queryFn = options.queryFn;
  return useQuery({
    ...options,
    queryFn: queryFn && creditGrantHistoryQueryFn(queryFn),
    enabled,
    ...SETTLE_WHILE_OFFLINE,
  });
}

/**
 * Build the purchase-history infinite-query options. Kept as a pure builder so
 * the offset paging and the retention bound are testable without mounting the
 * hook.
 *
 * The endpoint pages by offset (`nextCursor` is the next offset), which is the
 * `cursor` input field tRPC's infinite helper injects, so page one starts at 0
 * and each next page passes the offset the server returned.
 */
function buildCreditPurchaseHistoryQueryOptions(trpc: ReturnType<typeof useTRPC>) {
  return withInfiniteRetention(
    trpc.user.getCreditPurchaseHistory.infiniteQueryOptions(
      {},
      {
        getNextPageParam: (lastPage, pages) =>
          lastPage.nextCursor != null && hasRetentionBudget(pages.length)
            ? lastPage.nextCursor
            : undefined,
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

/** Cursor-paginated personal credit purchases, flattened across loaded pages. */
export function useCreditPurchaseHistory(enabled: boolean) {
  const trpc = useTRPC();
  const query = useInfiniteQuery({
    ...buildCreditPurchaseHistoryQueryOptions(trpc),
    enabled,
  });

  const pages = query.data?.pages;
  const entries = useMemo<CreditPurchaseEntry[]>(
    () => (pages ?? []).flatMap(page => page.entries),
    [pages]
  );
  // This page shape has no `hasMore`: the builder refuses the next page at the
  // bound, so a last page that still carries a `nextCursor` means more history
  // sits below the loaded pages.
  const isRetentionLimited = stoppedAtRetentionBound(
    pages?.length ?? 0,
    pages?.at(-1)?.nextCursor != null
  );

  return { query, entries, hasMore: query.hasNextPage, isRetentionLimited };
}

/**
 * Build the personal invoice infinite-query options, mirroring the
 * organization builder: the same fixed one-year period and the same cursor
 * passthrough, so one screen renders either scope.
 */
function buildPersonalInvoicesQueryOptions(trpc: ReturnType<typeof useTRPC>) {
  return withInfiniteRetention(
    trpc.user.invoicesPage.infiniteQueryOptions(
      { period: 'year' },
      {
        getNextPageParam: (lastPage, pages) =>
          lastPage.hasMore && hasRetentionBudget(pages.length)
            ? (lastPage.nextCursor ?? undefined)
            : undefined,
        // A paused first page leaves the skeleton rows with no exit.
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

/** Cursor-paginated invoices for the person's own Stripe customer. */
export function usePersonalInvoicesPage() {
  const trpc = useTRPC();
  const query = useInfiniteQuery(buildPersonalInvoicesQueryOptions(trpc));

  const pages = query.data?.pages;
  const entries = useMemo<PersonalInvoice[]>(
    () => (pages ?? []).flatMap(page => page.entries),
    [pages]
  );

  // `hasNextPage` hides at the retention bound too, so the last page's own
  // `hasMore` is what tells a truncated list from a finished one.
  const isRetentionLimited = stoppedAtRetentionBound(
    pages?.length ?? 0,
    pages?.at(-1)?.hasMore === true
  );

  return { query, entries, hasMore: query.hasNextPage, isRetentionLimited };
}
