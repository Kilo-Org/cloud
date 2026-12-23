import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  BYOK_SUPPORTED_MODELS_CACHE_MAX_ENTRIES,
  BYOK_SUPPORTED_MODELS_CACHE_TTL_MS,
  getOrBuildByokSupportedModels,
  invalidateByokSupportedModelsCache,
} from './supported-models-cache';

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  invalidateByokSupportedModelsCache();
  jest.useRealTimers();
});

describe('supported models cache', () => {
  it('coalesces concurrent builds for the same key', async () => {
    const pending = deferred<string>();
    const build = jest.fn(() => pending.promise);

    const first = getOrBuildByokSupportedModels('standard', build);
    const second = getOrBuildByokSupportedModels('standard', build);
    pending.resolve('models');

    await expect(Promise.all([first, second])).resolves.toEqual(['models', 'models']);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('does not cache a rejected build', async () => {
    const build = jest
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('metadata missing'))
      .mockResolvedValueOnce('recovered');

    await expect(getOrBuildByokSupportedModels('standard', build)).rejects.toThrow(
      'metadata missing'
    );
    await expect(getOrBuildByokSupportedModels('standard', build)).resolves.toBe('recovered');
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('allows at most two entries and evicts the oldest', async () => {
    const build = jest.fn(async (value: string) => value);

    await getOrBuildByokSupportedModels('a', () => build('a'));
    await getOrBuildByokSupportedModels('b', () => build('b'));
    expect(BYOK_SUPPORTED_MODELS_CACHE_MAX_ENTRIES).toBe(2);
    await getOrBuildByokSupportedModels('c', () => build('c'));

    // 'a' was evicted by 'c', while the most recent entries stay cached.
    expect(await getOrBuildByokSupportedModels('b', () => build('b2'))).toBe('b');
    expect(await getOrBuildByokSupportedModels('c', () => build('c2'))).toBe('c');
    // Rebuilding 'a' evicts the oldest remaining entry ('b').
    expect(await getOrBuildByokSupportedModels('a', () => build('a2'))).toBe('a2');
    expect(await getOrBuildByokSupportedModels('b', () => build('b2'))).toBe('b2');
  });

  it('expires entries after the TTL', async () => {
    jest.useFakeTimers();
    const build = jest.fn(async () => 'first');

    await getOrBuildByokSupportedModels('standard', build);
    await getOrBuildByokSupportedModels('standard', build);
    expect(build).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(BYOK_SUPPORTED_MODELS_CACHE_TTL_MS);
    await getOrBuildByokSupportedModels('standard', build);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('does not let an invalidated in-flight build repopulate the cache', async () => {
    const stale = deferred<string>();
    const fresh = deferred<string>();
    const build = jest
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => fresh.promise);

    const oldPromise = getOrBuildByokSupportedModels('standard', build);
    invalidateByokSupportedModelsCache();
    const newPromise = getOrBuildByokSupportedModels('standard', build);

    fresh.resolve('fresh');
    await expect(newPromise).resolves.toBe('fresh');
    stale.resolve('stale');
    await expect(oldPromise).resolves.toBe('stale');

    const reused = await getOrBuildByokSupportedModels('standard', build);
    expect(reused).toBe('fresh');
    expect(build).toHaveBeenCalledTimes(2);
  });
});
