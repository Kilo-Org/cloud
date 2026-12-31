import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useTRPC } from '@/lib/trpc';

/** The store catalog request every credit-purchase path reads. */
export const MOBILE_STORE_CREDIT_PRODUCTS_INPUT = { supportsCreditExpiry: true } as const;

export function useStoreCreditPurchaseCatalog(options: { readonly enabled?: boolean } = {}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const catalogQuery = useQuery({
    ...trpc.credits.getMobileStoreProducts.queryOptions(MOBILE_STORE_CREDIT_PRODUCTS_INPUT),
    enabled: options.enabled ?? true,
  });
  const catalog = catalogQuery.data;
  const creditPackAppleProductIds = useMemo(
    () => catalog?.products.map(product => product.appleProductId) ?? [],
    [catalog]
  );
  const creditPackGoogleProductIds = useMemo(
    () =>
      catalog?.recoveryGoogleProductIds ??
      catalog?.products.map(product => product.googleProductId) ??
      [],
    [catalog]
  );
  // The refresh is best-effort and cosmetic: dispatch all invalidations, wait
  // for them to settle, and never reject on a failed refetch. Callers may still
  // fire-and-forget this.
  const invalidateAfterCompletion = useCallback(async () => {
    const invalidate = (filters: ReturnType<typeof trpc.user.getContextBalance.pathFilter>) => {
      try {
        return Promise.resolve(queryClient.invalidateQueries(filters));
      } catch {
        // One synchronous throw must not skip the remaining invalidations.
        return Promise.resolve();
      }
    };
    await Promise.allSettled([
      invalidate(trpc.user.getContextBalance.pathFilter()),
      invalidate(trpc.user.getCreditBlocks.pathFilter()),
      invalidate(trpc.user.getCreditSummary.pathFilter()),
    ]);
  }, [queryClient, trpc]);
  return {
    appAccountToken: catalog?.appAccountToken ?? '',
    creditPackAppleProductIds,
    creditPackGoogleProductIds,
    invalidateAfterCompletion,
  };
}
