import { useMemo } from 'react';

import {
  getNextRetainedPageParam,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';

/** The shared invoice period for personal and organization invoice lists. */
export const INVOICES_PAGE_PERIOD = 'year' as const;

export type InvoicePage = { hasMore: boolean; nextCursor: string | null };

type InvoicePagingOptions<TPage extends InvoicePage> = {
  getNextPageParam: (lastPage: TPage, pages: TPage[]) => string | undefined;
} & typeof SETTLE_WHILE_OFFLINE;

/**
 * Apply the shared invoice paging contract to a builder's options: refuse the
 * next page at the retention bound, settle while offline, and carry `maxPages`.
 */
export function buildInvoiceInfiniteQueryOptions<
  TPage extends InvoicePage = InvoicePage,
  TOptions extends object = object,
>(
  buildOptions: (pagingOptions: InvoicePagingOptions<TPage>) => TOptions,
  options: { enabled?: boolean } = {}
): TOptions & { maxPages: number } {
  const pagingOptions: InvoicePagingOptions<TPage> = {
    getNextPageParam: (lastPage, pages) => getNextRetainedPageParam(lastPage, pages),
    ...SETTLE_WHILE_OFFLINE,
  };
  const built = buildOptions(pagingOptions);
  return withInfiniteRetention(
    options.enabled === undefined ? built : { ...built, enabled: options.enabled }
  );
}

/**
 * Flatten an invoice infinite query into its entries and expose the shared
 * pagination surface: `hasMore` hides at the retention bound, while
 * `isRetentionLimited` distinguishes a truncated list from a finished one.
 */
type InvoiceQuery = {
  data?: { pages: { entries: unknown[]; hasMore: boolean }[] };
  hasNextPage: boolean;
};

type InvoiceEntry<TQuery extends InvoiceQuery> = NonNullable<
  TQuery['data']
>['pages'][number]['entries'][number];

export function useInvoiceEntriesPage<TQuery extends InvoiceQuery>(query: TQuery) {
  const pages = query.data?.pages;
  const entries = useMemo(
    () => (pages ?? []).flatMap(page => page.entries),
    [pages]
  ) as InvoiceEntry<TQuery>[];
  const isRetentionLimited = stoppedAtRetentionBound(
    pages?.length ?? 0,
    pages?.at(-1)?.hasMore === true
  );

  return { query, entries, hasMore: query.hasNextPage, isRetentionLimited };
}
