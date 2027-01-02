/**
 * SSRF-safe HTTPS URL validation and cached OIDC discovery / JWKS fetching for Workload OIDC
 * token exchange.
 *
 * Security invariants:
 * - HTTPS only, no embedded credentials, no non-default ports except 443.
 * - Rejects IP literals, localhost, `.local`, `.internal`, `.localhost`, and single-label hosts.
 * - Refuses HTTP 3xx redirects (`redirect: 'manual'` + explicit 3xx check), enforces 5s timeout and 256 KiB response cap.
 * - JWKS documents live in the canonical isolate cache (`../jwks-cache`); only discovery metadata
 *   (`issuer`, `jwks_uri`) is cached here.
 */

import { isPrivateHostname } from '@kilocode/app-shared/utils';
import {
  activeJwksFailure,
  canForceRefreshJwks,
  clearCanonicalJwksCache,
  currentJwksCommitSeq,
  ISSUER_CACHED_FAILURE,
  loadIssuerJwks,
  peekJwks,
  peekJwksCommitSeq,
  type IssuerCacheEvent,
  type IssuerJwksLoadResult,
  type JwkKey,
  type JwksFetchOutcome,
} from '../jwks-cache';

export type { JwkKey } from '../jwks-cache';

const JWKS_FETCH_TIMEOUT_MS = 5_000;
const JWKS_MAX_BODY_BYTES = 256 * 1024;
const DISCOVERY_CACHE_TTL_MS = 60 * 60 * 1000;
const DISCOVERY_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
const DISCOVERY_CACHE_MAX_ENTRIES = 256;
/** Workload OIDC/SSF keeps the original five-minute key-set lifetime on the shared cache. */
const ISSUER_JWKS_TTL_MS = 5 * 60 * 1000;
/** Grace beyond the upstream fetch timeouts before a leader slot is considered stale. */
const DISCOVERY_INFLIGHT_GRACE_MS = 1_000;
/** A JWKS-only refresh issues one upstream fetch; full discovery issues two sequentially. */
const JWKS_INFLIGHT_TTL_MS = JWKS_FETCH_TIMEOUT_MS + DISCOVERY_INFLIGHT_GRACE_MS;
/** How long a cache miss waits for another request's refresh before failing fast. */
const DISCOVERY_INFLIGHT_JOIN_DEADLINE_MS = 2 * JWKS_FETCH_TIMEOUT_MS + DISCOVERY_INFLIGHT_GRACE_MS;
/** How often a waiting miss checks whether the in-flight refresh settled. */
const DISCOVERY_INFLIGHT_POLL_MS = 10;
const DISCOVERY_INFLIGHT_MAX_POLLS = Math.ceil(
  DISCOVERY_INFLIGHT_JOIN_DEADLINE_MS / DISCOVERY_INFLIGHT_POLL_MS
);
const DISCOVERY_INFLIGHT_MAX_ENTRIES = 256;

function validatePublicOidcHttpsUrl(raw: string, allowQuery: boolean): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.port !== '' && parsed.port !== '443') return null;
  if (parsed.hash !== '' || parsed.href.includes('#')) return null;
  if (!allowQuery && (parsed.search !== '' || parsed.href.includes('?'))) return null;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost') return null;
  // Reject IPv4 and IPv6 literals outright so callers cannot target private/metadata IPs.
  if (host.startsWith('[') || host.includes(':') || /^\d+(\.\d+){0,3}$/.test(host)) return null;
  if (!host.includes('.')) return null;
  if (isPrivateHostname(host)) return null;

  return parsed;
}

/** Validates an OIDC issuer URL (OIDC Discovery 1.0 forbids query/fragment on issuer). */
export function isAllowedOidcHttpsUrl(raw: string): URL | null {
  return validatePublicOidcHttpsUrl(raw, false);
}

