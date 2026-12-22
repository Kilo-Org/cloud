import { createLocalJWKSet, type JWK, type JWTVerifyGetKey } from 'jose';

/**
 * The one in-isolate cache of remote provider JWKS. Sign-in ID token verification, OpenAI
 * back-channel logout, workload OIDC/SSF issuer fetching, and the development STS stand-in all
 * read and refresh through this module so a key rotation seen by one flow updates the key set
 * seen by every other flow for the same resolved JWKS URL.
 *
 * Module-level state is plain data only (never Promises, which wedge in workerd if a request
 * cancels). The key-set cache is keyed by resolved JWKS URL; OIDC issuers also keep a bounded
 * mapping from their discovery URL to the `jwks_uri` it named.
 */

export const PROVIDER_JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
export const PROVIDER_JWKS_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
export const PROVIDER_JWKS_FORCE_REFRESH_COOLDOWN_MS = 30 * 1000;
export const PROVIDER_JWKS_CACHE_MAX_ENTRIES = 256;

export type ProviderJwksCacheOutcome =
  | 'hit'
  | 'miss'
  | 'negative_hit'
  | 'force_refresh'
  | 'cooldown';

export type ProviderJwksLoadResult = {
  keys: readonly JWK[];
  /** True only when this call fetched a fresh key set and stored it in the shared cache. */
  refreshed: boolean;
};

export type ProviderJwksFetcher = (jwksUrl: string) => Promise<readonly JWK[]>;

export type ProviderJwksLoadOptions = {
  now?: () => number;
  /** Error thrown on a negative-cache hit, so each flow keeps its own public error contract. */
  negativeCacheError?: (reason?: string) => Error;
  /** Plain string stored with the negative-cache entry so a timeout stays classified as one. */
  negativeCacheReason?: (error: unknown) => string | undefined;
  onOutcome?: (outcome: ProviderJwksCacheOutcome) => void;
};

type CachedJwks = {
  keys: readonly JWK[];
  fetchedAt: number;
};

type NegativeCacheEntry = {
  until: number;
  reason?: string;
};

const jwksCache = new Map<string, CachedJwks>();
const negativeCache = new Map<string, NegativeCacheEntry>();
const lastForceRefreshAt = new Map<string, number>();
const discoveryToJwksUrl = new Map<string, string>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) {
    map.delete(key);
    map.set(key, value);
    return;
  }
  if (map.size >= PROVIDER_JWKS_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Clears every piece of the shared provider JWKS cache; tests use it between independent runs. */
export function clearProviderJwksCache(): void {
  jwksCache.clear();
  negativeCache.clear();
  lastForceRefreshAt.clear();
  discoveryToJwksUrl.clear();
}

/** The discovery URL → resolved JWKS URL mapping OIDC issuer resolution keeps. */
export function mappedProviderJwksUrl(discoveryUrl: string): string | undefined {
  return discoveryToJwksUrl.get(discoveryUrl);
}

export function mapProviderJwksUrl(discoveryUrl: string, jwksUrl: string): void {
  setBounded(discoveryToJwksUrl, discoveryUrl, jwksUrl);
}

export function providerJwksNegativeCacheEntry(
  url: string,
  now = Date.now()
): NegativeCacheEntry | undefined {
  const entry = negativeCache.get(url);
  if (entry === undefined) return undefined;
  if (now >= entry.until) {
    negativeCache.delete(url);
    return undefined;
  }
  return entry;
}

export function markProviderJwksNegativeCache(
  url: string,
  now = Date.now(),
  reason?: string
): void {
  setBounded(negativeCache, url, {
    until: now + PROVIDER_JWKS_NEGATIVE_CACHE_TTL_MS,
    ...(reason === undefined ? {} : { reason }),
  });
}

export function clearProviderJwksNegativeCacheEntry(url: string): void {
  negativeCache.delete(url);
}

export function providerJwksForceRefreshCooldownActive(jwksUrl: string, now = Date.now()): boolean {
  const last = lastForceRefreshAt.get(jwksUrl);
  return last !== undefined && now - last < PROVIDER_JWKS_FORCE_REFRESH_COOLDOWN_MS;
}

/**
 * Reads the shared key set for `jwksUrl`, fetching through `fetcher` only on a cache miss.
 *
 * - A non-forced fetch does not arm the forced-refresh cooldown.
 * - A forced refresh inside the cooldown returns the cached keys with `refreshed: false` and
 *   performs no fetch.
 * - A negative-cache hit is checked before any fetch (including forced refreshes) and throws the
 *   flow's own negative-cache error.
 */
export async function loadProviderJwks(
  jwksUrl: string,
  forceRefresh: boolean,
  fetcher: ProviderJwksFetcher,
  options: ProviderJwksLoadOptions = {}
): Promise<ProviderJwksLoadResult> {
  const now = options.now ?? Date.now;
  const currentNow = now();
  const cached = jwksCache.get(jwksUrl);

  if (
    !forceRefresh &&
    cached !== undefined &&
    currentNow - cached.fetchedAt < PROVIDER_JWKS_CACHE_TTL_MS
  ) {
    options.onOutcome?.('hit');
    return { keys: cached.keys, refreshed: false };
  }

  const negative = providerJwksNegativeCacheEntry(jwksUrl, currentNow);
  if (negative !== undefined) {
    options.onOutcome?.('negative_hit');
    throw options.negativeCacheError?.(negative.reason) ?? new Error('jwks_negative_cache');
  }

  if (forceRefresh) {
    if (providerJwksForceRefreshCooldownActive(jwksUrl, currentNow)) {
      options.onOutcome?.('cooldown');
      return { keys: cached?.keys ?? [], refreshed: false };
    }
    options.onOutcome?.('force_refresh');
    setBounded(lastForceRefreshAt, jwksUrl, currentNow);
  } else {
    options.onOutcome?.('miss');
  }

  try {
    const keys = await fetcher(jwksUrl);
    negativeCache.delete(jwksUrl);
    setBounded(jwksCache, jwksUrl, { keys, fetchedAt: now() });
    return { keys, refreshed: true };
  } catch (error) {
    markProviderJwksNegativeCache(jwksUrl, now(), options.negativeCacheReason?.(error));
    throw error;
  }
}

/**
 * Builds the key resolver for `jwtVerify` using `jose`'s local key-set selection: signing-only keys
 * (`use: 'sig'`, `key_ops` including `verify`), matching `kty`/`crv`/`alg`, and a matching `kid`
 * are required, so incompatible keys stay JOSE errors instead of WebCrypto import failures.
 */
export function providerJwksKeyResolver(keys: readonly JWK[]): JWTVerifyGetKey {
  return createLocalJWKSet({ keys: [...keys] });
}
