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
export const PROVIDER_JWKS_DISCOVERY_CACHE_TTL_MS = PROVIDER_JWKS_CACHE_TTL_MS;
export const PROVIDER_JWKS_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
export const PROVIDER_JWKS_FORCE_REFRESH_COOLDOWN_MS = 30 * 1000;
export const PROVIDER_JWKS_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_PROVIDER_JWKS_SCOPE = 'provider';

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
  /**
   * Trust boundary for negative-cache and cooldown state. Key sets stay shared by resolved JWKS
   * URL, while failure/cooldown state is kept per scope so a workload-configured issuer cannot
   * arm or suppress a provider's refresh through a shared URL.
   */
  stateScope?: string;
};

type CachedJwks = {
  keys: readonly JWK[];
  fetchedAt: number;
};

type NegativeCacheEntry = {
  until: number;
  reason?: string;
};

type DiscoveryMapping = {
  jwksUrl: string;
  mappedAt: number;
};

const jwksCache = new Map<string, CachedJwks>();
const negativeCache = new Map<string, NegativeCacheEntry>();
const lastForceRefreshAt = new Map<string, number>();
const discoveryToJwksUrl = new Map<string, DiscoveryMapping>();

function stateKey(scope: string, url: string): string {
  return `${scope}\u0000${url}`;
}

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
export function mappedProviderJwksUrl(discoveryUrl: string, now = Date.now()): string | undefined {
  const mapping = discoveryToJwksUrl.get(discoveryUrl);
  if (mapping === undefined) return undefined;
  if (now - mapping.mappedAt >= PROVIDER_JWKS_DISCOVERY_CACHE_TTL_MS) {
    discoveryToJwksUrl.delete(discoveryUrl);
    return undefined;
  }
  return mapping.jwksUrl;
}

export function mapProviderJwksUrl(discoveryUrl: string, jwksUrl: string, now = Date.now()): void {
  setBounded(discoveryToJwksUrl, discoveryUrl, { jwksUrl, mappedAt: now });
}

export function unmapProviderJwksUrl(discoveryUrl: string): void {
  discoveryToJwksUrl.delete(discoveryUrl);
}

export function providerJwksNegativeCacheEntry(
  url: string,
  now = Date.now(),
  scope = DEFAULT_PROVIDER_JWKS_SCOPE
): NegativeCacheEntry | undefined {
  const key = stateKey(scope, url);
  const entry = negativeCache.get(key);
  if (entry === undefined) return undefined;
  if (now >= entry.until) {
    negativeCache.delete(key);
    return undefined;
  }
  return entry;
}

export function markProviderJwksNegativeCache(
  url: string,
  now = Date.now(),
  reason?: string,
  scope = DEFAULT_PROVIDER_JWKS_SCOPE
): void {
  setBounded(negativeCache, stateKey(scope, url), {
    until: now + PROVIDER_JWKS_NEGATIVE_CACHE_TTL_MS,
    ...(reason === undefined ? {} : { reason }),
  });
}

export function clearProviderJwksNegativeCacheEntry(
  url: string,
  scope = DEFAULT_PROVIDER_JWKS_SCOPE
): void {
  negativeCache.delete(stateKey(scope, url));
}

export function providerJwksForceRefreshCooldownActive(
  jwksUrl: string,
  now = Date.now(),
  scope = DEFAULT_PROVIDER_JWKS_SCOPE
): boolean {
  const last = lastForceRefreshAt.get(stateKey(scope, jwksUrl));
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
  const scope = options.stateScope ?? DEFAULT_PROVIDER_JWKS_SCOPE;
  const cacheStateKey = stateKey(scope, jwksUrl);
  const cached = jwksCache.get(jwksUrl);

  if (
    !forceRefresh &&
    cached !== undefined &&
    currentNow - cached.fetchedAt < PROVIDER_JWKS_CACHE_TTL_MS
  ) {
    options.onOutcome?.('hit');
    return { keys: cached.keys, refreshed: false };
  }

  const negative = providerJwksNegativeCacheEntry(jwksUrl, currentNow, scope);
  if (negative !== undefined) {
    options.onOutcome?.('negative_hit');
    throw options.negativeCacheError?.(negative.reason) ?? new Error('jwks_negative_cache');
  }

  if (forceRefresh) {
    if (providerJwksForceRefreshCooldownActive(jwksUrl, currentNow, scope)) {
      options.onOutcome?.('cooldown');
      return { keys: cached?.keys ?? [], refreshed: false };
    }
    options.onOutcome?.('force_refresh');
    setBounded(lastForceRefreshAt, cacheStateKey, currentNow);
  } else {
    options.onOutcome?.('miss');
  }

  try {
    const keys = await fetcher(jwksUrl);
    negativeCache.delete(cacheStateKey);
    setBounded(jwksCache, jwksUrl, { keys, fetchedAt: now() });
    return { keys, refreshed: true };
  } catch (error) {
    markProviderJwksNegativeCache(jwksUrl, now(), options.negativeCacheReason?.(error), scope);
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
