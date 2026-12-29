/**
 * Bounded process-local cache of the authenticated landing path for a user.
 *
 * Resolving the path runs a multi-table query across memberships, organizations,
 * billing parent and the latest seat purchase. Landing redirects (especially `/`)
 * repeat that query on every request, so the resolved path is cached in-process
 * for `PROFILE_REDIRECT_PATH_CACHE_TTL_MS`.
 *
 * The cache mirrors `organization-entitlement-cache.ts`: at most
 * `PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES` entries with LRU eviction, in-flight
 * deduplication, generation fencing against stale in-flight writes, and explicit
 * user/organization invalidation. Mutations invalidate immediately on the writing
 * instance; other instances converge within the TTL.
 */

export const PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES = 1000;
export const PROFILE_REDIRECT_PATH_CACHE_TTL_MS = 30_000;

export type ProfileRedirectPathLoadResult = {
  path: string;
  /**
   * Organization IDs that affect this path: the candidate organizations (at most
   * two) and their live billing parent IDs, or the single selected organization
   * for a personal-account-disabled user. Used to evict affected users only.
   */
  relatedOrganizationIds: readonly string[];
};

export type ReadCachedProfileRedirectPathOptions = {
  now?: () => number;
};

type CacheEntry = {
  path: string;
  relatedOrganizationIds: string[];
  expiresAt: number;
  generation: number;
};

type InFlightEntry = {
  promise: Promise<string>;
  generation: number;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
let generation = 0;

function normalizeUserId(userId: string): string {
  return userId.trim().toLowerCase();
}

function normalizeOrganizationId(organizationId: string): string {
  return organizationId.trim().toLowerCase();
}

function cacheKey(normalizedUserId: string, personalAccountDisabled: boolean): string {
  return `${normalizedUserId}:${personalAccountDisabled ? '1' : '0'}`;
}

function normalizeRelatedOrganizationIds(ids: readonly string[]): string[] {
  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const normalized = normalizeOrganizationId(id);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    normalizedIds.push(normalized);
  }
  return normalizedIds;
}

function evictOldest(): void {
  while (cache.size > PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) return;
    cache.delete(oldestKey);
  }
}

/**
 * Reads the cached landing path for a user, loading it on a miss. Concurrent
 * reads for the same user and personal-account state share one in-flight load.
 * A rejected load is never cached. A global generation increments on every
 * invalidation or clear so an in-flight load started before a mutation cannot
 * repopulate stale state.
 */
export async function readCachedProfileRedirectPath(
  userId: string,
  personalAccountDisabled: boolean,
  load: () => Promise<ProfileRedirectPathLoadResult>,
  options: ReadCachedProfileRedirectPathOptions = {}
): Promise<string> {
  const normalizedUserId = normalizeUserId(userId);
  const key = cacheKey(normalizedUserId, Boolean(personalAccountDisabled));
  const now = options.now ?? Date.now;
  const currentTime = now();

  const existing = cache.get(key);
  if (existing) {
    if (existing.expiresAt > currentTime) {
      // Move the entry to the most-recently-used end of the Map.
      cache.delete(key);
      cache.set(key, existing);
      return existing.path;
    }
    cache.delete(key);
  }

  const pending = inFlight.get(key);
  if (pending && pending.generation === generation) {
    return pending.promise;
  }

  const startGeneration = generation;
  const record = {} as InFlightEntry;
  // Register before invoking the loader so a synchronous throw still cleans up
  // this record in `finally` instead of leaving it behind for later reads.
  inFlight.set(key, record);
  const promise = (async () => {
    try {
      const result = await load();
      if (startGeneration === generation && inFlight.get(key) === record) {
        cache.delete(key);
        cache.set(key, {
          path: result.path,
          relatedOrganizationIds: normalizeRelatedOrganizationIds(result.relatedOrganizationIds),
          expiresAt: now() + PROFILE_REDIRECT_PATH_CACHE_TTL_MS,
          generation: startGeneration,
        });
        evictOldest();
      }
      return result.path;
    } finally {
      if (inFlight.get(key) === record) {
        inFlight.delete(key);
      }
    }
  })();
  record.promise = promise;
  record.generation = startGeneration;
  return promise;
}

/** Drops both personal-account-state entries for one user. */
export function invalidateProfileRedirectPathCache(userId: string): void {
  generation += 1;
  const normalizedUserId = normalizeUserId(userId);
  if (normalizedUserId) {
    const prefix = `${normalizedUserId}:`;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) {
        cache.delete(key);
      }
    }
  }
  inFlight.clear();
}

/**
 * Drops every cached user whose candidate organizations or billing parents
 * include `organizationId`, leaving unrelated users cached.
 */
export function invalidateProfileRedirectPathCacheForOrganization(organizationId: string): void {
  generation += 1;
  const normalizedId = normalizeOrganizationId(organizationId);
  if (normalizedId) {
    for (const [key, entry] of cache) {
      if (entry.relatedOrganizationIds.includes(normalizedId)) {
        cache.delete(key);
      }
    }
  }
  inFlight.clear();
}

/** Test helper that empties the process-local cache and resets its generation. */
export function clearProfileRedirectPathCache(): void {
  generation += 1;
  cache.clear();
  inFlight.clear();
}
