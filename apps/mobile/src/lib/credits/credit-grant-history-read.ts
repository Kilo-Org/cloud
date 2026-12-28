import { type QueryFunction, type QueryKey } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { isMissingQueryProcedureError } from '@/lib/trpc-error';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** One page of the personal grant history the credit history merges in. */
export type CreditGrantHistoryPage = RouterOutputs['user']['getCreditGrantHistory'];

/**
 * The grants read, with a server that predates the procedure answering an
 * empty page.
 *
 * `getCreditGrantHistory` is newer than the app: a server from before it
 * rejects the path. Read as a permanent not-found, that leaves a grant-only
 * account on a full-screen error with no Retry, so the missing procedure
 * resolves as "no grants" and the history lists the ledger and purchases
 * alone. Every other failure is rethrown unchanged, so the screen's own
 * classification still sees it.
 */
export function creditGrantHistoryQueryFn<TQueryKey extends QueryKey>(
  read: QueryFunction<CreditGrantHistoryPage, TQueryKey>
): QueryFunction<CreditGrantHistoryPage, TQueryKey> {
  return async context => {
    try {
      return await read(context);
    } catch (error) {
      if (isMissingQueryProcedureError(error)) {
        // A fresh page per answer: this value is cached, and two accounts must
        // never share one mutable array.
        return { grants: [], hasMore: false };
      }
      throw error;
    }
  };
}
