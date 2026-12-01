/* eslint-disable max-lines -- one suite covers the loader's copy keys, its catalog diagnostics, and the three store-call outcomes (failure, deadline, zero-match) */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getAuthoredProductsErrorMessageKey,
  getStoreUnavailableCopyKeys,
  loadStoreCreditProducts,
  NO_MATCHING_CREDIT_PRODUCTS_KEY,
  NO_MATCHING_CREDIT_PRODUCTS_PLAY_KEY,
  STORE_FAILURE_KEY,
  STORE_FAILURE_PLAY_KEY,
  STORE_TIMEOUT_KEY,
  STORE_TIMEOUT_PLAY_KEY,
  type StoreCreditProductsDiagnostics,
  StoreCreditProductsError,
} from './store-products-loader';
import { type BackendStoreCreditProduct, type StoreProductFetchOptions } from './store-products';
import { isStoreDeadlineError } from '@/lib/iap/store-call-deadline';
import { reportAppError } from '@/lib/telemetry/app-error-reporting';
import {
  setBreadcrumbSink,
  setTelemetrySink,
  TELEMETRY_DESCRIPTION_KEY,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';

type FetchStoreProducts = (
  productSkus: string[],
  options?: StoreProductFetchOptions
) => Promise<readonly { id: string; displayPrice: string }[]>;

/** A store that never answers: only the deadline settles this call. */
// eslint-disable-next-line @typescript-eslint/promise-function-async -- a promise that never settles is the scenario under test
function hungStoreCall(): Promise<never> {
  return new Promise<never>(() => undefined);
}

const backendProducts: BackendStoreCreditProduct[] = [
  { amountUsd: 10, appleProductId: 'credits.usd10.v1', googleProductId: 'credits_usd10' },
  { amountUsd: 50, appleProductId: 'credits.usd50.v1', googleProductId: 'credits_usd50' },
  { amountUsd: 100, appleProductId: 'credits.usd100.v1', googleProductId: 'credits_usd100' },
  { amountUsd: 500, appleProductId: 'credits.usd500.v1', googleProductId: 'credits_usd500' },
];

const backendResponse = {
  appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
  products: backendProducts,
};

const APPLE_REQUESTED_IDS = [
  'credits.usd10.v1',
  'credits.usd50.v1',
  'credits.usd100.v1',
  'credits.usd500.v1',
];
const PLAY_REQUESTED_IDS = ['credits_usd10', 'credits_usd50', 'credits_usd100', 'credits_usd500'];

function loadBackendProducts() {
  return vi.fn().mockResolvedValue(backendResponse);
}

/** A store SDK failure: an Error carrying the SDK's own name and code. */
function storeSdkFailure(code: string): Error {
  return Object.assign(new Error('Failed to query product for sku'), {
    name: '[expo-iap]: PurchaseError',
    code,
  });
}

const appStoreFailureDiagnostics: StoreCreditProductsDiagnostics = {
  storefront: 'app_store',
  backendPackCount: 4,
  storeListingCount: 0,
  matchedCount: 0,
  requestedProductIds: APPLE_REQUESTED_IDS,
  returnedProductIds: [],
};

describe('loadStoreCreditProducts', () => {
  it('reads the backend catalog once and requests the storefront ids it drives', async () => {
    const loadBackendProductsMock = loadBackendProducts();
    const fetchStoreProducts = vi
      .fn()
      .mockResolvedValue([{ id: 'credits.usd10.v1', displayPrice: '$10.99' }]);

    const products = await loadStoreCreditProducts({
      storefront: 'app_store',
      fetchStoreProducts,
      loadBackendProducts: loadBackendProductsMock,
    });

    expect(loadBackendProductsMock).toHaveBeenCalledTimes(1);
    expect(fetchStoreProducts).toHaveBeenCalledWith(
      ['credits.usd10.v1', 'credits.usd50.v1', 'credits.usd100.v1', 'credits.usd500.v1'],
      { signal: expect.any(AbortSignal) }
    );
    expect(products).toHaveLength(4);
    expect(products[0]?.displayPrice).toBe('$10.99');
    expect(products[1]?.displayPrice).toBeNull();
  });

  it('requests the Google ids on the Play storefront', async () => {
    const fetchStoreProducts = vi
      .fn()
      .mockResolvedValue([{ id: 'credits_usd10', displayPrice: '€10.99' }]);

    await loadStoreCreditProducts({
      storefront: 'play',
      fetchStoreProducts,
      loadBackendProducts: loadBackendProducts(),
    });

    expect(fetchStoreProducts).toHaveBeenCalledWith(
      ['credits_usd10', 'credits_usd50', 'credits_usd100', 'credits_usd500'],
      { signal: expect.any(AbortSignal) }
    );
  });

  it('surfaces the App Store failure key with the store failure as cause when the store call fails', async () => {
    const storeError = new Error('Failed to query product for sku');

    const failure = await loadStoreCreditProducts({
      storefront: 'app_store',
      fetchStoreProducts: vi.fn().mockRejectedValue(storeError),
      loadBackendProducts: loadBackendProducts(),
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StoreCreditProductsError);
    expect(failure).toMatchObject({ key: STORE_FAILURE_KEY });
    expect((failure as StoreCreditProductsError).cause).toBe(storeError);
    expect((failure as StoreCreditProductsError).diagnostics).toEqual({
      storefront: 'app_store',
      backendPackCount: 4,
      storeListingCount: 0,
      matchedCount: 0,
      requestedProductIds: APPLE_REQUESTED_IDS,
      returnedProductIds: [],
    });
  });

  it('surfaces the Play failure key with the store failure as cause when the store call fails', async () => {
    const storeError = new Error('Failed to query product for sku');

    const failure = await loadStoreCreditProducts({
      storefront: 'play',
      fetchStoreProducts: vi.fn().mockRejectedValue(storeError),
      loadBackendProducts: loadBackendProducts(),
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StoreCreditProductsError);
    expect(failure).toMatchObject({ key: STORE_FAILURE_PLAY_KEY });
    expect((failure as StoreCreditProductsError).cause).toBe(storeError);
    expect((failure as StoreCreditProductsError).diagnostics).toEqual({
      storefront: 'play',
      backendPackCount: 4,
      storeListingCount: 0,
      matchedCount: 0,
      requestedProductIds: PLAY_REQUESTED_IDS,
      returnedProductIds: [],
    });
  });

  // The deadline is not a store answer, so it must not read as a catalog claim
  // and must stay distinguishable from a store that answered with a failure.
  async function deadlineFailure(
    storefront: 'app_store' | 'play',
    fetchStoreProducts: FetchStoreProducts
  ) {
    vi.useFakeTimers();
    try {
      // Attach to the rejection before the clock moves, so the deadline's
      // rejection is never unhandled.
      const settled = (async (): Promise<unknown> => {
        try {
          return await loadStoreCreditProducts({
            storefront,
            fetchStoreProducts,
            loadBackendProducts: loadBackendProducts(),
          });
        } catch (error) {
          return error;
        }
      })();
      // Let the backend answer and the deadline arm before the clock moves.
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(15_000);
      const failure = await settled;
      if (!(failure instanceof StoreCreditProductsError)) {
        throw new Error('expected the loader to reject with a catalog error');
      }
      return failure;
    } finally {
      vi.useRealTimers();
    }
  }

  it('surfaces the App Store timeout key when the store misses the deadline', async () => {
    const fetchStoreProducts = vi.fn<FetchStoreProducts>(hungStoreCall);

    const failure = await deadlineFailure('app_store', fetchStoreProducts);

    expect(failure).toBeInstanceOf(StoreCreditProductsError);
    expect(failure.key).toBe(STORE_TIMEOUT_KEY);
    expect(isStoreDeadlineError(failure.cause)).toBe(true);
    expect(failure.diagnostics).toEqual({
      storefront: 'app_store',
      backendPackCount: 4,
      storeListingCount: 0,
      matchedCount: 0,
      requestedProductIds: APPLE_REQUESTED_IDS,
      returnedProductIds: [],
    });
    // A deadline is a bounded, expected outcome: it reports under its own
    // fingerprint as a warning, never as the error a store failure files as.
    expect(failure[TELEMETRY_DESCRIPTION_KEY]).toEqual({
      level: 'warning',
      fingerprint: ['credit-catalog-query', 'store-timeout', 'app_store'],
      tags: {
        'error.subsystem': 'credits',
        'error.operation': 'load-store-products',
        'credits.storefront': 'app_store',
        'credits.outcome': 'store-timeout',
      },
      contexts: {
        creditCatalogQuery: {
          catalogKey: STORE_TIMEOUT_KEY,
          storefront: 'app_store',
          backendPackCount: 4,
          storeListingCount: 0,
          matchedCount: 0,
          requestedProductIds: APPLE_REQUESTED_IDS,
          returnedProductIds: [],
        },
      },
    });
  });

  it('surfaces the Play timeout key when the store misses the deadline', async () => {
    const fetchStoreProducts = vi.fn<FetchStoreProducts>(hungStoreCall);

    const failure = await deadlineFailure('play', fetchStoreProducts);

    expect(failure.key).toBe(STORE_TIMEOUT_PLAY_KEY);
    expect(isStoreDeadlineError(failure.cause)).toBe(true);
  });

  it('aborts the store call it gave up on, so nothing asks the hung store again', async () => {
    const fetchStoreProducts = vi.fn<FetchStoreProducts>(hungStoreCall);

    await deadlineFailure('play', fetchStoreProducts);

    const signal = fetchStoreProducts.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(true);
  });

  it('surfaces the App Store key with both sides ids when the store prices no pack', async () => {
    const failure = await loadStoreCreditProducts({
      storefront: 'app_store',
      fetchStoreProducts: vi
        .fn()
        .mockResolvedValue([{ id: 'credits.usd250.v1', displayPrice: '$249.99' }]),
      loadBackendProducts: loadBackendProducts(),
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StoreCreditProductsError);
    expect(failure).toMatchObject({ key: NO_MATCHING_CREDIT_PRODUCTS_KEY });
    expect((failure as StoreCreditProductsError).cause).toBeUndefined();
    expect((failure as StoreCreditProductsError).diagnostics).toEqual({
      storefront: 'app_store',
      backendPackCount: 4,
      storeListingCount: 1,
      matchedCount: 0,
      requestedProductIds: APPLE_REQUESTED_IDS,
      returnedProductIds: ['credits.usd250.v1'],
    });
  });

  it('surfaces the Play key with both sides ids when the store prices no pack', async () => {
    const failure = await loadStoreCreditProducts({
      storefront: 'play',
      fetchStoreProducts: vi.fn().mockResolvedValue([]),
      loadBackendProducts: loadBackendProducts(),
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StoreCreditProductsError);
    expect(failure).toMatchObject({ key: NO_MATCHING_CREDIT_PRODUCTS_PLAY_KEY });
    expect((failure as StoreCreditProductsError).cause).toBeUndefined();
    expect((failure as StoreCreditProductsError).diagnostics).toEqual({
      storefront: 'play',
      backendPackCount: 4,
      storeListingCount: 0,
      matchedCount: 0,
      requestedProductIds: PLAY_REQUESTED_IDS,
      returnedProductIds: [],
    });
  });

  it('keeps a partial store answer instead of erroring', async () => {
    const products = await loadStoreCreditProducts({
      storefront: 'play',
      fetchStoreProducts: vi
        .fn()
        .mockResolvedValue([{ id: 'credits_usd100', displayPrice: '€109.99' }]),
      loadBackendProducts: loadBackendProducts(),
    });

    expect(products).toHaveLength(4);
    expect(products.filter(product => product.displayPrice !== null)).toHaveLength(1);
    expect(products[2]?.displayPrice).toBe('€109.99');
  });

  it('does not touch the store when the backend catalog is empty', async () => {
    const fetchStoreProducts = vi.fn();

    const products = await loadStoreCreditProducts({
      storefront: 'app_store',
      fetchStoreProducts,
      loadBackendProducts: vi.fn().mockResolvedValue({
        appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
        products: [],
      }),
    });

    expect(fetchStoreProducts).not.toHaveBeenCalled();
    expect(products).toEqual([]);
  });
});

describe('getStoreUnavailableCopyKeys', () => {
  it('names the App Store for the app_store storefront on the title and the catalog body', () => {
    expect(getStoreUnavailableCopyKeys('app_store')).toEqual({
      titleKey: 'kiloPass.productsUnavailable',
      bodyKey: NO_MATCHING_CREDIT_PRODUCTS_KEY,
      failureBodyKey: STORE_FAILURE_KEY,
      timeoutBodyKey: STORE_TIMEOUT_KEY,
    });
  });

  it('names Google Play for the play storefront on the title and the catalog body', () => {
    expect(getStoreUnavailableCopyKeys('play')).toEqual({
      titleKey: 'kiloPass.productsUnavailablePlay',
      bodyKey: NO_MATCHING_CREDIT_PRODUCTS_PLAY_KEY,
      failureBodyKey: STORE_FAILURE_PLAY_KEY,
      timeoutBodyKey: STORE_TIMEOUT_PLAY_KEY,
    });
  });
});

describe('StoreCreditProductsError telemetry', () => {
  it('files a zero-match answer as a warning under the storefront unavailable fingerprint', () => {
    const error = new StoreCreditProductsError(NO_MATCHING_CREDIT_PRODUCTS_KEY, {
      storefront: 'play',
      backendPackCount: 4,
      storeListingCount: 2,
      matchedCount: 0,
      requestedProductIds: PLAY_REQUESTED_IDS,
      returnedProductIds: ['credits_usd25', 'credits_usd75'],
    });

    expect(error[TELEMETRY_DESCRIPTION_KEY]).toEqual({
      level: 'warning',
      fingerprint: ['credit-catalog-query', 'store-unavailable', 'play'],
      tags: {
        'error.subsystem': 'credits',
        'error.operation': 'load-store-products',
        'credits.storefront': 'play',
        'credits.outcome': 'store-unavailable',
      },
      contexts: {
        creditCatalogQuery: {
          catalogKey: NO_MATCHING_CREDIT_PRODUCTS_KEY,
          storefront: 'play',
          backendPackCount: 4,
          storeListingCount: 2,
          matchedCount: 0,
          requestedProductIds: PLAY_REQUESTED_IDS,
          returnedProductIds: ['credits_usd25', 'credits_usd75'],
        },
      },
    });
  });

  it('files a store failure as an error under the store failure fingerprint', () => {
    const error = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: storeSdkFailure('service-error'),
    });

    expect(error[TELEMETRY_DESCRIPTION_KEY]).toEqual({
      level: 'error',
      fingerprint: [
        'credit-catalog-query',
        'store-error',
        'app_store',
        'purchase-error',
        'service-error',
      ],
      tags: {
        'error.subsystem': 'credits',
        'error.operation': 'load-store-products',
        'credits.storefront': 'app_store',
        'credits.outcome': 'store-error',
        'credits.store-error-name': 'purchase-error',
        'credits.store-error-code': 'service-error',
      },
      contexts: {
        creditCatalogQuery: {
          catalogKey: STORE_FAILURE_KEY,
          storefront: 'app_store',
          backendPackCount: 4,
          storeListingCount: 0,
          matchedCount: 0,
          requestedProductIds: APPLE_REQUESTED_IDS,
          returnedProductIds: [],
        },
      },
    });
  });

  it('keeps two store error codes apart as two fingerprints for one storefront', () => {
    const first = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: storeSdkFailure('service-error'),
    });
    const second = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: storeSdkFailure('query-product'),
    });

    const firstFingerprint = first[TELEMETRY_DESCRIPTION_KEY].fingerprint;
    const secondFingerprint = second[TELEMETRY_DESCRIPTION_KEY].fingerprint;
    expect(firstFingerprint).not.toEqual(secondFingerprint);
    expect(firstFingerprint.slice(0, 3)).toEqual(secondFingerprint.slice(0, 3));
    expect(first[TELEMETRY_DESCRIPTION_KEY].tags?.['credits.store-error-code']).toBe(
      'service-error'
    );
    expect(second[TELEMETRY_DESCRIPTION_KEY].tags?.['credits.store-error-code']).toBe(
      'query-product'
    );
  });

  it('names the store failure in the message and keeps the catalog key on the error', () => {
    const error = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: storeSdkFailure('service-error'),
    });

    expect(error.message).toBe('Store credit pack lookup failed: purchase-error (service-error)');
    expect(error.name).toBe('StoreCreditProductsError');
    expect(error.key).toBe(STORE_FAILURE_KEY);
    expect(error.message).not.toContain(STORE_FAILURE_KEY);
  });

  it('spells a long store code in short words so the report title keeps it', () => {
    const error = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: storeSdkFailure('purchase-verification-finish-failed'),
    });

    expect(error.message).toBe(
      'Store credit pack lookup failed: purchase-error (purchase verification finish failed)'
    );
    expect(error[TELEMETRY_DESCRIPTION_KEY].tags?.['credits.store-error-code']).toBe(
      'purchase-verification-finish-failed'
    );
  });

  it('keeps a valid code when the name is not a usable value', () => {
    const error = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: { name: 42, code: 'service-error' },
    });

    expect(error[TELEMETRY_DESCRIPTION_KEY].fingerprint).toEqual([
      'credit-catalog-query',
      'store-error',
      'app_store',
      'unknown',
      'service-error',
    ]);
    expect(error.message).toBe('Store credit pack lookup failed: unknown (service-error)');
  });

  it('never carries the store SDK message text', () => {
    const error = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: Object.assign(new Error('Failed to query product for alice@example.com'), {
        name: '[expo-iap]: PurchaseError',
        code: 'service-error',
      }),
    });
    const declared = JSON.stringify(error[TELEMETRY_DESCRIPTION_KEY]);

    expect(error.message).not.toContain('alice@example.com');
    expect(declared).not.toContain('Failed to query product');
    expect(declared).not.toContain('alice@example.com');
  });

  it('keeps a bounded identity when the cause carries no name or code', () => {
    const error = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: new TypeError('store bridge exploded'),
    });

    expect(error[TELEMETRY_DESCRIPTION_KEY].fingerprint).toEqual([
      'credit-catalog-query',
      'store-error',
      'app_store',
      'type-error',
      'uncoded',
    ]);
    expect(error.message).toBe('Store credit pack lookup failed: type-error (uncoded)');
  });

  it('places both identity fields when the cause has neither', () => {
    const error = new StoreCreditProductsError(STORE_FAILURE_KEY, appStoreFailureDiagnostics, {
      cause: 'the store rejected with a string',
    });

    expect(error[TELEMETRY_DESCRIPTION_KEY].fingerprint).toEqual([
      'credit-catalog-query',
      'store-error',
      'app_store',
      'unknown',
      'uncoded',
    ]);
    expect(error.message).toBe('Store credit pack lookup failed: unknown (uncoded)');
  });
});

