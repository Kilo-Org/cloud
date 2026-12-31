import { type QueryClient } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type useTRPC } from '@/lib/trpc';
import { type CreditStorefront } from './storefront';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The backend response for one storefront's credit-pack catalog. */
export type BackendStoreCreditProductsResponse = RouterOutputs['credits']['getMobileStoreProducts'];

export type BackendStoreCreditProduct = BackendStoreCreditProductsResponse['products'][number];

/** The recovery inputs both credit-pack purchase owners derive from the catalog. */
type StoreCreditRecoveryCatalog = {
  appAccountToken: string;
  appleProductIds: string[];
  googleProductIds: string[];
};

/**
 * Derives the account token and store SKU lists every credit-pack recovery path
 * matches against. `recoveryGoogleProductIds` is the legacy Play catalog, so an
 * explicit array (even empty) wins over the products' own Google ids.
 */
export function getStoreCreditRecoveryCatalog(
  catalog: BackendStoreCreditProductsResponse | undefined
): StoreCreditRecoveryCatalog {
  return {
    appAccountToken: catalog?.appAccountToken ?? '',
    appleProductIds: catalog?.products.map(product => product.appleProductId) ?? [],
    googleProductIds:
      catalog?.recoveryGoogleProductIds ??
      catalog?.products.map(product => product.googleProductId) ??
      [],
  };
}

/**
 * The store credit catalog query options shared by every caller of
 * `getMobileStoreProducts`. Callers layer their own `enabled`/`staleTime` on
 * top; the procedure input itself must stay identical across purchase paths.
 */
export function getStoreCreditCatalogQueryOptions(trpc: ReturnType<typeof useTRPC>) {
  return trpc.credits.getMobileStoreProducts.queryOptions({ supportsCreditExpiry: true });
}

/**
 * Invalidates the balance and credit queries a completed purchase changes.
 * Callers decide whether to await it; rejections propagate to the caller.
 */
export async function invalidateCreditPurchaseQueries(
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries(trpc.user.getContextBalance.pathFilter()),
    queryClient.invalidateQueries(trpc.user.getCreditBlocks.pathFilter()),
    queryClient.invalidateQueries(trpc.user.getCreditSummary.pathFilter()),
  ]);
}

/**
 * A store product as the native SDK returns it: the store's product id plus its
 * localized price. This app never reads the SDK's own title or description for
 * credits — the screen renders backend copy.
 */
export type StoreCreditProductListing = {
  id: string;
  displayPrice: string;
};

/**
 * Options for one store product fetch.
 *
 * `signal` aborts once the caller's bounded call has settled without an answer.
 * A store that already missed the deadline stays silent for every further call,
 * and the SDK has no cancellation, so whoever would retry has to check this
 * before asking again.
 */
export type StoreProductFetchOptions = { signal?: AbortSignal };

/**
 * One backend credit pack joined with the store product that sells it. The
 * store fields are `null` when the store does not sell that pack: unlike the
 * Kilo Pass join, every backend pack is kept so the four preset amounts always
 * render.
 */
export type StoreCreditProduct = {
  backend: BackendStoreCreditProduct;
  storeProductId: string | null;
  displayPrice: string | null;
};

export function getStoreCreditExpiryMessageKey(
  product: BackendStoreCreditProduct,
  storefront: CreditStorefront
) {
  if (storefront === 'app_store') {
    return 'credits.appStoreExpiry';
  }
  if (product.creditExpiryPolicy === 'one_year') {
    return 'credits.playOneYearExpiry';
  }
  if (product.creditExpiryPolicy === 'never') {
    return 'credits.playNonexpiring';
  }
  return undefined;
}

export type StoreCreditExpiryCaption = {
  /** The one sentence the pack group states for every pack it lists. */
  key: 'credits.appStoreExpiry' | 'credits.playOneYearExpiry' | 'credits.playNonexpiring';
  /** Whether the packs this sentence describes expire. */
  expires: boolean;
};

/**
 * The one credit-expiry policy the pack group states below its rows, or
 * `undefined` when the rows do not share one.
 *
 * A backend catalog is uniform — `getMobileCreditProducts` in
 * `apps/web/src/lib/credits/store-products.ts` gives every pack the same
 * policy — so one sentence describes the whole group. A mixed catalog, or a
 * pack the backend gave no policy, has no single sentence to state: one
 * caption would misdescribe the packs it does not cover, so the group draws
 * none and each row's accessible label still carries its own policy sentence.
 */
export function getStoreCreditExpiryCaption(
  products: readonly BackendStoreCreditProduct[],
  storefront: CreditStorefront
): StoreCreditExpiryCaption | undefined {
  const stated = products.map(product => getStoreCreditExpiryMessageKey(product, storefront));
  const [first] = stated;
  if (first === undefined || stated.some(key => key !== first)) {
    return undefined;
  }
  return { key: first, expires: first === 'credits.playOneYearExpiry' };
}

const EMPTY_STORE_CREDIT_PRODUCTS: StoreCreditProduct[] = [];

export function joinStoreCreditProducts(params: {
  /**
   * Part of the loader contract this mirrors from the Kilo Pass join. The
   * joined row intentionally omits it: the purchase flow reads the account
   * token from the backend query response, not from each pack.
   */
  appAccountToken: string;
  backendProducts: readonly BackendStoreCreditProduct[];
  storeProducts: readonly StoreCreditProductListing[];
  /** Which storefront the SKUs came from; the join key differs per store. */
  storefront: CreditStorefront;
}): StoreCreditProduct[] {
  const storeById = new Map(params.storeProducts.map(product => [product.id, product]));
  const joinKey = params.storefront === 'play' ? 'googleProductId' : 'appleProductId';

  return params.backendProducts.map(backend => {
    const storeProduct = storeById.get(backend[joinKey]);

    return {
      backend,
      storeProductId: storeProduct?.id ?? null,
      displayPrice: storeProduct?.displayPrice ?? null,
    };
  });
}

/**
 * Both error inputs are catalog keys, never translated text: the screen
 * translates them. `storeErrorMessage` is the store-connection bound the hook
 * arms; `queryErrorMessage` is the loader's authored key.
 */
export function getStoreCreditProductsState(params: {
  data: readonly StoreCreditProduct[] | undefined;
  isError: boolean;
  storeErrorMessage: string | null;
  queryErrorMessage: string | null;
}) {
  const isError = params.storeErrorMessage !== null || params.isError;
  const hasStorePrices = params.data?.some(product => product.storeProductId !== null) ?? false;

  return {
    products: isError ? EMPTY_STORE_CREDIT_PRODUCTS : (params.data ?? EMPTY_STORE_CREDIT_PRODUCTS),
    isError,
    errorMessageKey: params.storeErrorMessage ?? params.queryErrorMessage,
    // True when the store failed to answer or priced no pack at all. A partial
    // answer leaves the packs renderable, so it is not unavailable.
    storeUnavailable:
      params.storeErrorMessage !== null ||
      params.queryErrorMessage !== null ||
      (params.data !== undefined && !hasStorePrices),
  };
}
