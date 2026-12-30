import { sql, type SQL } from 'drizzle-orm';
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

export const BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES = 64;
export const BITBUCKET_REPOSITORY_CACHE_TTL_MS = 60_000;

const BITBUCKET_REPOSITORY_UUID_SQL_PATTERN =
  '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$';

/**
 * SQL predicate mirroring `parseCachedBitbucketRepositories` for readers that
 * need a cache summary without projecting the full repository array.
 */
export function bitbucketRepositoryCacheValidSql(
  repositories: SQL,
  workspaceSlug: SQL
): SQL<boolean> {
  return sql<boolean>`case
    when jsonb_typeof(${repositories}) is distinct from 'array' then false
    when jsonb_array_length(${repositories}) > ${BITBUCKET_MAX_REPOSITORY_ITEMS} then false
    when exists (
      select 1
      from jsonb_array_elements(${repositories}) as elem(value)
      where case
        when jsonb_typeof(elem.value) is distinct from 'object' then true
        else (
          (elem.value - array['id', 'name', 'full_name', 'private', 'default_branch']::text[]) <> '{}'::jsonb
          or jsonb_typeof(elem.value -> 'id') is distinct from 'string'
          or coalesce((elem.value ->> 'id') !~ ${BITBUCKET_REPOSITORY_UUID_SQL_PATTERN}, true)
          or jsonb_typeof(elem.value -> 'name') is distinct from 'string'
          or coalesce(length(elem.value ->> 'name') < 1, true)
          or jsonb_typeof(elem.value -> 'full_name') is distinct from 'string'
          or coalesce(length(elem.value ->> 'full_name') < 3, true)
          or jsonb_typeof(elem.value -> 'private') is distinct from 'boolean'
          or (
            jsonb_exists(elem.value, 'default_branch')
            and (
              jsonb_typeof(elem.value -> 'default_branch') is distinct from 'string'
              or coalesce(length(elem.value ->> 'default_branch') < 1, true)
            )
          )
          or array_length(string_to_array(elem.value ->> 'full_name', '/'), 1) is distinct from 2
          or split_part(elem.value ->> 'full_name', '/', 1) is distinct from ${workspaceSlug}
          or length(split_part(elem.value ->> 'full_name', '/', 2)) < 1
        )
      end
    ) then false
    when (
      select count(*) <> count(distinct elem.value ->> 'id')
      from jsonb_array_elements(${repositories}) as elem(value)
    ) then false
    when (
      select count(*) <> count(distinct elem.value ->> 'full_name')
      from jsonb_array_elements(${repositories}) as elem(value)
    ) then false
    else true
  end`;
}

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