describe('store environment query failures', () => {
  let events: TelemetryEvent[] = [];
  let breadcrumbs: TelemetryBreadcrumb[] = [];

  beforeEach(() => {
    events = [];
    breadcrumbs = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    setBreadcrumbSink(breadcrumb => {
      breadcrumbs.push(breadcrumb);
    });
  });

  afterEach(() => {
    setTelemetrySink(null);
    setBreadcrumbSink(null);
  });

  /**
   * A Play product query rejection as the store SDK raises it: expo-iap's
   * `query-product` carrying the raw Play Billing response code.
   */
  function playQueryFailure(responseCode?: number): Error {
    return Object.assign(new Error('Failed to query product'), {
      name: '[expo-iap]: PurchaseError',
      code: 'query-product',
      ...(responseCode === undefined ? {} : { responseCode }),
    });
  }

  async function loadAndReportPlay(cause: unknown): Promise<StoreCreditProductsError> {
    const failure = await loadStoreCreditProducts({
      storefront: 'play',
      fetchStoreProducts: vi.fn().mockRejectedValue(cause),
      loadBackendProducts: loadBackendProducts(),
    }).catch((error: unknown) => error);
    if (!(failure instanceof StoreCreditProductsError)) {
      throw new Error('expected the loader to reject with a catalog error');
    }
    reportAppError(failure, { source: 'query', queryKey: ['credits', 'store-products'] });
    return failure;
  }

  it.each([-2, 3, 12])(
    'keeps Billing response code %i off the event and leaves a breadcrumb with the code',
    async responseCode => {
      const cause = playQueryFailure(responseCode);

      const failure = await loadAndReportPlay(cause);

      expect(events).toEqual([]);
      expect(breadcrumbs).toHaveLength(1);
      expect(breadcrumbs[0]).toMatchObject({
        category: 'credits.store-products',
        level: 'warning',
        data: {
          'credits.storefront': 'play',
          'credits.store-error-code': 'query-product',
          'credits.store-error-response-code': responseCode,
        },
      });
      // Reporting-only: the screen still receives the same typed failure and cause.
      expect(failure.key).toBe(STORE_FAILURE_PLAY_KEY);
      expect(failure.cause).toBe(cause);
    }
  );

  it("treats expo-iap's own code spelling of the same environment failures the same way", async () => {
    const cause = Object.assign(new Error('Billing Unavailable'), {
      name: '[expo-iap]: PurchaseError',
      code: 'billing-unavailable',
    });

    const failure = await loadAndReportPlay(cause);

    expect(events).toEqual([]);
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]?.data).toEqual({
      'credits.storefront': 'play',
      'credits.store-error-code': 'billing-unavailable',
    });
    expect(failure.key).toBe(STORE_FAILURE_PLAY_KEY);
    expect(failure.cause).toBe(cause);
  });

  it.each([4, 5])(
    'still reports Billing response code %i, which is not an environment condition',
    async responseCode => {
      await loadAndReportPlay(playQueryFailure(responseCode));

      expect(events).toHaveLength(1);
      expect(events[0]?.level).toBe('error');
      expect(breadcrumbs).toEqual([]);
    }
  );

  it('still reports a query failure that carries no Billing response code', async () => {
    await loadAndReportPlay(playQueryFailure());

    expect(events).toHaveLength(1);
    expect(events[0]?.level).toBe('error');
    expect(breadcrumbs).toEqual([]);
  });

  it('keeps the successful zero-match answer reported', async () => {
    const failure = await loadStoreCreditProducts({
      storefront: 'play',
      fetchStoreProducts: vi.fn().mockResolvedValue([]),
      loadBackendProducts: loadBackendProducts(),
    }).catch((error: unknown) => error);

    reportAppError(failure, { source: 'query', queryKey: ['credits', 'store-products'] });

    expect(events).toHaveLength(1);
    expect(events[0]?.level).toBe('warning');
    expect(breadcrumbs).toEqual([]);
  });
});

describe('getAuthoredProductsErrorMessageKey', () => {
  it('keeps the catalog key this app wrote', () => {
    expect(
      getAuthoredProductsErrorMessageKey(
        new StoreCreditProductsError('credits.noMatchingProducts', {
          storefront: 'app_store',
          backendPackCount: 0,
          storeListingCount: 0,
          matchedCount: 0,
          requestedProductIds: [],
          returnedProductIds: [],
        })
      )
    ).toBe('credits.noMatchingProducts');
  });

  it('drops a store SDK message so the screen uses its own localized copy', () => {
    expect(getAuthoredProductsErrorMessageKey(new Error('Failed to query product'))).toBeNull();
  });

  it('drops a non-error rejection', () => {
    expect(getAuthoredProductsErrorMessageKey('Failed to query product')).toBeNull();
    expect(getAuthoredProductsErrorMessageKey(null)).toBeNull();
  });
});
