import type {
  ParsedCachedBitbucketRepositories,
  ParsedCachedBitbucketRepository,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export {
  belongsToBitbucketWorkspace,
  parseCachedBitbucketRepositories,
  type ParsedCachedBitbucketRepositories,
  type ParsedCachedBitbucketRepository,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export const BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES = 64;
export const BITBUCKET_REPOSITORY_CACHE_TTL_MS = 60_000;

export type BitbucketRepositoryCacheKey = {
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
  repositoriesSyncedAt: string;
  repositoryCount: number;
};

type BitbucketRepositoryCacheEntry = {
  integrationId: string;
  value: ParsedCachedBitbucketRepositories;
  expiresAt: number;
};

const bitbucketRepositoryCache = new Map<string, BitbucketRepositoryCacheEntry>();

function repositoryCacheCompositeKey(key: BitbucketRepositoryCacheKey): string {
  return JSON.stringify([
    key.integrationId,
    key.workspaceUuid,
    key.workspaceSlug,
    key.repositoriesSyncedAt,
    key.repositoryCount,
  ]);
}

function cloneRepositories(
  repositories: ParsedCachedBitbucketRepository[]
): ParsedCachedBitbucketRepository[] {
  return repositories.map(repository => ({ ...repository }));
}

function trimBitbucketRepositoryCache(now: number): void {
  for (const [compositeKey, entry] of bitbucketRepositoryCache) {
    if (entry.expiresAt <= now) bitbucketRepositoryCache.delete(compositeKey);
  }
  while (bitbucketRepositoryCache.size >= BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES) {
    const oldestKey = bitbucketRepositoryCache.keys().next().value;
    if (oldestKey === undefined) return;
    bitbucketRepositoryCache.delete(oldestKey);
  }
}

export function getCachedBitbucketRepositories(
  key: BitbucketRepositoryCacheKey
): ParsedCachedBitbucketRepositories | null {
  const compositeKey = repositoryCacheCompositeKey(key);
  const entry = bitbucketRepositoryCache.get(compositeKey);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    bitbucketRepositoryCache.delete(compositeKey);
    return null;
  }
  // Refresh recency so eviction removes the least recently used entry.
  bitbucketRepositoryCache.delete(compositeKey);
  bitbucketRepositoryCache.set(compositeKey, entry);
  return {
    ...entry.value,
    repositories: cloneRepositories(entry.value.repositories),
  };
}

export function setCachedBitbucketRepositories(
  key: BitbucketRepositoryCacheKey,
  value: ParsedCachedBitbucketRepositories
): void {
  const compositeKey = repositoryCacheCompositeKey(key);
  const now = Date.now();
  if (bitbucketRepositoryCache.has(compositeKey)) {
    bitbucketRepositoryCache.delete(compositeKey);
  }
  trimBitbucketRepositoryCache(now);
  bitbucketRepositoryCache.set(compositeKey, {
    integrationId: key.integrationId,
    value: { ...value, repositories: cloneRepositories(value.repositories) },
    expiresAt: now + BITBUCKET_REPOSITORY_CACHE_TTL_MS,
  });
}

export function invalidateBitbucketRepositoryCache(integrationId?: string): void {
  if (integrationId === undefined) {
    bitbucketRepositoryCache.clear();
    return;
  }
  for (const [key, entry] of bitbucketRepositoryCache) {
    if (entry.integrationId === integrationId) bitbucketRepositoryCache.delete(key);
  }
}
