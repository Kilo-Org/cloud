/**
 * SSRF-safe HTTPS URL validation and cached OIDC discovery / JWKS fetching for Workload OIDC
 * token exchange.
 *
 * Security invariants:
 * - HTTPS only, no embedded credentials, no non-default ports except 443.
 * - Rejects IP literals, localhost, `.local`, `.internal`, `.localhost`, and single-label hosts.
 * - Refuses HTTP 3xx redirects (`redirect: 'manual'` + explicit 3xx check), enforces 5s timeout and 256 KiB response cap.
 * - Caches JWKS per issuer for 5 minutes to prevent amplification against external IdPs.
 */

const JWKS_FETCH_TIMEOUT_MS = 5_000;
const JWKS_MAX_BODY_BYTES = 256 * 1024;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
const JWKS_FORCE_REFRESH_COOLDOWN_MS = 30 * 1000;
const JWKS_DISCOVERY_CACHE_TTL_MS = 60 * 60 * 1000;
const PENDING_STALE_MS = 30 * 1000;
const PENDING_POLL_MS = 5;
const PENDING_POLL_MAX_MS = 200;
const PENDING_WAIT_DEADLINE_MS = 30 * 1000;
const JWKS_CACHE_MAX_ENTRIES = 256;

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.arpa'] as const;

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
  if (parsed.hash !== '') return null;
  if (!allowQuery && parsed.search !== '') return null;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost') return null;
  // Reject IPv4 and IPv6 literals outright so callers cannot target private/metadata IPs.
  if (host.startsWith('[') || host.includes(':') || /^\d+(\.\d+){0,3}$/.test(host)) return null;
  if (!host.includes('.')) return null;
  if (BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return null;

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

export type JwkKey = {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
};

export type JwksDocument = {
  keys: JwkKey[];
};

type CacheEntry = {
  jwks: JwksDocument;
  expiresAt: number;
};

type DiscoveryCacheEntry = {
  jwksUri: string;
  expiresAt: number;
};

type PendingFetch = {
  token: number;
  heartbeatAt: number;
};

type LruNode<K, V> = {
  key: K;
  value: V;
  prev: LruNode<K, V> | null;
  next: LruNode<K, V> | null;
};

/**
 * Bounded LRU map with O(1) reads/evictions and no node reallocation on cache hits, keeping the
 * hot JWKS cache-hit path as cheap as a plain Map lookup while still promoting recently used keys.
 */
class LruMap<K, V> {
  private readonly nodes = new Map<K, LruNode<K, V>>();
  private head: LruNode<K, V> | null = null;
  private tail: LruNode<K, V> | null = null;

  constructor(private readonly maxEntries: number) {}

  get(key: K): V | undefined {
    const node = this.nodes.get(key);
    if (node === undefined) return undefined;
    this.moveToHead(node);
    return node.value;
  }

  peek(key: K): V | undefined {
    return this.nodes.get(key)?.value;
  }

  set(key: K, value: V): void {
    const existing = this.nodes.get(key);
    if (existing !== undefined) {
      existing.value = value;
      this.moveToHead(existing);
      return;
    }
    const tail = this.tail;
    if (this.nodes.size >= this.maxEntries && tail !== null) {
      this.unlink(tail);
      this.nodes.delete(tail.key);
    }
    const node: LruNode<K, V> = { key, value, prev: null, next: this.head };
    if (this.head !== null) {
      this.head.prev = node;
    } else {
      this.tail = node;
    }
    this.head = node;
    this.nodes.set(key, node);
  }

  delete(key: K): void {
    const node = this.nodes.get(key);
    if (node === undefined) return;
    this.unlink(node);
    this.nodes.delete(key);
  }

  clear(): void {
    this.nodes.clear();
    this.head = null;
    this.tail = null;
  }

  private moveToHead(node: LruNode<K, V>): void {
    if (node === this.head) return;
    this.unlink(node);
    node.prev = null;
    node.next = this.head;
    if (this.head !== null) {
      this.head.prev = node;
    }
    this.head = node;
  }

  private unlink(node: LruNode<K, V>): void {
    if (node.prev !== null) {
      node.prev.next = node.next;
    } else {
      this.head = node.next;
    }
    if (node.next !== null) {
      node.next.prev = node.prev;
    } else {
      this.tail = node.prev;
    }
    node.prev = null;
    node.next = null;
  }
}

// Plain data only in module-level state (never Promises, which wedge in workerd if a request cancels).
const jwksCache = new LruMap<string, CacheEntry>(JWKS_CACHE_MAX_ENTRIES);
const discoveryCache = new LruMap<string, DiscoveryCacheEntry>(JWKS_CACHE_MAX_ENTRIES);
const negativeCache = new LruMap<string, number>(JWKS_CACHE_MAX_ENTRIES);
const lastForceRefreshAt = new LruMap<string, number>(JWKS_CACHE_MAX_ENTRIES);
const pendingFetches = new LruMap<string, PendingFetch>(JWKS_CACHE_MAX_ENTRIES);
let nextPendingToken = 0;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function clearOidcJwksCache(): void {
  jwksCache.clear();
  discoveryCache.clear();
  negativeCache.clear();
  lastForceRefreshAt.clear();
  pendingFetches.clear();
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
      throw new Error(`OIDC fetch refused redirect HTTP ${response.status}`);
    }
    if (!response.ok) {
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
        await reader.cancel();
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
    return JSON.parse(new TextDecoder().decode(merged));
  } finally {
    clearTimeout(timer);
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

async function fetchDiscoveryJwksUri(discoveryUrl: string, fetcher: typeof fetch): Promise<string> {
  const discovery = (await fetchBoundedJson(discoveryUrl, fetcher)) as Record<string, unknown>;
  if (typeof discovery?.jwks_uri !== 'string') {
    throw new Error('OIDC discovery document missing jwks_uri');
  }
  const parsedJwksUri = isAllowedOidcJwksUrl(discovery.jwks_uri);
  if (!parsedJwksUri) {
    throw new Error('OIDC jwks_uri must be a public HTTPS URL');
  }
  return parsedJwksUri.toString();
}

async function fetchJwksDocument(jwksUri: string, fetcher: typeof fetch): Promise<JwksDocument> {
  const rawJwks = (await fetchBoundedJson(jwksUri, fetcher)) as Record<string, unknown>;
  if (!Array.isArray(rawJwks?.keys)) {
    throw new Error('OIDC JWKS document missing keys array');
  }
  return {
    keys: rawJwks.keys.filter(
      (k): k is JwkKey =>
        typeof k === 'object' && k !== null && typeof (k as JwkKey).kty === 'string'
    ),
  };
}

export async function fetchIssuerJwks(
  issuer: string,
  options: {
    fetcher?: typeof fetch;
    now?: () => number;
    forceRefresh?: boolean;
    metadata?: IssuerMetadataDocument;
  } = {}
): Promise<JwksDocument> {
  const parsedIssuer = isAllowedOidcHttpsUrl(issuer);
  if (!parsedIssuer) {
    throw new Error('OIDC issuer must be a public HTTPS URL');
  }
  const normalizedIssuer = parsedIssuer.toString().replace(/\/+$/, '');
  const metadata = options.metadata ?? 'openid-configuration';
  const discoveryUrl = discoveryUrlOf(parsedIssuer, normalizedIssuer, metadata);
  const now = options.now ?? Date.now;
  const fetcher = options.fetcher ?? fetch;

  const currentNow = now();
  // Every cache is keyed by the discovery URL, so an issuer's two documents never share a slot.
  const cached = jwksCache.get(discoveryUrl);
  let bypassCache = false;
  if (options.forceRefresh === true) {
    const lastForced = lastForceRefreshAt.get(discoveryUrl);
    if (currentNow - (lastForced ?? -Infinity) >= JWKS_FORCE_REFRESH_COOLDOWN_MS) {
      bypassCache = true;
      console.info(
        JSON.stringify({
          event: 'oidc_jwks_cache',
          outcome: 'force_refresh',
          issuer: normalizedIssuer,
        })
      );
      lastForceRefreshAt.set(discoveryUrl, currentNow);
    }
  }

  const usableFreshJwks = (entry: CacheEntry | undefined, at: number): JwksDocument | undefined => {
    if (entry === undefined || entry.expiresAt <= at) return undefined;
    // A force refresh must never mistake the pre-refresh entry it bypassed for a refreshed one.
    if (bypassCache && entry === cached) return undefined;
    return entry.jwks;
  };

  if (!bypassCache) {
    if (cached && cached.expiresAt > currentNow) {
      console.info(
        JSON.stringify({ event: 'oidc_jwks_cache', outcome: 'hit', issuer: normalizedIssuer })
      );
      return cached.jwks;
    }
    const negativeUntil = negativeCache.get(discoveryUrl);
    if (negativeUntil !== undefined && negativeUntil > currentNow) {
      console.info(
        JSON.stringify({
          event: 'oidc_jwks_cache',
          outcome: 'negative_hit',
          issuer: normalizedIssuer,
        })
      );
      throw new Error('OIDC issuer temporarily unavailable (cached failure)');
    }
    console.info(
      JSON.stringify({ event: 'oidc_jwks_cache', outcome: 'miss', issuer: normalizedIssuer })
    );
  }

  // Coalesce concurrent misses onto a single external fetch using plain-data ownership
  // tracking. Waiters poll bounded state so a cancelled owner cannot wedge later requests.
  let ownerToken = 0;
  let fetchNow = currentNow;
  const pending = pendingFetches.get(discoveryUrl);
  if (!pending || currentNow - pending.heartbeatAt >= PENDING_STALE_MS) {
    ownerToken = ++nextPendingToken;
    pendingFetches.set(discoveryUrl, { token: ownerToken, heartbeatAt: currentNow });
  } else {
    let pollMs = PENDING_POLL_MS;
    // Bound the wait with a monotonic deadline so a stuck or repeatedly-taken-over fetch cannot
    // spin a request indefinitely, and back off so waiter wakeups do not contend with the owner.
    const waitDeadline = performance.now() + PENDING_WAIT_DEADLINE_MS;
    while (true) {
      await delay(pollMs);
      const waitNow = now();
      const freshJwks = usableFreshJwks(jwksCache.get(discoveryUrl), waitNow);
      if (freshJwks !== undefined) return freshJwks;
      if (!bypassCache) {
        const negativeUntil = negativeCache.get(discoveryUrl);
        if (negativeUntil !== undefined && negativeUntil > waitNow) {
          throw new Error('OIDC issuer temporarily unavailable (cached failure)');
        }
      }
      const currentPending = pendingFetches.peek(discoveryUrl);
      if (!currentPending || waitNow - currentPending.heartbeatAt >= PENDING_STALE_MS) {
        ownerToken = ++nextPendingToken;
        pendingFetches.set(discoveryUrl, { token: ownerToken, heartbeatAt: waitNow });
        fetchNow = waitNow;
        break;
      }
      if (performance.now() >= waitDeadline) {
        throw new Error('OIDC issuer JWKS fetch timed out');
      }
      pollMs = Math.min(pollMs * 2, PENDING_POLL_MAX_MS);
    }
  }

  const stillOwner = () => pendingFetches.peek(discoveryUrl)?.token === ownerToken;
  const touchPending = () => {
    if (stillOwner()) {
      pendingFetches.set(discoveryUrl, { token: ownerToken, heartbeatAt: now() });
    }
  };

  try {
    // A force refresh must re-read discovery so a moved jwks_uri is picked up even while the
    // cached discovery entry is still inside its TTL.
    const cachedDiscovery = bypassCache ? undefined : discoveryCache.get(discoveryUrl);
    let jwksUri: string;
    let usedCachedDiscovery = false;
    if (cachedDiscovery && cachedDiscovery.expiresAt > fetchNow) {
      jwksUri = cachedDiscovery.jwksUri;
      usedCachedDiscovery = true;
    } else {
      jwksUri = await fetchDiscoveryJwksUri(discoveryUrl, fetcher);
      touchPending();
      if (!stillOwner()) {
        const freshJwks = usableFreshJwks(jwksCache.get(discoveryUrl), now());
        if (freshJwks !== undefined) return freshJwks;
      } else {
        discoveryCache.set(discoveryUrl, {
          jwksUri,
          expiresAt: fetchNow + JWKS_DISCOVERY_CACHE_TTL_MS,
        });
      }
    }

    let jwks: JwksDocument;
    try {
      jwks = await fetchJwksDocument(jwksUri, fetcher);
    } catch (err) {
      if (!usedCachedDiscovery) throw err;
      // The cached endpoint may have rotated; rediscover and re-validate once.
      if (stillOwner()) {
        discoveryCache.delete(discoveryUrl);
      } else {
        const freshJwks = usableFreshJwks(jwksCache.get(discoveryUrl), now());
        if (freshJwks !== undefined) return freshJwks;
      }
      touchPending();
      jwksUri = await fetchDiscoveryJwksUri(discoveryUrl, fetcher);
      touchPending();
      if (stillOwner()) {
        discoveryCache.set(discoveryUrl, {
          jwksUri,
          expiresAt: fetchNow + JWKS_DISCOVERY_CACHE_TTL_MS,
        });
      }
      jwks = await fetchJwksDocument(jwksUri, fetcher);
    }

    if (stillOwner()) {
      negativeCache.delete(discoveryUrl);
      jwksCache.set(discoveryUrl, {
        jwks,
        expiresAt: fetchNow + JWKS_CACHE_TTL_MS,
      });
      pendingFetches.delete(discoveryUrl);
    }
    return jwks;
  } catch (err) {
    if (stillOwner()) {
      negativeCache.set(discoveryUrl, fetchNow + JWKS_NEGATIVE_CACHE_TTL_MS);
      pendingFetches.delete(discoveryUrl);
    }
    throw err;
  }
}
