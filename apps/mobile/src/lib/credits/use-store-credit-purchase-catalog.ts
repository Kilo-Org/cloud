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
  const invalidateAfterCompletion = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries(trpc.user.getContextBalance.pathFilter()),
      queryClient.invalidateQueries(trpc.user.getCreditBlocks.pathFilter()),
      queryClient.invalidateQueries(trpc.user.getCreditSummary.pathFilter()),
    ]);
  }, [queryClient, trpc]);
  return {
    appAccountToken: catalog?.appAccountToken ?? '',
    creditPackAppleProductIds,
    creditPackGoogleProductIds,
    invalidateAfterCompletion,
  };
}
