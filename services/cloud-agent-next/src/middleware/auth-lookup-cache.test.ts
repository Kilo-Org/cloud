import { describe, expect, it, vi } from 'vitest';
import { createSingleFlightTtlCache } from './auth-lookup-cache.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('createSingleFlightTtlCache', () => {
  it('reuses a cached value until its TTL expires', async () => {
    let now = 0;
    const cache = createSingleFlightTtlCache<number>({ maxEntries: 8, ttlMs: 100, now: () => now });
    const load = vi.fn(async () => 42);

    expect(await cache.getOrLoad('a', load)).toBe(42);
    now = 99;
    expect(await cache.getOrLoad('a', load)).toBe(42);
    expect(load).toHaveBeenCalledTimes(1);

    now = 100;
    expect(await cache.getOrLoad('a', load)).toBe(42);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('computes expiration from the lookup start so query latency does not extend the TTL', async () => {
    let now = 0;
    const cache = createSingleFlightTtlCache<number>({ maxEntries: 8, ttlMs: 100, now: () => now });
    const load = vi.fn(async () => {
      now = 90;
      return 7;
    });

    expect(await cache.getOrLoad('slow', load)).toBe(7);
    now = 100;
    expect(await cache.getOrLoad('slow', load)).toBe(7);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry once maxEntries is exceeded', async () => {
    const now = 0;
    const cache = createSingleFlightTtlCache<string>({ maxEntries: 2, ttlMs: 100, now: () => now });
    const loads = {
      a: vi.fn(async () => 'a'),
      b: vi.fn(async () => 'b'),
      c: vi.fn(async () => 'c'),
    };

    await cache.getOrLoad('a', loads.a);
    await cache.getOrLoad('b', loads.b);
    await cache.getOrLoad('a', loads.a);
    await cache.getOrLoad('c', loads.c);

    await cache.getOrLoad('a', loads.a);
    await cache.getOrLoad('b', loads.b);
    expect(loads.a).toHaveBeenCalledTimes(1);
    expect(loads.b).toHaveBeenCalledTimes(2);
    expect(loads.c).toHaveBeenCalledTimes(1);
  });

  it('prunes expired entries before evicting live ones', async () => {
    let now = 0;
    const cache = createSingleFlightTtlCache<string>({ maxEntries: 2, ttlMs: 100, now: () => now });
    const loads = {
      a: vi.fn(async () => 'a'),
      b: vi.fn(async () => 'b'),
      c: vi.fn(async () => 'c'),
    };

    await cache.getOrLoad('a', loads.a);
    now = 50;
    await cache.getOrLoad('b', loads.b);
    await cache.getOrLoad('a', loads.a);
    now = 100;
    await cache.getOrLoad('c', loads.c);
    now = 120;

    await cache.getOrLoad('b', loads.b);
    expect(loads.b).toHaveBeenCalledTimes(1);
    await cache.getOrLoad('c', loads.c);
    expect(loads.c).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent misses for the same key', async () => {
    const cache = createSingleFlightTtlCache<string>({ maxEntries: 8, ttlMs: 100 });
    const pending = deferred<string>();
    const load = vi.fn(() => pending.promise);

    const first = cache.getOrLoad('a', load);
    const second = cache.getOrLoad('a', load);
    expect(load).toHaveBeenCalledTimes(1);
    pending.resolve('value');

    await expect(Promise.all([first, second])).resolves.toEqual(['value', 'value']);
  });

  it('bounds the in-flight registry by bypassing coalescing at capacity', async () => {
    const cache = createSingleFlightTtlCache<string>({ maxEntries: 1, ttlMs: 100 });
    const first = deferred<string>();
    const second = deferred<string>();
    const loadFirst = vi.fn(() => first.promise);
    const loadSecond = vi.fn(() => second.promise);

    const pendingFirst = cache.getOrLoad('a', loadFirst);
    const pendingSecond = cache.getOrLoad('b', loadSecond);
    const pendingSecondAgain = cache.getOrLoad('b', loadSecond);

    expect(loadFirst).toHaveBeenCalledTimes(1);
    expect(loadSecond).toHaveBeenCalledTimes(2);
    first.resolve('a');
    second.resolve('b');
    await expect(Promise.all([pendingFirst, pendingSecond, pendingSecondAgain])).resolves.toEqual([
      'a',
      'b',
      'b',
    ]);
  });

  it('does not cache values rejected by shouldCache', async () => {
    const cache = createSingleFlightTtlCache<boolean>({
      maxEntries: 8,
      ttlMs: 100,
      shouldCache: value => value === true,
    });
    const load = vi.fn(async () => false);

    expect(await cache.getOrLoad('a', load)).toBe(false);
    expect(await cache.getOrLoad('a', load)).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never caches rejections', async () => {
    const cache = createSingleFlightTtlCache<string>({ maxEntries: 8, ttlMs: 100 });
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce('ok');

    await expect(cache.getOrLoad('a', load)).rejects.toThrow('unavailable');
    await expect(cache.getOrLoad('a', load)).resolves.toBe('ok');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('wraps a synchronous throw into a rejection without caching it', async () => {
    const cache = createSingleFlightTtlCache<string>({ maxEntries: 8, ttlMs: 100 });
    const load = vi
      .fn<() => string>()
      .mockImplementationOnce(() => {
        throw new Error('sync failure');
      })
      .mockReturnValueOnce('ok');

    await expect(cache.getOrLoad('a', load)).rejects.toThrow('sync failure');
    await expect(cache.getOrLoad('a', load)).resolves.toBe('ok');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('ignores in-flight completions invalidated by invalidate(key)', async () => {
    const now = 0;
    const cache = createSingleFlightTtlCache<string>({ maxEntries: 8, ttlMs: 100, now: () => now });
    const firstPending = deferred<string>();
    const loadFirst = vi.fn(() => firstPending.promise);
    const loadSecond = vi.fn(async () => 'second');

    const first = cache.getOrLoad('a', loadFirst);
    cache.invalidate('a');
    firstPending.resolve('first');
    await expect(first).resolves.toBe('first');

    await expect(cache.getOrLoad('a', loadSecond)).resolves.toBe('second');
    expect(loadSecond).toHaveBeenCalledTimes(1);
  });

  it('ignores in-flight completions invalidated by clear()', async () => {
    const cache = createSingleFlightTtlCache<string>({ maxEntries: 8, ttlMs: 100 });
    const firstPending = deferred<string>();
    const loadFirst = vi.fn(() => firstPending.promise);
    const loadSecond = vi.fn(async () => 'second');

    const first = cache.getOrLoad('a', loadFirst);
    cache.clear();
    firstPending.resolve('first');
    await expect(first).resolves.toBe('first');

    await expect(cache.getOrLoad('a', loadSecond)).resolves.toBe('second');
    expect(loadSecond).toHaveBeenCalledTimes(1);
  });
});
