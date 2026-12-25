import { type QueryFunction, type QueryKey } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { isMissingQueryProcedureError } from '@/lib/trpc-error';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** One page of the personal deduction history the credit history merges in. */
export type CreditDeductionHistoryPage = RouterOutputs['user']['getCreditDeductionHistory'];

/**
 * The deductions read, with a server that predates the procedure answering an
 * empty first page.
 *
 * `getCreditDeductionHistory` is newer than the app: a server from before it
 * rejects the path. A missing-procedure answer on page one means the server
 * has no paged deduction history to read, so it resolves as an empty page and
 * the screen still lists the purchases and grants it did load. A later page
 * rethrows — its cursor came from a server that does have the procedure — and
 * every other failure is rethrown unchanged, so the screen's own
 * classification still sees it.
 */
export function creditDeductionHistoryQueryFn<TQueryKey extends QueryKey, TPageParam>(
  read: QueryFunction<CreditDeductionHistoryPage, TQueryKey, TPageParam>
): QueryFunction<CreditDeductionHistoryPage, TQueryKey, TPageParam> {
  return async context => {
    try {
      return await read(context);
    } catch (error) {
      const pageParam: unknown = context.pageParam;
      if (pageParam === undefined && isMissingQueryProcedureError(error)) {
        // A fresh page per answer: this value is cached, and two accounts must
        // never share one mutable array.
        return { deductions: [], hasMore: false, nextCursor: null };
      }
      throw error;
    }
  };
}
