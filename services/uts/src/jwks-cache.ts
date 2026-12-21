/**
 * The single in-isolate JWKS cache shared by every UTS consumer (Workload OIDC discovery/JWKS,
 * sign-in provider ID-token verification, and OpenAI back-channel logout).
 *
 * Entries are keyed only by the JWKS or discovery URL and hold plain data (never Promises, which
 * wedge in workerd if a request cancels). One policy applies to every issuer:
 * - a positive key set is reusable for 5 minutes;
 * - a failed load blocks refetches for 30 seconds (negative-cache backoff);
 * - a forced refresh (key rotation) may run at most once per 30 seconds;
 * - every map is bounded to 256 entries with oldest-entry eviction.
 */

export const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
export const JWKS_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
export const JWKS_FORCE_REFRESH_COOLDOWN_MS = 30 * 1000;
export const JWKS_CACHE_MAX_ENTRIES = 256;

type CachedKeys = { keys: readonly unknown[]; expiresAt: number };

export type CachedJwksRead<T> =
  | { status: 'hit'; keys: T }
  | { status: 'negative'; until: number }
  | { status: 'miss' };

const positiveCache = new Map<string, CachedKeys>();
const negativeCache = new Map<string, number>();
const lastForceRefreshAt = new Map<string, number>();

function boundedSet<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key) && map.size >= JWKS_CACHE_MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

/** Clears every cached key set, negative entry, and refresh cooldown in this isolate. */
export function clearJwksCache(): void {
  positiveCache.clear();
  negativeCache.clear();
  lastForceRefreshAt.clear();
}

/**
 * Reads the shared positive cache first, then the shared negative cache. A fresh positive entry
 * wins; an expired positive entry is a miss unless a negative entry is still in its backoff window.
 */
export function readCachedJwks<T = readonly unknown[]>(
  url: string,
  now: number
): CachedJwksRead<T> {
  const cached = positiveCache.get(url);
  if (cached !== undefined && cached.expiresAt > now) {
    return { status: 'hit', keys: cached.keys as T };
  }
  const negativeUntil = negativeCache.get(url);
  if (negativeUntil !== undefined && negativeUntil > now) {
    return { status: 'negative', until: negativeUntil };
  }
  return { status: 'miss' };
}

/** The cached key set for `url` even if its positive TTL has expired, for cooldown fallbacks. */
export function peekCachedJwks<T = readonly unknown[]>(url: string): T | undefined {
  return positiveCache.get(url)?.keys as T | undefined;
}

/** Stores a freshly loaded key set and removes any negative entry for `url`. */
export function cacheJwks(url: string, keys: readonly unknown[], now: number): void {
  negativeCache.delete(url);
  boundedSet(positiveCache, url, { keys, expiresAt: now + JWKS_CACHE_TTL_MS });
}

/** Records a failed load once in the shared negative cache for the 30-second backoff window. */
export function recordJwksFailure(url: string, now: number): void {
  boundedSet(negativeCache, url, now + JWKS_NEGATIVE_CACHE_TTL_MS);
}

/** Whether a failed load for `url` is still inside its negative-cache backoff window. */
export function isJwksNegativeCached(url: string, now: number): boolean {
  const until = negativeCache.get(url);
  return until !== undefined && until > now;
}

/** Whether a forced refresh for `url` is still inside its 30-second cooldown. */
export function isJwksRefreshCoolingDown(url: string, now: number): boolean {
  const last = lastForceRefreshAt.get(url);
  return last !== undefined && now - last < JWKS_FORCE_REFRESH_COOLDOWN_MS;
}

/** Arms the forced-refresh cooldown for `url`; initial/TTL fetches must not call this. */
export function recordJwksRefresh(url: string, now: number): void {
  boundedSet(lastForceRefreshAt, url, now);
}
