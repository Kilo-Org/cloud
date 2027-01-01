import { afterEach, expect, it, vi } from 'vitest';
import { cacheLimits, openDecodeScope, resetDecodedCache } from './decoded-cache.js';

afterEach(() => {
  vi.restoreAllMocks();
  resetDecodedCache();
});

const openScope = (cacheKey: string) => {
  const scope = openDecodeScope(cacheKey, 'tool-arguments');
  if (scope === undefined) {
    throw new Error('expected a cache scope');
  }
  return scope;
};

const cached = (
  cacheKey: string,
  source: string,
  decode: (source: string) => unknown = JSON.parse
): unknown => {
  const scope = openScope(cacheKey);
  try {
    return scope.read(source, decode, value => structuredClone(value));
  } finally {
    scope.finish();
  }
};

const failedScope = (cacheKey: string, source: string) => {
  const scope = openScope(cacheKey);
  const fail = () => {
    throw new Error('malformed');
  };
  expect(() => scope.read(source, fail, value => value)).toThrow('malformed');
  return scope;
};

it('keeps caching in a live session after expiry prunes the old one', () => {
  const parse = vi.spyOn(JSON, 'parse');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  expect(cached('ses_ttl_refill', '{"v":1}')).toEqual({ v: 1 });
  clock.mockReturnValue(1_000_000 + cacheLimits.ttlMs + 1);
  expect([0, 1, 2].map(() => cached('ses_ttl_refill', '{"v":1}'))).toEqual([
    { v: 1 },
    { v: 1 },
    { v: 1 },
  ]);
  expect(parse).toHaveBeenCalledTimes(2);
});

it('does not cache failed decodes and caches later successes', () => {
  const decode = vi.fn((source: string) => {
    if (source === 'bad') {
      throw new Error('malformed');
    }
    return JSON.parse(source) as unknown;
  });
  expect(() => cached('ses_bad', 'bad', decode)).toThrow('malformed');
  expect(cached('ses_bad', '{"v":1}', decode)).toEqual({ v: 1 });
  expect(cached('ses_bad', '{"v":1}', decode)).toEqual({ v: 1 });
  expect(decode).toHaveBeenCalledTimes(2);
});

it('prunes a session emptied by failed decodes without dropping a newer cached entry', () => {
  const parse = vi.spyOn(JSON, 'parse');
  const first = failedScope('ses_failed_prune', 'bad');
  const second = failedScope('ses_failed_prune', 'other-bad');
  second.finish();
  expect(cached('ses_failed_prune', '{"v":1}')).toEqual({ v: 1 });
  first.finish();
  expect(cached('ses_failed_prune', '{"v":1}')).toEqual({ v: 1 });
  expect(parse.mock.calls.length).toBe(1);
});

it('skips oversized sources without evicting existing entries and caches later normal ones', () => {
  const decode = vi.fn((source: string) => source);
  const scope = openScope('ses_big');
  try {
    expect(scope.read('small-before', decode, value => value)).toBe('small-before');
    const big = 'x'.repeat(Math.ceil(cacheLimits.maxBytes / 4) + 1);
    expect([
      scope.read(big, decode, value => value),
      scope.read(big, decode, value => value),
    ]).toEqual([big, big]);
    expect(scope.read('small-before', decode, value => value)).toBe('small-before');
    expect([
      scope.read('small', decode, value => value),
      scope.read('small', decode, value => value),
    ]).toEqual(['small', 'small']);
  } finally {
    scope.finish();
  }
  expect(decode).toHaveBeenCalledTimes(4);
});
