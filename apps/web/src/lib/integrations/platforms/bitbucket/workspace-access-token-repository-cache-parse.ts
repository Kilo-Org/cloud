import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { z } from 'zod';

const CachedRepositorySchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    full_name: z.string().min(3),
    private: z.boolean(),
    default_branch: z.string().min(1).optional(),
  })
  .strict();

const CachedRepositoryListSchema = z
  .array(CachedRepositorySchema)
  .max(BITBUCKET_MAX_REPOSITORY_ITEMS);

export const BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES = 64;
export const BITBUCKET_REPOSITORY_CACHE_TTL_MS = 60_000;

export type ParsedCachedBitbucketRepository = {
  id: string;
  workspaceUuid: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch?: string;
};

export type ParsedCachedBitbucketRepositories = {
  status: 'available';
  repositories: ParsedCachedBitbucketRepository[];
  syncedAt: string;
};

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

export function belongsToBitbucketWorkspace(fullName: string, workspaceSlug: string): boolean {
  const segments = fullName.split('/');
  return segments.length === 2 && segments[0] === workspaceSlug && segments[1].length > 0;
}

export function parseCachedBitbucketRepositories(
  repositoriesValue: unknown,
  repositoriesSyncedAt: string | null,
  workspace: { uuid: string; slug: string }
): ParsedCachedBitbucketRepositories | null {
  if (repositoriesValue === null || repositoriesSyncedAt === null) return null;
  if (
    !Array.isArray(repositoriesValue) ||
    repositoriesValue.length > BITBUCKET_MAX_REPOSITORY_ITEMS
  ) {
    return null;
  }
  const repositories = CachedRepositoryListSchema.safeParse(repositoriesValue);
  if (!repositories.success) return null;

  const ids = new Set<string>();
  const fullNames = new Set<string>();
  const projected: ParsedCachedBitbucketRepository[] = [];
  for (const repository of repositories.data) {
    if (
      !belongsToBitbucketWorkspace(repository.full_name, workspace.slug) ||
      ids.has(repository.id) ||
      fullNames.has(repository.full_name)
    ) {
      return null;
    }
    ids.add(repository.id);
    fullNames.add(repository.full_name);
    projected.push({
      id: repository.id,
      workspaceUuid: workspace.uuid,
      name: repository.name,
      fullName: repository.full_name,
      private: repository.private,
      defaultBranch: repository.default_branch,
    });
  }

  return {
    status: 'available',
    repositories: projected,
    syncedAt: new Date(repositoriesSyncedAt).toISOString(),
  };
}