/** Validates a discovered `jwks_uri` URL (same SSRF guards, permitting query parameters). */
export function isAllowedOidcJwksUrl(raw: string): URL | null {
  return validatePublicOidcHttpsUrl(raw, true);
}

export type JwksDocument = {
  keys: JwkKey[];
};

type DiscoveryMetadata = {
  issuer: string;
  jwksUri: string;
  expiresAt: number;
  /** Bounded negative-cache window for the discovery document itself (never for the JWKS). */
  failedUntil: number;
};

// Discovery metadata only: key sets and JWKS failure/cooldown state live in the canonical cache.
const discoveryCache = new Map<string, DiscoveryMetadata>();

/**
 * Discovery/JWKS refresh in flight per discovery URL, as plain data: concurrent misses poll the
 * cache instead of awaiting another request's Promise, which workerd may cancel with that request.
 */
const discoveryInFlight = new Map<string, { startedAt: number; ttlMs: number }>();

/**
 * Prune expired leaders (e.g. requests cancelled before `finally`) and bound the registry.
 * Returns false without evicting a live leader for the same discovery URL, so callers can fail
 * fast instead of starting duplicate upstream fetches.
 */
function tryClaimDiscoveryInFlight(
  discoveryUrl: string,
  slot: { startedAt: number; ttlMs: number }
): boolean {
  const nowMs = slot.startedAt;
  for (const [key, entry] of discoveryInFlight) {
    if (nowMs - entry.startedAt >= entry.ttlMs) {
      discoveryInFlight.delete(key);
    }
  }
  if (discoveryInFlight.has(discoveryUrl)) {
    return false;
  }
  if (discoveryInFlight.size >= DISCOVERY_INFLIGHT_MAX_ENTRIES) {
    const oldestKey = discoveryInFlight.keys().next().value;
    if (oldestKey !== undefined) discoveryInFlight.delete(oldestKey);
  }
  discoveryInFlight.set(discoveryUrl, slot);
  return true;
}

function getDiscoveryMetadata(discoveryUrl: string): DiscoveryMetadata | undefined {
  const metadata = discoveryCache.get(discoveryUrl);
  if (metadata === undefined) return undefined;
  // Promote hits to most-recently-used without extending expiresAt.
  discoveryCache.delete(discoveryUrl);
  discoveryCache.set(discoveryUrl, metadata);
  return metadata;
}

function setDiscoveryMetadata(discoveryUrl: string, metadata: DiscoveryMetadata): void {
  if (discoveryCache.has(discoveryUrl)) {
    discoveryCache.delete(discoveryUrl);
  } else if (discoveryCache.size >= DISCOVERY_CACHE_MAX_ENTRIES) {
    const oldestKey = discoveryCache.keys().next().value;
    if (oldestKey !== undefined) discoveryCache.delete(oldestKey);
  }
  discoveryCache.set(discoveryUrl, metadata);
}

function recordDiscoveryFailure(
  discoveryUrl: string,
  previous: DiscoveryMetadata | undefined,
  failedAt: number
): void {
  const existing = discoveryCache.get(discoveryUrl);
  // A concurrent request may have written newer metadata (a success or its own failure) while
  // this discovery fetch was in flight: never replace or mark that newer entry.
  if (existing !== previous) return;
  const failedUntil = failedAt + DISCOVERY_NEGATIVE_CACHE_TTL_MS;
  if (existing !== undefined) {
    existing.failedUntil = failedUntil;
    return;
  }
  setDiscoveryMetadata(discoveryUrl, {
    issuer: '',
    jwksUri: '',
    expiresAt: 0,
    failedUntil,
  });
}

export function clearOidcJwksCache(): void {
  discoveryCache.clear();
  discoveryInFlight.clear();
  clearCanonicalJwksCache();
}

