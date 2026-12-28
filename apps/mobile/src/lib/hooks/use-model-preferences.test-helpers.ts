import { expect } from 'vitest';

type Preference = { favorites: string[]; lastSelected: unknown };
type CacheKey = readonly unknown[];
type CacheEntry = { key: CacheKey; data: Preference | undefined };

export const cache = new Map<string, CacheEntry>();

export const keyId = (key: CacheKey) => JSON.stringify(key);
const matchesPrefix = (prefix: CacheKey | undefined, key: CacheKey) =>
  prefix !== undefined &&
  prefix.length <= key.length &&
  prefix.every((part, index) => part === key[index]);
export const scopeKey = (input?: { organizationId?: string }) =>
  ['modelPreferences', 'get', input] as CacheKey;
export const PREFIX_KEY = ['modelPreferences', 'get'] as CacheKey;
export const org1 = { organizationId: 'org1' };

export const resetCache = () => {
  cache.clear();
};
export const seed = (input: { organizationId?: string } | undefined, data: Preference) =>
  cache.set(keyId(scopeKey(input)), { key: scopeKey(input), data });
export const seedUnseeded = (input?: { organizationId?: string }) =>
  cache.set(keyId(scopeKey(input)), { key: scopeKey(input), data: undefined });
export const cached = (input: { organizationId?: string } | undefined) =>
  cache.get(keyId(scopeKey(input)))?.data;
export const seedBoth = (favorites: string[], lastSelected: unknown) => {
  seed(undefined, { favorites, lastSelected });
  seed(org1, { favorites, lastSelected });
};
export const expectStaleOnly = (mock: { mock: { calls: unknown[] } }) => {
  expect(mock.mock.calls).toEqual([[{ queryKey: PREFIX_KEY, refetchType: 'none' }]]);
};
export const expectReconcileOnce = (mock: { mock: { calls: unknown[] } }) => {
  expect(mock.mock.calls).toEqual([[{ queryKey: PREFIX_KEY }]]);
};

export const applySetQueryData = (key: CacheKey, updater: unknown) => {
  const previous = cache.get(keyId(key))?.data;
  const next =
    typeof updater === 'function'
      ? (updater as (old: Preference | undefined) => Preference | undefined)(previous)
      : (updater as Preference | undefined);
  if (next !== undefined) {
    cache.set(keyId(key), { key, data: next });
  }
  return next;
};
export const readQueriesData = (filters: { queryKey?: CacheKey }) =>
  [...cache.values()]
    .filter(entry => matchesPrefix(filters.queryKey, entry.key))
    .map(entry => [entry.key, entry.data] as const);
export const updateQueriesData = (
  filters: { queryKey?: CacheKey },
  updater: (old: Preference | undefined) => Preference | undefined
) => {
  for (const entry of cache.values()) {
    if (matchesPrefix(filters.queryKey, entry.key)) {
      const next = updater(entry.data);
      if (next !== undefined && next !== entry.data) {
        cache.set(keyId(entry.key), { key: entry.key, data: next });
      }
    }
  }
};
