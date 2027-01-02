import { describe, expect, it, vi } from 'vitest';
import { clearKvReadThroughCache, kvReadThrough } from './kv-read-through';

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function deferredValue<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

function makeKv(
  value: string | null,
  metadata: { writtenAt: number } | null = null
): { kv: KVNamespace; put: ReturnType<typeof vi.fn> } {
  const put = vi.fn(async () => {});
  const kv = {
    getWithMetadata: vi.fn(async () => ({ value, metadata })),
    put,
  } as unknown as KVNamespace;
  return { kv, put };
}

describe('kvReadThrough', () => {
  it('returns cached value and writtenAt on KV hit without calling origin', async () => {
    const value = { model: 'test/model', accuracy: 0.9 };
    const writtenAt = 1_700_000_000_000;
    const { kv, put } = makeKv(JSON.stringify(value), { writtenAt });
    const fetchOrigin = vi.fn(async () => value);

    const result = await kvReadThrough({
      kv,
      key: 'test-key',
      ttlSeconds: 300,
      fetchOrigin,
      parse: raw => JSON.parse(raw) as typeof value,
    });

    expect(result).toEqual({ value, writtenAt });
    expect(fetchOrigin).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('treats a corrupt KV value as a miss, fetches from origin, and writes back with expirationTtl', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { kv, put } = makeKv('not valid json {{{');
    const origin = { model: 'origin/model', accuracy: 0.8 };
    const fetchOrigin = vi.fn(async () => origin);

    const result = await kvReadThrough({
      kv,
      key: 'corrupt-key',
      ttlSeconds: 3600,
      fetchOrigin,
      parse: raw => {
        try {
          return JSON.parse(raw) as typeof origin;
        } catch {
          return null;
        }
      },
    });

    expect(result?.value).toEqual(origin);
    expect(fetchOrigin).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledWith('corrupt-key', JSON.stringify(origin), {
      expirationTtl: 3600,
      metadata: { writtenAt: expect.any(Number) },
    });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('fetches from origin on KV miss and writes back with expirationTtl', async () => {
    const { kv, put } = makeKv(null);
    const origin = { model: 'from/origin', accuracy: 0.95 };
    const fetchOrigin = vi.fn(async () => origin);

    const result = await kvReadThrough({
      kv,
      key: 'missing-key',
      ttlSeconds: 3600,
      fetchOrigin,
      parse: raw => JSON.parse(raw) as typeof origin,
    });

    expect(result?.value).toEqual(origin);
    expect(fetchOrigin).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledWith('missing-key', JSON.stringify(origin), {
      expirationTtl: 3600,
      metadata: { writtenAt: expect.any(Number) },
    });
  });

  it('returns null and does NOT write to KV when origin returns null', async () => {
    const { kv, put } = makeKv(null);
    const fetchOrigin = vi.fn(async () => null);

    const result = await kvReadThrough({
      kv,
      key: 'empty-key',
      ttlSeconds: 3600,
      fetchOrigin,
      parse: raw => JSON.parse(raw) as Record<string, unknown>,
    });

    expect(result).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it('propagates origin errors without writing to KV', async () => {
    const { kv, put } = makeKv(null);
    const fetchOrigin = vi.fn(async () => {
      throw new Error('origin unavailable');
    });

    await expect(
      kvReadThrough({
        kv,
        key: 'throw-key',
        ttlSeconds: 3600,
        fetchOrigin,
        parse: raw => JSON.parse(raw) as Record<string, unknown>,
      })
    ).rejects.toThrow('origin unavailable');

    expect(put).not.toHaveBeenCalled();
  });

  it('resolves before an unsettled put completes when waitUntil is provided', async () => {
    const { kv } = makeKv(null);
    const origin = { model: 'offloaded/model', accuracy: 0.9 };
    const write = deferred();
    const put = vi.fn(() => write.promise);
    kv.put = put as unknown as KVNamespace['put'];
    const until: Promise<unknown>[] = [];
    let settled = false;
    let result: { value: typeof origin; writtenAt: number } | null = null;

    const pending = kvReadThrough({
      kv,
      key: 'offload-key',
      ttlSeconds: 3600,
      fetchOrigin: async () => origin,
      parse: raw => JSON.parse(raw) as typeof origin,
      waitUntil: promise => until.push(promise),
    });
    void pending.then(value => {
      result = value;
      settled = true;
    });

    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(result).toEqual({ value: origin, writtenAt: expect.any(Number) });
    expect(put).toHaveBeenCalledWith('offload-key', JSON.stringify(origin), {
      expirationTtl: 3600,
      metadata: { writtenAt: expect.any(Number) },
    });
    expect(until).toHaveLength(1);

    let writeCompleted = false;
    void until[0].then(() => {
      writeCompleted = true;
    });
    write.resolve();
    await until[0];
    expect(writeCompleted).toBe(true);
  });

  it('handles a rejected put passed to waitUntil and still returns the origin value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { kv } = makeKv(null);
    const origin = { model: 'reject/model', accuracy: 0.7 };
    const write = deferred();
    kv.put = vi.fn(() => write.promise) as unknown as KVNamespace['put'];
    const until: Promise<unknown>[] = [];
    let settled = false;
    let result: { value: typeof origin; writtenAt: number } | null = null;

    const pending = kvReadThrough({
      kv,
      key: 'reject-key',
      ttlSeconds: 3600,
      fetchOrigin: async () => origin,
      parse: raw => JSON.parse(raw) as typeof origin,
      waitUntil: promise => until.push(promise),
    });
    void pending.then(value => {
      result = value;
      settled = true;
    });

    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(result).toEqual({ value: origin, writtenAt: expect.any(Number) });
    expect(until).toHaveLength(1);

    write.reject(new Error('kv write failed'));
    await expect(until[0]).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('kv_read_through_put_failed'));
    warn.mockRestore();
  });

  it('awaits the put when waitUntil is omitted', async () => {
    const { kv } = makeKv(null);
    const origin = { model: 'sync/model', accuracy: 0.6 };
    const write = deferred();
    kv.put = vi.fn(() => write.promise) as unknown as KVNamespace['put'];
    let settled = false;

    const pending = kvReadThrough({
      kv,
      key: 'sync-key',
      ttlSeconds: 3600,
      fetchOrigin: async () => origin,
      parse: raw => JSON.parse(raw) as typeof origin,
    });
    void pending.then(() => {
      settled = true;
    });

    await flushMicrotasks();
    expect(settled).toBe(false);

    write.resolve();
    await expect(pending).resolves.toMatchObject({ value: origin });
  });

  it('coalesces concurrent misses for the same key into a single origin fetch and put', async () => {
    const { kv, put } = makeKv(null);
    const origin = deferredValue<{ model: string } | null>();
    const fetchOrigin = vi.fn(() => origin.promise);
    const parse = (raw: string) => JSON.parse(raw) as { model: string };

    const calls = Array.from({ length: 5 }, () =>
      kvReadThrough({
        kv,
        key: 'coalesce-key',
        ttlSeconds: 300,
        fetchOrigin,
        parse,
      })
    );
    await flushMicrotasks();
    expect(fetchOrigin).toHaveBeenCalledOnce();

    origin.resolve({ model: 'shared/model' });
    const results = await Promise.all(calls);

    for (const result of results) {
      expect(result).toEqual({
        value: { model: 'shared/model' },
        writtenAt: expect.any(Number),
      });
    }
    expect(fetchOrigin).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledOnce();
  });

  it('coalesces concurrent corrupt-value misses into a single origin fetch and put', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { kv, put } = makeKv('not valid json {{{');
    const origin = deferredValue<{ model: string } | null>();
    const fetchOrigin = vi.fn(() => origin.promise);
    const parse = (raw: string) => {
      try {
        return JSON.parse(raw) as { model: string };
      } catch {
        return null;
      }
    };

    const calls = Array.from({ length: 4 }, () =>
      kvReadThrough({
        kv,
        key: 'coalesce-corrupt',
        ttlSeconds: 300,
        fetchOrigin,
        parse,
      })
    );
    await flushMicrotasks();
    expect(fetchOrigin).toHaveBeenCalledOnce();

    origin.resolve({ model: 'recovered/model' });
    const results = await Promise.all(calls);

    expect(results.every(result => result?.value.model === 'recovered/model')).toBe(true);
    expect(fetchOrigin).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('keeps in-flight entries isolated per KV namespace', async () => {
    const first = makeKv(null);
    const second = makeKv(null);
    const firstOrigin = deferredValue<{ model: string } | null>();
    const secondOrigin = deferredValue<{ model: string } | null>();
    const fetchFirst = vi.fn(() => firstOrigin.promise);
    const fetchSecond = vi.fn(() => secondOrigin.promise);
    const parse = (raw: string) => JSON.parse(raw) as { model: string };

    const firstCall = kvReadThrough({
      kv: first.kv,
      key: 'same-key',
      ttlSeconds: 300,
      fetchOrigin: fetchFirst,
      parse,
    });
    const secondCall = kvReadThrough({
      kv: second.kv,
      key: 'same-key',
      ttlSeconds: 300,
      fetchOrigin: fetchSecond,
      parse,
    });
    await flushMicrotasks();
    expect(fetchFirst).toHaveBeenCalledOnce();
    expect(fetchSecond).toHaveBeenCalledOnce();

    firstOrigin.resolve({ model: 'first/model' });
    secondOrigin.resolve({ model: 'second/model' });

    await expect(firstCall).resolves.toMatchObject({ value: { model: 'first/model' } });
    await expect(secondCall).resolves.toMatchObject({ value: { model: 'second/model' } });
    expect(first.put).toHaveBeenCalledOnce();
    expect(second.put).toHaveBeenCalledOnce();
  });

  it('shares origin null with waiting joiners, writes nothing, and does not cache negative results', async () => {
    const { kv, put } = makeKv(null);
    const origin = deferredValue<{ model: string } | null>();
    const fetchOrigin = vi.fn(() => origin.promise);
    const parse = (raw: string) => JSON.parse(raw) as { model: string };

    const joined = kvReadThrough({ kv, key: 'null-key', ttlSeconds: 300, fetchOrigin, parse });
    const joiner = kvReadThrough({ kv, key: 'null-key', ttlSeconds: 300, fetchOrigin, parse });
    await flushMicrotasks();
    expect(fetchOrigin).toHaveBeenCalledOnce();

    origin.resolve(null);
    await expect(joined).resolves.toBeNull();
    await expect(joiner).resolves.toBeNull();
    expect(put).not.toHaveBeenCalled();

    const retryOrigin = deferredValue<{ model: string } | null>();
    fetchOrigin.mockImplementationOnce(() => retryOrigin.promise);
    const retry = kvReadThrough({ kv, key: 'null-key', ttlSeconds: 300, fetchOrigin, parse });
    await flushMicrotasks();
    expect(fetchOrigin).toHaveBeenCalledTimes(2);
    retryOrigin.resolve({ model: 'fresh/model' });
    await expect(retry).resolves.toMatchObject({ value: { model: 'fresh/model' } });
  });

  it('shares origin errors with waiting joiners, writes nothing, and retries freshly', async () => {
    const { kv, put } = makeKv(null);
    const origin = deferredValue<{ model: string } | null>();
    const fetchOrigin = vi.fn(() => origin.promise);
    const parse = (raw: string) => JSON.parse(raw) as { model: string };

    const owner = kvReadThrough({ kv, key: 'error-key', ttlSeconds: 300, fetchOrigin, parse });
    const joiner = kvReadThrough({ kv, key: 'error-key', ttlSeconds: 300, fetchOrigin, parse });
    await flushMicrotasks();
    expect(fetchOrigin).toHaveBeenCalledOnce();

    origin.reject(new Error('origin failed'));
    await expect(owner).rejects.toThrow('origin failed');
    await expect(joiner).rejects.toThrow('origin failed');
    expect(put).not.toHaveBeenCalled();

    fetchOrigin.mockImplementationOnce(async () => ({ model: 'retry/model' }));
    await expect(
      kvReadThrough({ kv, key: 'error-key', ttlSeconds: 300, fetchOrigin, parse })
    ).resolves.toMatchObject({ value: { model: 'retry/model' } });
  });

  it('fails owner and joiners on deadline expiry and ignores late origin resolutions', async () => {
    vi.useFakeTimers();
    try {
      const { kv, put } = makeKv(null);
      const origin = deferredValue<{ model: string } | null>();
      const fetchOrigin = vi.fn(() => origin.promise);
      const parse = (raw: string) => JSON.parse(raw) as { model: string };

      const owner = kvReadThrough({
        kv,
        key: 'deadline-key',
        ttlSeconds: 300,
        fetchOrigin,
        parse,
      });
      const joiner = kvReadThrough({
        kv,
        key: 'deadline-key',
        ttlSeconds: 300,
        fetchOrigin,
        parse,
      });
      const ownerRejection = expect(owner).rejects.toThrow(/timed out/);
      const joinerRejection = expect(joiner).rejects.toThrow(/timed out/);
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(6_000);
      await ownerRejection;
      await joinerRejection;

      origin.resolve({ model: 'late/model' });
      await flushMicrotasks();
      expect(put).not.toHaveBeenCalled();
      expect(fetchOrigin).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails both owner and joiners on synchronous serialize errors and retries freshly', async () => {
    const { kv, put } = makeKv(null);
    const origin = deferredValue<{ model: string } | null>();
    const fetchOrigin = vi.fn(() => origin.promise);
    const parse = (raw: string) => JSON.parse(raw) as { model: string };
    const serialize = vi.fn<(value: { model: string }) => string>(() => {
      throw new Error('serialize failed');
    });

    const owner = kvReadThrough({
      kv,
      key: 'serialize-key',
      ttlSeconds: 300,
      fetchOrigin,
      parse,
      serialize,
    });
    const joiner = kvReadThrough({
      kv,
      key: 'serialize-key',
      ttlSeconds: 300,
      fetchOrigin,
      parse,
      serialize,
    });
    await flushMicrotasks();
    origin.resolve({ model: 'bad/model' });

    await expect(owner).rejects.toThrow('serialize failed');
    await expect(joiner).rejects.toThrow('serialize failed');
    expect(put).not.toHaveBeenCalled();

    serialize.mockImplementation(value => JSON.stringify(value));
    fetchOrigin.mockImplementationOnce(async () => ({ model: 'good/model' }));
    await expect(
      kvReadThrough({ kv, key: 'serialize-key', ttlSeconds: 300, fetchOrigin, parse, serialize })
    ).resolves.toMatchObject({ value: { model: 'good/model' } });
  });

  it('calls waitUntil once for coalesced misses', async () => {
    const { kv, put } = makeKv(null);
    const origin = deferredValue<{ model: string } | null>();
    const fetchOrigin = vi.fn(() => origin.promise);
    const parse = (raw: string) => JSON.parse(raw) as { model: string };
    const until: Promise<unknown>[] = [];

    const calls = Array.from({ length: 5 }, () =>
      kvReadThrough({
        kv,
        key: 'wait-until-key',
        ttlSeconds: 300,
        fetchOrigin,
        parse,
        waitUntil: promise => until.push(promise),
      })
    );
    await flushMicrotasks();
    origin.resolve({ model: 'offloaded/model' });
    const results = await Promise.all(calls);

    expect(results.every(result => result?.value.model === 'offloaded/model')).toBe(true);
    expect(fetchOrigin).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledOnce();
    expect(until).toHaveLength(1);
  });

  it('invalidates in-flight entries so stale flights skip writes and joiners fall through fresh', async () => {
    const { kv, put } = makeKv(null);
    const staleOrigin = deferredValue<{ model: string } | null>();
    const fetchOrigin = vi
      .fn()
      .mockImplementationOnce(() => staleOrigin.promise)
      .mockImplementationOnce(async () => ({ model: 'fresh/model' }));
    const parse = (raw: string) => JSON.parse(raw) as { model: string };

    const owner = kvReadThrough({
      kv,
      key: 'invalidate-key',
      ttlSeconds: 300,
      fetchOrigin,
      parse,
    });
    const joiner = kvReadThrough({
      kv,
      key: 'invalidate-key',
      ttlSeconds: 300,
      fetchOrigin,
      parse,
    });
    await flushMicrotasks();
    expect(fetchOrigin).toHaveBeenCalledOnce();

    clearKvReadThroughCache(kv);

    await expect(joiner).resolves.toMatchObject({ value: { model: 'fresh/model' } });
    expect(fetchOrigin).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenCalledOnce();

    staleOrigin.resolve({ model: 'stale/model' });
    await expect(owner).resolves.toMatchObject({ value: { model: 'stale/model' } });
    expect(put).toHaveBeenCalledOnce();
  });

  it('never evicts live in-flight entries when the registry is full', async () => {
    const { kv, put } = makeKv(null);
    const parse = (raw: string) => JSON.parse(raw) as { model: string };
    const origins: Array<ReturnType<typeof deferredValue<{ model: string } | null>>> = [];
    const fetchOrigin = vi.fn((index: number) => {
      const origin = deferredValue<{ model: string } | null>();
      origins[index] = origin;
      return origin.promise;
    });

    const first = Array.from({ length: 256 }, (_, index) =>
      kvReadThrough({
        kv,
        key: `full-key-${index}`,
        ttlSeconds: 300,
        fetchOrigin: () => fetchOrigin(index),
        parse,
      })
    );
    await flushMicrotasks();
    expect(fetchOrigin).toHaveBeenCalledTimes(256);

    const overflowOrigin = deferredValue<{ model: string } | null>();
    const overflow = kvReadThrough({
      kv,
      key: 'overflow-key',
      ttlSeconds: 300,
      fetchOrigin: () => overflowOrigin.promise,
      parse,
    });
    await flushMicrotasks();
    overflowOrigin.resolve({ model: 'overflow/model' });
    await expect(overflow).resolves.toMatchObject({ value: { model: 'overflow/model' } });
    expect(put).toHaveBeenCalledOnce();

    // The first live entry is still registered and coalesces new callers.
    const joinedFirst = kvReadThrough({
      kv,
      key: 'full-key-0',
      ttlSeconds: 300,
      fetchOrigin: () => {
        throw new Error('should join the existing flight');
      },
      parse,
    });
    await flushMicrotasks();
    expect(fetchOrigin).toHaveBeenCalledTimes(256);

    for (const origin of origins) origin.resolve(null);
    await Promise.all(first);
    await expect(joinedFirst).resolves.toBeNull();
  });
});
