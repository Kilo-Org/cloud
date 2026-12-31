import {
  BITBUCKET_MAX_REPOSITORY_ITEMS,
  type ParsedCachedBitbucketRepositories,
  type ParsedCachedBitbucketRepository,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export {
  belongsToBitbucketWorkspace,
  parseCachedBitbucketRepositories,
  type ParsedCachedBitbucketRepositories,
  type ParsedCachedBitbucketRepository,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export type BitbucketCachedRepositoryMetadata =
  | {
      status: 'available';
      repositories: [];
      syncedAt: string;
      totalCount: number;
    }
  | {
      status: 'uninitialized';
      repositories: [];
      syncedAt: null;
    };

export type BitbucketCachedRepositoryPage = {
  status: 'available' | 'uninitialized';
  items: ParsedCachedBitbucketRepository[];
  totalCount: number;
  nextOffset: number | null;
  syncedAt: string | null;
};

export function projectCachedBitbucketRepositoryMetadata(input: {
  repositoryCount: number | null;
  repositoriesSyncedAt: string | null;
  workspace: { uuid: string; slug: string } | null;
}): BitbucketCachedRepositoryMetadata {
  if (
    input.workspace === null ||
    input.repositoriesSyncedAt === null ||
    input.repositoryCount === null
  ) {
    return { status: 'uninitialized', repositories: [], syncedAt: null };
  }
  if (
    !Number.isInteger(input.repositoryCount) ||
    input.repositoryCount < 0 ||
    input.repositoryCount > BITBUCKET_MAX_REPOSITORY_ITEMS
  ) {
    return { status: 'uninitialized', repositories: [], syncedAt: null };
  }
  const syncedAt = new Date(input.repositoriesSyncedAt);
  if (!Number.isFinite(syncedAt.getTime())) {
    return { status: 'uninitialized', repositories: [], syncedAt: null };
  }
  return {
    status: 'available',
    repositories: [],
    syncedAt: syncedAt.toISOString(),
    totalCount: input.repositoryCount,
  };
}

export function buildBitbucketCachedRepositoryPage(
  cache: ParsedCachedBitbucketRepositories | null,
  offset: number,
  limit: number
): BitbucketCachedRepositoryPage {
  if (cache === null || cache.status !== 'available') {
    return {
      status: 'uninitialized',
      items: [],
      totalCount: 0,
      nextOffset: null,
      syncedAt: null,
    };
  }
  const items = cache.repositories.slice(offset, offset + limit);
  const totalCount = cache.repositories.length;
  const consumed = offset + items.length;
  return {
    status: 'available',
    items,
    totalCount,
    nextOffset: consumed < totalCount ? consumed : null,
    syncedAt: cache.syncedAt,
  };
}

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