async function fetchBoundedJson(
  url: string,
  fetcher: typeof fetch,
  timeoutMs = JWKS_FETCH_TIMEOUT_MS
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Cloudflare Workers without `fetch_redirect_error` throws on `redirect: 'error'`,
    // so use `redirect: 'manual'` and explicitly refuse any 3xx response.
    const response = await fetcher(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Kilo-UTS-OIDC/1.0',
      },
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`OIDC fetch refused redirect HTTP ${response.status}`);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`OIDC fetch failed with HTTP ${response.status}`);
    }
    const reader = response.body?.getReader() as
      | ReadableStreamDefaultReader<Uint8Array>
      | undefined;
    if (!reader) {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > JWKS_MAX_BODY_BYTES) {
        throw new Error('OIDC response too large');
      }
      return JSON.parse(text);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      total += chunk.byteLength;
      if (total > JWKS_MAX_BODY_BYTES) {
        reader.releaseLock();
        void response.body?.cancel().catch(() => undefined);
        throw new Error('OIDC response too large');
      }
      chunks.push(chunk);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    reader.releaseLock();
    void response.body?.cancel().catch(() => undefined);
    return JSON.parse(new TextDecoder().decode(merged));
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJwksOutcome(url: string, fetcher: typeof fetch): Promise<JwksFetchOutcome> {
  try {
    const rawJwks = (await fetchBoundedJson(url, fetcher)) as Record<string, unknown>;
    if (!Array.isArray(rawJwks?.keys)) {
      return { ok: false, kind: 'retryable', reason: 'OIDC JWKS document missing keys array' };
    }
    const keys = rawJwks.keys.filter(
      (k): k is JwkKey =>
        typeof k === 'object' && k !== null && typeof (k as JwkKey).kty === 'string'
    );
    return { ok: true, keys };
  } catch (err) {
    return {
      ok: false,
      kind: 'retryable',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * The issuer metadata document that names `jwks_uri`: OIDC Discovery 1.0 appends
 * `/.well-known/openid-configuration` to the issuer; OpenID Shared Signals Framework 1.0 section 7.2
 * inserts `/.well-known/ssf-configuration` between the issuer's host and its path.
 */
export type IssuerMetadataDocument = 'openid-configuration' | 'ssf-configuration';

function discoveryUrlOf(issuer: URL, normalizedIssuer: string, metadata: IssuerMetadataDocument) {
  return metadata === 'openid-configuration'
    ? `${normalizedIssuer}/.well-known/openid-configuration`
    : `${issuer.origin}/.well-known/ssf-configuration${issuer.pathname.replace(/\/+$/, '')}`;
}

export type IssuerJwksResult = {
  jwks: JwksDocument;
  /**
   * The issuer exactly as the metadata document spells it (host case, `:443`, trailing slash). It
   * always names the same URL as the requested issuer.
   */
  issuer: string;
  /** True only when this call fetched fresh keys from the network. */
  refreshed: boolean;
};

/** OIDC Discovery 1.0 section 4.3 and RFC 8414 section 3.3: the document must name its issuer. */
function declaredIssuer(discovery: Record<string, unknown>, normalizedIssuer: string): string {
  const { issuer } = discovery;
  if (typeof issuer !== 'string') throw new Error('OIDC discovery document missing issuer');
  if (isAllowedOidcHttpsUrl(issuer)?.toString().replace(/\/+$/, '') !== normalizedIssuer) {
    throw new Error('OIDC discovery issuer does not match the trusted issuer');
  }
  return issuer;
}

export async function fetchIssuerJwksWithStatus(
  issuer: string,
  options: {
    fetcher?: typeof fetch;
    now?: () => number;
    forceRefresh?: boolean;
    metadata?: IssuerMetadataDocument;
  } = {}
): Promise<IssuerJwksResult> {
  const parsedIssuer = isAllowedOidcHttpsUrl(issuer);
  if (!parsedIssuer) {
    throw new Error('OIDC issuer must be a public HTTPS URL');
  }
  const normalizedIssuer = parsedIssuer.toString().replace(/\/+$/, '');
  const metadata = options.metadata ?? 'openid-configuration';
  const discoveryUrl = discoveryUrlOf(parsedIssuer, normalizedIssuer, metadata);
  const now = options.now ?? Date.now;
  const fetcher = options.fetcher ?? fetch;
  const requestedForce = options.forceRefresh === true;

  const logCache = (outcome: IssuerCacheEvent) => {
    console.info(JSON.stringify({ event: 'oidc_jwks_cache', outcome }));
  };
  const fetchKeys = (url: string) => fetchJwksOutcome(url, fetcher);
  const loadCachedDiscovery = async (
    cached: DiscoveryMetadata,
    jwksUri: string,
    forceRefresh: boolean
  ): Promise<IssuerJwksResult> => {
    const loaded: IssuerJwksLoadResult = await loadIssuerJwks(jwksUri, {
      forceRefresh,
      now,
      fetch: fetchKeys,
      onEvent: logCache,
      ttlMs: ISSUER_JWKS_TTL_MS,
    });
    if (!loaded.ok) {
      throw new Error(loaded.cachedFailure ? ISSUER_CACHED_FAILURE : loaded.reason);
    }
    return {
      jwks: { keys: [...loaded.keys] },
      issuer: cached.issuer,
      refreshed: loaded.refreshed,
    };
  };

  let joinedLeader = false;
  let joinedCommitSeq: number | null = null;
  let joinPolls = DISCOVERY_INFLIGHT_MAX_POLLS;
  const joinDeadline = Date.now() + DISCOVERY_INFLIGHT_JOIN_DEADLINE_MS;

  const maybeJoinedResult = (jwksUri: string, result: IssuerJwksResult): IssuerJwksResult => {
    if (!joinedLeader || joinedCommitSeq === null || result.refreshed || jwksUri === '') {
      return result;
    }
    // Only report fresh keys when the canonical key set this result serves was committed after
    // this call joined the leader (the leader may have only fetched discovery metadata and hit a
    // key set that was already fresh).
    const committedAfterJoin = peekJwksCommitSeq(jwksUri) > joinedCommitSeq;
    return committedAfterJoin ? { ...result, refreshed: true } : result;
  };

  for (;;) {
    const checkAt = now();
    const cached = getDiscoveryMetadata(discoveryUrl);
    let cachedAction: { cached: DiscoveryMetadata; jwksUri: string; forceRefresh: boolean } | null =
      null;

    if (cached !== undefined && cached.jwksUri !== '') {
      const jwksUri = cached.jwksUri;
      const snapshot = peekJwks(jwksUri);
      const keysFresh = snapshot.keys !== null && checkAt < snapshot.fetchedAt + ISSUER_JWKS_TTL_MS;
      const failureActive = activeJwksFailure(jwksUri, checkAt) !== null;
      const forceAllowed = canForceRefreshJwks(jwksUri, checkAt);
      const discoveryFailed = cached.failedUntil > checkAt;

      if (keysFresh && (!requestedForce || !forceAllowed || failureActive || discoveryFailed)) {
        // Fresh keys satisfy a non-forced call. A forced call that cannot run (shared cooldown,
        // discovery failure, or an active canonical refusal/backoff) is served or refused by the
        // canonical loader without refetching discovery or engaging a separate cooldown.
        return maybeJoinedResult(
          jwksUri,
          await loadCachedDiscovery(cached, jwksUri, requestedForce && failureActive)
        );
      }

      if (!keysFresh) {
        if (failureActive) {
          // A canonical refusal/backoff (including an invalidation by another consumer) blocks the
          // issuer before discovery is refetched, even after this metadata aged out.
          return maybeJoinedResult(
            jwksUri,
            await loadCachedDiscovery(cached, jwksUri, requestedForce)
          );
        }
        if (discoveryFailed) {
          logCache('negative_hit');
          throw new Error(ISSUER_CACHED_FAILURE);
        }
        if (cached.expiresAt > checkAt && (!requestedForce || !forceAllowed)) {
          // Discovery metadata is still valid and no permitted forced refresh needs fresh
          // metadata; refresh or read only the canonical key set.
          cachedAction = { cached, jwksUri, forceRefresh: requestedForce };
        }
      }
    } else if (cached !== undefined && cached.failedUntil > checkAt) {
      logCache('negative_hit');
      throw new Error(ISSUER_CACHED_FAILURE);
    }

    // Wait for an active refresh of this issuer to settle, then re-evaluate the cache.
    let waited = false;
    for (;;) {
      const leader = discoveryInFlight.get(discoveryUrl);
      if (leader === undefined) break;
      const nowMs = Date.now();
      if (nowMs - leader.startedAt >= leader.ttlMs) break;
      if (nowMs >= joinDeadline || joinPolls <= 0) break;
      if (!joinedLeader) {
        joinedLeader = true;
        joinedCommitSeq = currentJwksCommitSeq();
      }
      joinPolls -= 1;
      waited = true;
      await new Promise<void>(resolve => {
        setTimeout(() => resolve(), DISCOVERY_INFLIGHT_POLL_MS);
      });
    }
    if (waited) continue;

    const slot = {
      startedAt: Date.now(),
      ttlMs: cachedAction === null ? DISCOVERY_INFLIGHT_JOIN_DEADLINE_MS : JWKS_INFLIGHT_TTL_MS,
    };
    if (!tryClaimDiscoveryInFlight(discoveryUrl, slot)) {
      throw new Error('OIDC issuer temporarily unavailable (in-flight refresh timed out)');
    }
    try {
      if (cachedAction !== null) {
        const { cached: actionCached, jwksUri, forceRefresh } = cachedAction;
        return maybeJoinedResult(
          jwksUri,
          await loadCachedDiscovery(actionCached, jwksUri, forceRefresh)
        );
      }

      // Discovery metadata is missing, stale, or a permitted forced refresh needs fresh metadata.
      let declared: string;
      let jwksUri: string;
      try {
        const discovery = (await fetchBoundedJson(discoveryUrl, fetcher)) as Record<
          string,
          unknown
        >;
        declared = declaredIssuer(discovery ?? {}, normalizedIssuer);
        if (typeof discovery.jwks_uri !== 'string') {
          throw new Error('OIDC discovery document missing jwks_uri');
        }
        const parsedJwksUri = isAllowedOidcJwksUrl(discovery.jwks_uri);
        if (!parsedJwksUri) {
          throw new Error('OIDC jwks_uri must be a public HTTPS URL');
        }
        jwksUri = parsedJwksUri.toString();
      } catch (err) {
        logCache(requestedForce ? 'force_refresh' : 'miss');
        recordDiscoveryFailure(discoveryUrl, cached, now());
        throw err;
      }

      const loaded = await loadIssuerJwks(jwksUri, {
        forceRefresh: requestedForce,
        now,
        fetch: fetchKeys,
        onEvent: logCache,
        ttlMs: ISSUER_JWKS_TTL_MS,
      });

      const finishedAt = now();
      setDiscoveryMetadata(discoveryUrl, {
        issuer: declared,
        jwksUri,
        expiresAt: finishedAt + DISCOVERY_CACHE_TTL_MS,
        failedUntil: 0,
      });

      if (!loaded.ok) {
        throw new Error(loaded.cachedFailure ? ISSUER_CACHED_FAILURE : loaded.reason);
      }
      return maybeJoinedResult(jwksUri, {
        jwks: { keys: [...loaded.keys] },
        issuer: declared,
        refreshed: loaded.refreshed,
      });
    } finally {
      if (discoveryInFlight.get(discoveryUrl) === slot) discoveryInFlight.delete(discoveryUrl);
    }
  }
}
