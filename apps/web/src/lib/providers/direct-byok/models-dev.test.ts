import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  invalidateModelsDevPricingCatalogCache,
  loadModelsDevPricingCatalog,
  MODELS_DEV_PRICING_CATALOG_CACHE_TTL_MS,
  type ModelsDevCatalog,
} from './models-dev';

function catalog(marker: string): ModelsDevCatalog {
  return { provider: { marker } };
}

afterEach(() => {
  invalidateModelsDevPricingCatalogCache();
  jest.restoreAllMocks();
});

describe('loadModelsDevPricingCatalog', () => {
  test('reuses the cached catalog within the TTL', async () => {
    const loader = jest.fn(async () => catalog('first'));
    const first = await loadModelsDevPricingCatalog(loader);
    const second = await loadModelsDevPricingCatalog(loader);

    expect(second).toBe(first);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  test('coalesces concurrent callers onto a single load', async () => {
    let resolveLoad!: (value: ModelsDevCatalog) => void;
    const loader = jest.fn(
      () =>
        new Promise<ModelsDevCatalog>(resolve => {
          resolveLoad = resolve;
        })
    );

    const first = loadModelsDevPricingCatalog(loader);
    const second = loadModelsDevPricingCatalog(loader);
    resolveLoad(catalog('shared'));

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual(catalog('shared'));
    expect(secondResult).toBe(firstResult);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  test('does not cache a missing or unusable row', async () => {
    const loader = jest
      .fn<() => Promise<ModelsDevCatalog | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(catalog('recovered'));

    expect(await loadModelsDevPricingCatalog(loader)).toBeNull();
    expect(await loadModelsDevPricingCatalog(loader)).toEqual(catalog('recovered'));
    expect(loader).toHaveBeenCalledTimes(2);
  });

  test('does not cache a rejected load and clears the in-flight slot', async () => {
    const loader = jest
      .fn<() => Promise<ModelsDevCatalog | null>>()
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValueOnce(catalog('recovered'));

    await expect(loadModelsDevPricingCatalog(loader)).rejects.toThrow('load failed');
    expect(await loadModelsDevPricingCatalog(loader)).toEqual(catalog('recovered'));
    expect(loader).toHaveBeenCalledTimes(2);
  });

  test('reloads after the TTL expires', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const loader = jest
      .fn<() => Promise<ModelsDevCatalog | null>>()
      .mockResolvedValueOnce(catalog('first'))
      .mockResolvedValueOnce(catalog('second'));

    expect(await loadModelsDevPricingCatalog(loader)).toEqual(catalog('first'));
    now.mockReturnValue(1_000 + MODELS_DEV_PRICING_CATALOG_CACHE_TTL_MS);
    expect(await loadModelsDevPricingCatalog(loader)).toEqual(catalog('second'));
    expect(loader).toHaveBeenCalledTimes(2);
  });

  test('invalidation discards the cached catalog', async () => {
    const loader = jest
      .fn<() => Promise<ModelsDevCatalog | null>>()
      .mockResolvedValueOnce(catalog('first'))
      .mockResolvedValueOnce(catalog('second'));

    expect(await loadModelsDevPricingCatalog(loader)).toEqual(catalog('first'));
    invalidateModelsDevPricingCatalogCache();
    expect(await loadModelsDevPricingCatalog(loader)).toEqual(catalog('second'));
    expect(loader).toHaveBeenCalledTimes(2);
  });

  test('an in-flight load started before invalidation does not repopulate the cache', async () => {
    let resolveFirst!: (value: ModelsDevCatalog) => void;
    const loader = jest
      .fn<() => Promise<ModelsDevCatalog | null>>()
      .mockImplementationOnce(
        () =>
          new Promise<ModelsDevCatalog>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce(catalog('fresh'));

    const stale = loadModelsDevPricingCatalog(loader);
    invalidateModelsDevPricingCatalogCache();
    resolveFirst(catalog('stale'));
    expect(await stale).toEqual(catalog('stale'));

    expect(await loadModelsDevPricingCatalog(loader)).toEqual(catalog('fresh'));
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
