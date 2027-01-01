import { afterEach, expect, it, vi } from 'vitest';
import { cacheLimits, openDecodeScope, resetDecodedCache } from './decoded-cache.js';

afterEach(() => {
  vi.restoreAllMocks();
  resetDecodedCache();
});

const cached = (
  cacheKey: string,
  source: string,
  decode: (source: string) => unknown = JSON.parse
): unknown => {
  const scope = openDecodeScope(cacheKey, 'tool-arguments');
  if (scope === undefined) {
    throw new Error('expected a cache scope');
  }
  try {
    return scope.read(source, decode, value => structuredClone(value));
  } finally {
    scope.finish();
  }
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

it('skips oversized sources without caching later normal ones', () => {
  const decode = vi.fn((source: string) => source);
  const big = 'x'.repeat(Math.ceil(cacheLimits.maxBytes / 4) + 1);
  expect([cached('ses_big', big, decode), cached('ses_big', big, decode)]).toEqual([big, big]);
  expect(cached('ses_big', 'small', decode)).toBe('small');
  expect(cached('ses_big', 'small', decode)).toBe('small');
  expect(decode).toHaveBeenCalledTimes(3);
});
