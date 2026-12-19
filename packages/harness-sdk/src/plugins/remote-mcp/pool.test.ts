import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionPool } from './pool.js';

afterEach(() => {
  vi.useRealTimers();
});

interface PoolFields {
  readonly maxSize?: number;
  readonly maxIdlePerKey?: number;
  readonly idleTtlMs?: number;
}

const fakeClock = (): void => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
};

const makePool = (fields: PoolFields = {}) => {
  const disposed: string[] = [];
  const pool = createSessionPool<string>({
    maxSize: fields.maxSize ?? 16,
    maxIdlePerKey: fields.maxIdlePerKey ?? 4,
    idleTtlMs: fields.idleTtlMs ?? 100,
    dispose: value => {
      disposed.push(value);
    },
  });
  return { pool, disposed };
};

describe('idle session expiry', () => {
  it('closes an idle session when its TTL passes without pool activity', () => {
    fakeClock();
    const { pool, disposed } = makePool({ idleTtlMs: 50 });
    const url = 'https://example.test/mcp';
    const revision = pool.checkout(url);
    expect(pool.put({ key: 'key', url, value: 'first', revision })).toBe(true);
    vi.advanceTimersByTime(49);
    expect(disposed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(disposed).toEqual(['first']);
    expect(pool.take('key')).toBeUndefined();
  });

  it('clears the timer when its only idle session is taken', () => {
    fakeClock();
    const { pool, disposed } = makePool({ idleTtlMs: 50 });
    const url = 'https://example.test/mcp';
    const revision = pool.checkout(url);
    expect(pool.put({ key: 'key', url, value: 'first', revision })).toBe(true);
    expect(pool.take('key')?.value).toBe('first');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(disposed).toEqual([]);
  });
});

describe('pool bounds', () => {
  it('evicts the oldest idle session at the global cap', () => {
    const { pool, disposed } = makePool({ maxSize: 2, maxIdlePerKey: 2 });
    for (const key of ['a', 'b', 'c']) {
      const url = `https://example.test/${key}`;
      const revision = pool.checkout(url);
      expect(pool.put({ key, url, value: key, revision })).toBe(true);
    }
    expect(disposed).toEqual(['a']);
    expect(pool.take('b')?.value).toBe('b');
    expect(pool.take('a')).toBeUndefined();
    expect(pool.take('c')?.value).toBe('c');
  });

  it('evicts the oldest idle session for a key at the per-key cap', () => {
    const { pool, disposed } = makePool({ maxSize: 16, maxIdlePerKey: 2 });
    const url = 'https://example.test/mcp';
    const revision = pool.checkout(url);
    pool.checkout(url);
    pool.checkout(url);
    for (const value of ['one', 'two', 'three']) {
      expect(pool.put({ key: 'key', url, value, revision })).toBe(true);
    }
    expect(disposed).toEqual(['one']);
    expect(pool.take('key')?.value).toBe('three');
    expect(pool.take('key')?.value).toBe('two');
  });
});

describe('url invalidation', () => {
  it('drops idle sessions for one URL', () => {
    const { pool, disposed } = makePool();
    const url = 'https://example.test/mcp';
    const revision = pool.checkout(url);
    expect(pool.put({ key: 'key', url, value: 'idle', revision })).toBe(true);
    pool.invalidateUrl(url);
    expect(disposed).toEqual(['idle']);
    expect(pool.take('key')).toBeUndefined();
  });

  it('refuses to pool a session checked out before invalidation', () => {
    const { pool, disposed } = makePool();
    const url = 'https://example.test/mcp';
    const staleRevision = pool.checkout(url);
    pool.invalidateUrl(url);
    expect(pool.put({ key: 'key', url, value: 'stale', revision: staleRevision })).toBeFalsy();
    expect(disposed).toEqual([]);
    pool.discard(url);
    const freshRevision = pool.checkout(url);
    expect(pool.put({ key: 'key', url, value: 'fresh', revision: freshRevision })).toBe(true);
    expect(pool.take('key')?.value).toBe('fresh');
  });

  it('reports a checked-out revision as stale after invalidation', () => {
    const { pool } = makePool();
    const url = 'https://example.test/mcp';
    const revision = pool.checkout(url);
    expect(pool.isCurrent(url, revision)).toBe(true);
    pool.invalidateUrl(url);
    expect(pool.isCurrent(url, revision)).toBeFalsy();
    pool.discard(url);
  });

  it('clear drops idle sessions and invalidates checked-out ones', () => {
    const { pool, disposed } = makePool();
    const url = 'https://example.test/mcp';
    const idleRevision = pool.checkout(url);
    expect(pool.put({ key: 'idle', url, value: 'idle-value', revision: idleRevision })).toBe(true);
    const activeRevision = pool.checkout(url);
    pool.clear();
    expect(disposed).toEqual(['idle-value']);
    expect(pool.put({ key: 'active', url, value: 'stale', revision: activeRevision })).toBeFalsy();
    pool.discard(url);
  });
});
