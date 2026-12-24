import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  BYOK_SUPPORTED_MODELS_CACHE_TTL_MS,
  getCachedByokSupportedModels,
  invalidateByokSupportedModelsCache,
  type ByokSupportedModelsCacheKey,
} from './supported-models-cache';

describe('BYOK supported models cache', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    invalidateByokSupportedModelsCache();
  });

  afterEach(() => {
    invalidateByokSupportedModelsCache();
    jest.useRealTimers();
  });

  it('caches results until the TTL elapses', async () => {
    const load = jest.fn(async () => ({ anthropic: ['claude-sonnet-4'] }));

    await expect(getCachedByokSupportedModels('supported', load)).resolves.toEqual({
      anthropic: ['claude-sonnet-4'],
    });
    await expect(getCachedByokSupportedModels('supported', load)).resolves.toEqual({
      anthropic: ['claude-sonnet-4'],
    });
    expect(load).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(BYOK_SUPPORTED_MODELS_CACHE_TTL_MS);

    await expect(getCachedByokSupportedModels('supported', load)).resolves.toEqual({
      anthropic: ['claude-sonnet-4'],
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent loads for the same key', async () => {
    let resolveLoad: (value: string) => void = () => {};
    const load = jest.fn(
      () =>
        new Promise<string>(resolve => {
          resolveLoad = resolve;
        })
    );

    const first = getCachedByokSupportedModels('catalogMode', load);
    const second = getCachedByokSupportedModels('catalogMode', load);
    resolveLoad('models');

    await expect(first).resolves.toBe('models');
    await expect(second).resolves.toBe('models');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not cache rejected loads', async () => {
    const load = jest
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('metadata unavailable'))
      .mockResolvedValueOnce('models');

    await expect(getCachedByokSupportedModels('supported', load)).rejects.toThrow(
      'metadata unavailable'
    );
    await expect(getCachedByokSupportedModels('supported', load)).resolves.toBe('models');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('bounds the cache to two entries', async () => {
    const load = jest.fn(async (value: string) => value);
    const thirdKey = 'third' as ByokSupportedModelsCacheKey;

    await getCachedByokSupportedModels('supported', () => load('supported'));
    await getCachedByokSupportedModels('catalogMode', () => load('catalogMode'));
    await getCachedByokSupportedModels(thirdKey, () => load('third'));

    await getCachedByokSupportedModels('catalogMode', () => load('reload-catalogMode'));
    await getCachedByokSupportedModels(thirdKey, () => load('reload-third'));
    // The oldest entry ('supported') was evicted when the third key was added.
    await getCachedByokSupportedModels('supported', () => load('reload-supported'));

    expect(load).toHaveBeenCalledTimes(4);
    expect(load).toHaveBeenNthCalledWith(1, 'supported');
    expect(load).toHaveBeenNthCalledWith(2, 'catalogMode');
    expect(load).toHaveBeenNthCalledWith(3, 'third');
    expect(load).toHaveBeenNthCalledWith(4, 'reload-supported');
  });

  it('invalidates cached and in-flight loads', async () => {
    let resolveFirst: (value: string) => void = () => {};
    const firstLoad = jest.fn(
      () =>
        new Promise<string>(resolve => {
          resolveFirst = resolve;
        })
    );

    const first = getCachedByokSupportedModels('supported', firstLoad);
    invalidateByokSupportedModelsCache();

    const secondLoad = jest.fn(async () => 'fresh');
    await expect(getCachedByokSupportedModels('supported', secondLoad)).resolves.toBe('fresh');
    resolveFirst('stale');
    await expect(first).resolves.toBe('stale');

    await expect(getCachedByokSupportedModels('supported', secondLoad)).resolves.toBe('fresh');
    expect(firstLoad).toHaveBeenCalledTimes(1);
    expect(secondLoad).toHaveBeenCalledTimes(1);
  });
});
