import { type QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import { type useTRPC } from '@/lib/trpc';
import {
  type BackendStoreCreditProduct,
  getStoreCreditCatalogQueryOptions,
  getStoreCreditExpiryCaption,
  getStoreCreditExpiryMessageKey,
  getStoreCreditRecoveryCatalog,
  invalidateCreditPurchaseQueries,
  joinStoreCreditProducts,
} from './store-products';

const backendProducts: BackendStoreCreditProduct[] = [
  { amountUsd: 10, appleProductId: 'credits.usd10.v1', googleProductId: 'credits_usd10' },
  { amountUsd: 50, appleProductId: 'credits.usd50.v1', googleProductId: 'credits_usd50' },
  { amountUsd: 100, appleProductId: 'credits.usd100.v1', googleProductId: 'credits_usd100' },
  { amountUsd: 500, appleProductId: 'credits.usd500.v1', googleProductId: 'credits_usd500' },
];

describe('getStoreCreditCatalogQueryOptions', () => {
  it('requests the mobile store products with credit expiry support', () => {
    const queryOptions = { queryKey: ['credits', 'store-products'] };
    const queryOptionsMock = vi.fn().mockReturnValue(queryOptions);
    const trpc = {
      credits: {
        getMobileStoreProducts: {
          queryOptions: queryOptionsMock,
        },
      },
    } as unknown as ReturnType<typeof useTRPC>;

    expect(getStoreCreditCatalogQueryOptions(trpc)).toBe(queryOptions);
    expect(queryOptionsMock).toHaveBeenCalledWith({ supportsCreditExpiry: true });
  });
});

describe('getStoreCreditRecoveryCatalog', () => {
  it('returns empty defaults when the catalog is undefined', () => {
    expect(getStoreCreditRecoveryCatalog(undefined)).toEqual({
      appAccountToken: '',
      appleProductIds: [],
      googleProductIds: [],
    });
  });

  it('maps the products into Apple and Google product ids', () => {
    expect(
      getStoreCreditRecoveryCatalog({
        appAccountToken: 'token',
        products: backendProducts,
      })
    ).toEqual({
      appAccountToken: 'token',
      appleProductIds: backendProducts.map(product => product.appleProductId),
      googleProductIds: backendProducts.map(product => product.googleProductId),
    });
  });

  it('prefers recoveryGoogleProductIds over the product Google ids, including an empty array', () => {
    const base = { appAccountToken: 'token', products: backendProducts };
    expect(
      getStoreCreditRecoveryCatalog({ ...base, recoveryGoogleProductIds: ['legacy'] })
        .googleProductIds
    ).toEqual(['legacy']);
    expect(
      getStoreCreditRecoveryCatalog({ ...base, recoveryGoogleProductIds: [] }).googleProductIds
    ).toEqual([]);
  });
});

describe('invalidateCreditPurchaseQueries', () => {
  const trpc = {
    user: {
      getContextBalance: { pathFilter: () => ({ queryKey: ['balance'] }) },
      getCreditBlocks: { pathFilter: () => ({ queryKey: ['credits'] }) },
      getCreditSummary: { pathFilter: () => ({ queryKey: ['credit-summary'] }) },
    },
  } as unknown as ReturnType<typeof useTRPC>;

  it('invalidates balance, credit blocks, and credit summary', async () => {
    const invalidateQueries = vi.fn().mockResolvedValue(undefined);
    await invalidateCreditPurchaseQueries({ invalidateQueries } as unknown as QueryClient, trpc);

    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['balance'] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['credits'] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['credit-summary'] });
    expect(invalidateQueries).toHaveBeenCalledTimes(3);
  });

  it('propagates invalidation rejections', async () => {
    const error = new Error('refetch failed');
    const invalidateQueries = vi.fn().mockRejectedValue(error);

    await expect(
      invalidateCreditPurchaseQueries({ invalidateQueries } as unknown as QueryClient, trpc)
    ).rejects.toBe(error);
  });
});

