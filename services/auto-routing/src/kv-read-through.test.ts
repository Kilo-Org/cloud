import { describe, expect, it, vi } from 'vitest';
import { kvReadThrough } from './kv-read-through';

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
});
