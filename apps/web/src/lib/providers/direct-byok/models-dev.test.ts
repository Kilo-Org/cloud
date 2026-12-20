import { beforeEach, describe, expect, test } from '@jest/globals';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/metadata-cache', () => ({
  assertMinimumCount: jest.fn(),
  getMetadata: jest.fn(),
  readStoredMetadata: jest.fn(),
}));

import { readStoredMetadata } from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import {
  invalidateModelsDevPricingCatalogCache,
  loadModelsDevPricingCatalog,
  MODELS_DEV_PRICING_CATALOG_CACHE_TTL_MS,
  type ModelsDevCatalog,
} from './models-dev';

const mockReadStoredMetadata = jest.mocked(readStoredMetadata) as unknown as jest.Mock<
  Promise<ModelsDevCatalog | null>,
  unknown[]
>;

const CATALOG: ModelsDevCatalog = { openrouter: { models: {} } };
const FRESH_CATALOG: ModelsDevCatalog = { anthropic: { models: {} } };

describe('loadModelsDevPricingCatalog', () => {
  beforeEach(() => {
    invalidateModelsDevPricingCatalogCache();
    mockReadStoredMetadata.mockReset();
  });

  test('reuses the cached catalog across calls', async () => {
    mockReadStoredMetadata.mockResolvedValue(CATALOG);

    const first = await loadModelsDevPricingCatalog();
    const second = await loadModelsDevPricingCatalog();

    expect(second).toBe(first);
    expect(mockReadStoredMetadata).toHaveBeenCalledTimes(1);
  });

  test('coalesces concurrent loads onto one read', async () => {
    let resolveCatalog!: (value: ModelsDevCatalog | null) => void;
    mockReadStoredMetadata.mockImplementation(
      () =>
        new Promise<ModelsDevCatalog | null>(resolve => {
          resolveCatalog = resolve;
        })
    );

    const first = loadModelsDevPricingCatalog();
    const second = loadModelsDevPricingCatalog();
    expect(mockReadStoredMetadata).toHaveBeenCalledTimes(1);

    resolveCatalog(CATALOG);
    await expect(first).resolves.toBe(CATALOG);
    await expect(second).resolves.toBe(CATALOG);
  });

  test('does not cache a missing catalog', async () => {
    mockReadStoredMetadata.mockResolvedValueOnce(null).mockResolvedValueOnce(CATALOG);

    await expect(loadModelsDevPricingCatalog()).resolves.toBeNull();
    await expect(loadModelsDevPricingCatalog()).resolves.toBe(CATALOG);
    expect(mockReadStoredMetadata).toHaveBeenCalledTimes(2);
  });

  test('does not cache a rejected load', async () => {
    mockReadStoredMetadata
      .mockRejectedValueOnce(new Error('pricing catalog unavailable'))
      .mockResolvedValueOnce(CATALOG);

    await expect(loadModelsDevPricingCatalog()).rejects.toThrow('pricing catalog unavailable');
    await expect(loadModelsDevPricingCatalog()).resolves.toBe(CATALOG);
    expect(mockReadStoredMetadata).toHaveBeenCalledTimes(2);
  });

  test('expires the cached catalog after the TTL', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      mockReadStoredMetadata.mockResolvedValueOnce(CATALOG).mockResolvedValueOnce(FRESH_CATALOG);

      const first = await loadModelsDevPricingCatalog();
      await expect(loadModelsDevPricingCatalog()).resolves.toBe(first);
      expect(mockReadStoredMetadata).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000_000 + MODELS_DEV_PRICING_CATALOG_CACHE_TTL_MS + 1);
      await expect(loadModelsDevPricingCatalog()).resolves.toBe(FRESH_CATALOG);
      expect(mockReadStoredMetadata).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  test('invalidation drops the cached catalog and prevents an in-flight load from repopulating it', async () => {
    let resolveOld!: (value: ModelsDevCatalog | null) => void;
    mockReadStoredMetadata
      .mockImplementationOnce(
        () =>
          new Promise<ModelsDevCatalog | null>(resolve => {
            resolveOld = resolve;
          })
      )
      .mockResolvedValue(FRESH_CATALOG);

    const pending = loadModelsDevPricingCatalog();
    invalidateModelsDevPricingCatalogCache();
    resolveOld(CATALOG);

    await expect(pending).resolves.toBe(CATALOG);
    await expect(loadModelsDevPricingCatalog()).resolves.toBe(FRESH_CATALOG);
    expect(mockReadStoredMetadata).toHaveBeenCalledTimes(2);

    invalidateModelsDevPricingCatalogCache();
    await expect(loadModelsDevPricingCatalog()).resolves.toBe(FRESH_CATALOG);
    expect(mockReadStoredMetadata).toHaveBeenCalledTimes(3);
  });
});