describe('joinStoreCreditProducts', () => {
  it('keeps every backend pack in catalog order and prices the ones the store sells', () => {
    const products = joinStoreCreditProducts({
      appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
      backendProducts,
      storefront: 'app_store',
      storeProducts: [
        { id: 'credits.usd10.v1', displayPrice: '$10.99' },
        { id: 'credits.usd500.v1', displayPrice: '$529.99' },
      ],
    });

    expect(products.map(product => product.backend.amountUsd)).toEqual([10, 50, 100, 500]);
    expect(products.map(product => product.displayPrice)).toEqual([
      '$10.99',
      null,
      null,
      '$529.99',
    ]);
    expect(products.map(product => product.storeProductId)).toEqual([
      'credits.usd10.v1',
      null,
      null,
      'credits.usd500.v1',
    ]);
  });

  it('matches App Store packs by the Apple product id', () => {
    const products = joinStoreCreditProducts({
      appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
      backendProducts,
      storefront: 'app_store',
      storeProducts: [{ id: 'credits.usd50.v1', displayPrice: '$57.99' }],
    });

    expect(products[1]).toEqual({
      backend: backendProducts[1],
      storeProductId: 'credits.usd50.v1',
      displayPrice: '$57.99',
    });
    expect(products[0]?.displayPrice).toBeNull();
  });

  it('matches Play packs by the Google product id', () => {
    const products = joinStoreCreditProducts({
      appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
      backendProducts,
      storefront: 'play',
      storeProducts: [{ id: 'credits_usd50', displayPrice: '€57.99' }],
    });

    expect(products[1]).toEqual({
      backend: backendProducts[1],
      storeProductId: 'credits_usd50',
      displayPrice: '€57.99',
    });
  });

  it('does not match an Apple product id on the Play storefront', () => {
    const products = joinStoreCreditProducts({
      appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
      backendProducts,
      storefront: 'play',
      storeProducts: [{ id: 'credits.usd10.v1', displayPrice: '$10.99' }],
    });

    expect(products.every(product => product.displayPrice === null)).toBe(true);
  });

  it('returns no packs for an empty backend catalog', () => {
    expect(
      joinStoreCreditProducts({
        appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
        backendProducts: [],
        storefront: 'app_store',
        storeProducts: [{ id: 'credits.usd10.v1', displayPrice: '$10.99' }],
      })
    ).toEqual([]);
  });
});

describe('getStoreCreditExpiryMessageKey', () => {
  const product = {
    amountUsd: 10,
    appleProductId: 'credits.usd10.v1',
    googleProductId: 'credits_usd10_1year_v2',
  };

  it('always exempts App Store credit purchases', () => {
    expect(
      getStoreCreditExpiryMessageKey({ ...product, creditExpiryPolicy: 'one_year' }, 'app_store')
    ).toBe('credits.appStoreExpiry');
  });

  it('discloses the backend policy for each Google Play pack', () => {
    expect(
      getStoreCreditExpiryMessageKey({ ...product, creditExpiryPolicy: 'one_year' }, 'play')
    ).toBe('credits.playOneYearExpiry');
    expect(
      getStoreCreditExpiryMessageKey({ ...product, creditExpiryPolicy: 'never' }, 'play')
    ).toBe('credits.playNonexpiring');
  });

  it('does not invent a deadline while the backend has no product policy', () => {
    expect(getStoreCreditExpiryMessageKey(product, 'play')).toBeUndefined();
  });
});

describe('getStoreCreditExpiryCaption', () => {
  const catalog = (
    policy: NonNullable<BackendStoreCreditProduct['creditExpiryPolicy']>
  ): BackendStoreCreditProduct[] =>
    backendProducts.map(({ amountUsd, appleProductId, googleProductId }) => ({
      amountUsd,
      appleProductId,
      googleProductId,
      creditExpiryPolicy: policy,
    }));

  it('states the non-expiring Play policy for a uniform catalog that never expires', () => {
    expect(getStoreCreditExpiryCaption(catalog('never'), 'play')).toEqual({
      key: 'credits.playNonexpiring',
      expires: false,
    });
  });

  it('states the App Store policy for an App Store catalog', () => {
    expect(getStoreCreditExpiryCaption(catalog('one_year'), 'app_store')).toEqual({
      key: 'credits.appStoreExpiry',
      expires: false,
    });
  });

  it('states the one-year Play policy for a uniform catalog that expires', () => {
    expect(getStoreCreditExpiryCaption(catalog('one_year'), 'play')).toEqual({
      key: 'credits.playOneYearExpiry',
      expires: true,
    });
  });

  it('states no group sentence for a catalog whose packs mix policies', () => {
    const [firstPack, ...rest] = catalog('never');
    if (firstPack === undefined) {
      throw new Error('expected a catalog');
    }
    const mixed: BackendStoreCreditProduct[] = [
      { ...firstPack, creditExpiryPolicy: 'one_year' },
      ...rest,
    ];

    expect(getStoreCreditExpiryCaption(mixed, 'play')).toBeUndefined();
  });

  it('states no group sentence while a pack has no backend policy', () => {
    expect(getStoreCreditExpiryCaption(backendProducts, 'play')).toBeUndefined();
  });
});
