export const PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES = 1000;
export const PROFILE_REDIRECT_PATH_CACHE_TTL_MS = 30_000;

export type ProfileRedirectPathCacheUser = {
  id: string;
  personal_account_disabled: boolean;
};

type CacheEntry = {
  path: string;
  organizationId: string | null;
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

function normalizeId(id: string): string {
  return id.trim().toLowerCase();
}

function cacheKey(userId: string, personalAccountDisabled: boolean): string {
  return `${normalizeId(userId)}:${personalAccountDisabled ? '1' : '0'}`;
}

function organizationIdFromPath(path: string): string | null {
  const prefix = '/organizations/';
  if (!path.startsWith(prefix)) return null;
  const organizationId = path.slice(prefix.length);
  return organizationId.length > 0 ? organizationId : null;
}

function evictOldest(): void {
  while (cache.size > PROFILE_REDIRECT_PATH_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) return;
    cache.delete(oldestKey);
  }
}

/**
 * Bounded LRU + TTL cache with in-flight deduplication over the profile
 * redirect landing-path loader. Keys include both the user and the personal
 * account mode so toggling `personal_account_disabled` never serves a stale
 * landing path across account modes. A rejected load is never cached.
 */
export async function resolveCachedProfileRedirectPath(
  user: ProfileRedirectPathCacheUser,
  loadPath: () => Promise<string>
): Promise<string> {
  const key = cacheKey(user.id, user.personal_account_disabled);
  const now = Date.now();
  const existing = cache.get(key);
  if (existing) {
    if (existing.expiresAt > now) {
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
  const promise = (async () => {
    const path = await loadPath();
    if (startGeneration === generation) {
      cache.delete(key);
      cache.set(key, {
        path,
        organizationId: organizationIdFromPath(path),
        expiresAt: Date.now() + PROFILE_REDIRECT_PATH_CACHE_TTL_MS,
        generation: startGeneration,
      });
      evictOldest();
    }
    return path;
  })();

  const record: InFlightEntry = { promise, generation: startGeneration };
  inFlight.set(key, record);
  try {
    return await promise;
  } finally {
    if (inFlight.get(key) === record) {
      inFlight.delete(key);
    }
  }
}

/**
 * Drops both account-mode entries for a user. Advancing the generation prevents
 * an in-flight lookup started before the write from repopulating stale state.
 */
export function invalidateProfileRedirectPathCache(userId: string): void {
  generation += 1;
  const prefix = `${normalizeId(userId)}:`;
  for (const key of [...cache.keys()]) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
    }
  }
  // Every in-flight lookup started before this invalidation belongs to the old
  // generation; none may be reused or cached.
  inFlight.clear();
}

/**
 * Drops cached entries that point at an organization as well as fallback
 * entries (which have no organization) such as `/profile` and
 * `/connected-accounts`, since an organization or entitlement change can move
 * any user between an organization page and a personal fallback route.
 */
export function invalidateProfileRedirectPathCacheForOrganization(organizationId: string): void {
  generation += 1;
  const normalizedId = normalizeId(organizationId);
  for (const [key, entry] of cache) {
    if (entry.organizationId === null || normalizeId(entry.organizationId) === normalizedId) {
      cache.delete(key);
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
