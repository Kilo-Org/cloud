import { describe, expect, it } from '@jest/globals';
import {
  createConnectionEligibilityCache,
  getCachedClaudeBillingServedModelIds,
  getCachedOpenAiChatGptByokModelIds,
  invalidateClaudeBillingEligibilityCache,
  invalidateOpenAiChatGptEligibilityCache,
} from './connection-eligibility-cache';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('connection eligibility cache', () => {
  it('caches by owner and canonical candidate set and isolates owners', async () => {
    const cache = createConnectionEligibilityCache<Set<string>>();
    const load = jest.fn(async () => new Set(['served']));

    await expect(cache.get('owner-1', ['b', 'a'], load)).resolves.toEqual(new Set(['served']));
    await expect(cache.get('owner-1', ['a', 'b', 'a'], load)).resolves.toEqual(new Set(['served']));
    expect(load).toHaveBeenCalledTimes(1);

    await cache.get('owner-2', ['a', 'b'], load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('expires entries after the TTL', async () => {
    let now = 1_000;
    const cache = createConnectionEligibilityCache<string>({ ttlMs: 30_000, now: () => now });
    const load = jest.fn(async () => 'value');

    await cache.get('owner', ['model'], load);
    now += 29_999;
    await cache.get('owner', ['model'], load);
    expect(load).toHaveBeenCalledTimes(1);

    now += 1;
    await cache.get('owner', ['model'], load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('evicts the least-recently-used owner when the owner bound is reached', async () => {
    const cache = createConnectionEligibilityCache<string>({ maxOwners: 2 });
    const load = jest.fn(async () => 'value');

    await cache.get('owner-1', ['model'], load);
    await cache.get('owner-2', ['model'], load);
    await cache.get('owner-1', ['model'], load);
    await cache.get('owner-3', ['model'], load);
    expect(load).toHaveBeenCalledTimes(3);

    await cache.get('owner-1', ['model'], load);
    expect(load).toHaveBeenCalledTimes(3);
    await cache.get('owner-2', ['model'], load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('evicts the least-recently-used candidate set within an owner', async () => {
    const cache = createConnectionEligibilityCache<string>({ maxCandidateSetsPerOwner: 2 });
    const load = jest.fn(async () => 'value');

    await cache.get('owner', ['a'], load);
    await cache.get('owner', ['b'], load);
    await cache.get('owner', ['a'], load);
    await cache.get('owner', ['c'], load);
    expect(load).toHaveBeenCalledTimes(3);

    await cache.get('owner', ['a'], load);
    expect(load).toHaveBeenCalledTimes(3);
    await cache.get('owner', ['b'], load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('deduplicates concurrent loads for the same owner and candidate set', async () => {
    const cache = createConnectionEligibilityCache<string>();
    const pending = deferred<string>();
    const load = jest.fn(() => pending.promise);

    const first = cache.get('owner', ['model'], load);
    const second = cache.get('owner', ['model'], load);
    expect(load).toHaveBeenCalledTimes(1);

    pending.resolve('shared');
    await expect(Promise.all([first, second])).resolves.toEqual(['shared', 'shared']);
  });

  it('never caches rejected loads', async () => {
    const cache = createConnectionEligibilityCache<string>();
    let attempts = 0;
    const load = jest.fn(async (): Promise<string> => {
      attempts += 1;
      if (attempts === 1) throw new Error('load failed');
      return 'recovered';
    });

    await expect(cache.get('owner', ['model'], load)).rejects.toThrow('load failed');
    await expect(cache.get('owner', ['model'], load)).resolves.toBe('recovered');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('prevents an in-flight load from repopulating the cache after invalidation', async () => {
    const cache = createConnectionEligibilityCache<string>();
    const stale = deferred<string>();
    const staleLoad = jest.fn(() => stale.promise);

    const startedBeforeInvalidation = cache.get('owner', ['model'], staleLoad);
    cache.clear();
    const freshLoad = jest.fn(async () => 'fresh');
    const afterInvalidation = cache.get('owner', ['model'], freshLoad);
    expect(freshLoad).toHaveBeenCalledTimes(1);

    stale.resolve('stale');
    await expect(startedBeforeInvalidation).resolves.toBe('stale');
    await expect(afterInvalidation).resolves.toBe('fresh');

    const unexpectedLoad = jest.fn(async () => 'unexpected');
    await expect(cache.get('owner', ['model'], unexpectedLoad)).resolves.toBe('fresh');
    expect(unexpectedLoad).not.toHaveBeenCalled();
  });

  it('invalidates the ChatGPT and Claude caches independently', async () => {
    const chatGptLoad = jest.fn(async () => new Set(['model']));
    const claudeLoad = jest.fn(async () => new Set(['model']));

    await getCachedOpenAiChatGptByokModelIds('independent-chatgpt', ['model'], chatGptLoad);
    await getCachedClaudeBillingServedModelIds('independent-claude', ['model'], claudeLoad);
    expect(chatGptLoad).toHaveBeenCalledTimes(1);
    expect(claudeLoad).toHaveBeenCalledTimes(1);

    invalidateOpenAiChatGptEligibilityCache();
    await getCachedOpenAiChatGptByokModelIds('independent-chatgpt', ['model'], chatGptLoad);
    await getCachedClaudeBillingServedModelIds('independent-claude', ['model'], claudeLoad);
    expect(chatGptLoad).toHaveBeenCalledTimes(2);
    expect(claudeLoad).toHaveBeenCalledTimes(1);

    invalidateClaudeBillingEligibilityCache();
    await getCachedClaudeBillingServedModelIds('independent-claude', ['model'], claudeLoad);
    expect(claudeLoad).toHaveBeenCalledTimes(2);
  });
});
