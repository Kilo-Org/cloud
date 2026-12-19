import type { LegacyForwardedAuth, GrantProps } from './types';
import {
  CloudAgentAuthoritySchema,
  type CloudAgentAuthority,
} from '../../../packages/worker-utils/src/cloud-agent-authority';

export function hasCloudAgentAuthorityClaim(token: string): boolean {
  try {
    const payload: unknown = JSON.parse(
      atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))
    );
    return typeof payload === 'object' && payload !== null && 'cloudAgentAuthority' in payload;
  } catch {
    return false;
  }
}

/**
 * Organization header name. Mirrors ORGANIZATION_ID_HEADER in
 * packages/web-shared/src/lib/constants.ts:19 — apps/web reads it to scope identity to an
 * org (packages/web-shared/src/lib/user/server.ts). Keep in sync if the web constant ever
 * changes.
 */
export const ORGANIZATION_ID_HEADER = 'x-kilocode-organizationid';

/**
 * Build the credentials to forward to apps/web from the props the OAuth
 * provider resolved for this request (see `src/index.ts`). The library
 * authenticated the bearer before the API handler runs — either by decrypting a
 * grant it issued, or by resolving a signed-in app's session token through
 * `verifyKiloSessionToken` — so the props are the only source of identity: a
 * caller-supplied bearer or organization header is never consulted.
 *
 * Never log the returned value; `authorization` embeds a live Kilo token.
 */
export function forwardedAuthFromProps(props: GrantProps): LegacyForwardedAuth {
  const authority =
    props.cloudAgentAuthority === undefined
      ? undefined
      : CloudAgentAuthoritySchema.parse(props.cloudAgentAuthority);
  if (
    authority &&
    (authority.ownerId !== props.kiloUserId ||
      authority.organizationId !== (props.organizationId ?? null) ||
      authority.expiresAt <= Math.floor(Date.now() / 1000))
  ) {
    throw new Error('Invalid Cloud Agent authority');
  }
  return {
    authorization: `Bearer ${props.kiloToken}`,
    organizationId: props.organizationId ?? undefined,
    kiloUserId: props.kiloUserId,
    clientId: props.clientId,
    adminEnabled: authority === undefined && props.adminEnabled === true,
    adminEligible: authority === undefined && props.adminEligible === true,
    ...(authority === undefined ? {} : { cloudAgentAuthority: authority }),
    // The grant's own connection id, forwarded so a protected request binds to
    // the session that created it. Absent or empty stays absent: a
    // pre-amendment grant (no sessionId) is unusable by the protected tools.
    ...(typeof props.sessionId === 'string' && props.sessionId.length > 0
      ? { sessionId: props.sessionId }
      : {}),
  };
}

/** How long to wait for apps/web to answer before treating a token as unresolved. */
const VERIFY_TOKEN_TIMEOUT_MS = 5_000;

/** Default bounds for the isolate-wide verified session token cache. */
const SESSION_CACHE_MAX_ENTRIES = 1024;
const SESSION_CACHE_TTL_MS = 30_000;

/** A verified session identity returned by `verifyKiloSessionToken`. */
export type VerifiedSessionIdentity = {
  kiloUserId: string;
  cloudAgentAuthority?: CloudAgentAuthority;
};

type VerifiedSessionCacheEntry = {
  identity: VerifiedSessionIdentity;
  /** Absolute expiry in epoch milliseconds. */
  expiresAt: number;
};

function cloneIdentity(identity: VerifiedSessionIdentity): VerifiedSessionIdentity {
  return identity.cloudAgentAuthority === undefined
    ? { kiloUserId: identity.kiloUserId }
    : { kiloUserId: identity.kiloUserId, cloudAgentAuthority: { ...identity.cloudAgentAuthority } };
}

/**
 * Cache keyed by a SHA-256 digest of `(webBaseUrl, token)` so raw bearer
 * tokens are never retained as keys. Only plain verified identities are
 * stored (never in-flight Promises), so concurrent requests still verify
 * independently; negative results are never cached.
 */
async function sessionTokenCacheKey(webBaseUrl: string, token: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${webBaseUrl}\n${token}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  let hex = '';
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * Bounded, short-TTL LRU cache of verified session identities. Entries are
 * capped by both the cache TTL and (when present) the Cloud Agent authority's
 * own `expiresAt`, and expired entries are evicted on read.
 */
export class VerifiedSessionTokenCache {
  private readonly entries = new Map<string, VerifiedSessionCacheEntry>();
  readonly maxEntries: number;
  readonly ttlMs: number;

  constructor(options: { maxEntries?: number; ttlMs?: number } = {}) {
    this.maxEntries = options.maxEntries ?? SESSION_CACHE_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? SESSION_CACHE_TTL_MS;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string, now = Date.now()): VerifiedSessionIdentity | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh recency so eviction drops the least recently used entry.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return cloneIdentity(entry.identity);
  }

  set(key: string, identity: VerifiedSessionIdentity, expiresAt: number, now = Date.now()): void {
    if (expiresAt <= now) return;
    this.entries.delete(key);
    this.entries.set(key, { identity: cloneIdentity(identity), expiresAt });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  async invalidate(webBaseUrl: string, token: string): Promise<void> {
    this.entries.delete(await sessionTokenCacheKey(webBaseUrl, token));
  }

  clear(): void {
    this.entries.clear();
  }
}

const defaultSessionTokenCache = new VerifiedSessionTokenCache();

/** Explicitly invalidate one cached session token. */
export async function invalidateVerifiedSessionToken(options: {
  webBaseUrl: string;
  token: string;
  cache?: VerifiedSessionTokenCache;
}): Promise<void> {
  await (options.cache ?? defaultSessionTokenCache).invalidate(options.webBaseUrl, options.token);
}

/** Explicitly clear every cached verified session identity. */
export function clearVerifiedSessionCache(
  cache: VerifiedSessionTokenCache = defaultSessionTokenCache
): void {
  cache.clear();
}

/** Options for `verifyKiloSessionToken`; `fetchImpl` is injectable for tests. */
export type VerifyKiloSessionTokenOptions = {
  /** Base URL of apps/web, e.g. `https://app.kilo.ai` (the worker's WEB_BASE_URL). */
  webBaseUrl: string;
  /** The raw Kilo session token the signed-in app holds. Never logged. */
  token: string;
  /** Injectable fetch; defaults to the runtime's global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Explicit verified-session cache, or `false` to disable caching. When
   * omitted, the isolate default is used only with the runtime fetch; an
   * injected `fetchImpl` bypasses it so isolated test stubs stay isolated.
   */
  cache?: VerifiedSessionTokenCache | false;
};

/**
 * Verify a Kilo session token the signed-in app already holds — no key pasted
 * and no URL typed — by asking apps/web's `GET /api/user`
 * (apps/web/src/app/api/user/route.ts), which runs the same `getUserFromAuth`
 * the rest of the API uses. apps/web is the only trust anchor: a 2xx JSON body
 * with a non-empty string `id` is the identity, and everything else — a
 * non-2xx response, a malformed body, a timeout, or a network error — is
 * `null`.
 *
 * The token is never logged, and the thrown cause is swallowed into `null`
 * rather than put on the wire, so the worker's error responses stay generic.
 */
export async function verifyKiloSessionToken(
  options: VerifyKiloSessionTokenOptions
): Promise<{ kiloUserId: string; cloudAgentAuthority?: CloudAgentAuthority } | null> {
  const cache =
    options.cache === false
      ? undefined
      : (options.cache ?? (options.fetchImpl === undefined ? defaultSessionTokenCache : undefined));
  const cacheKey = cache
    ? await sessionTokenCacheKey(options.webBaseUrl, options.token)
    : undefined;
  if (cache && cacheKey) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${options.webBaseUrl}/api/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${options.token}`,
        Accept: 'application/json',
      },
      // The identity must come from apps/web itself; a redirect would be a
      // different host answering for the token.
      redirect: 'manual',
      signal: AbortSignal.timeout(VERIFY_TOKEN_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
    const id = (body as Record<string, unknown>)['id'];
    if (typeof id !== 'string' || id.length === 0) return null;
    let identity: VerifiedSessionIdentity;
    if ('cloudAgentAuthority' in body) {
      const parsed = CloudAgentAuthoritySchema.safeParse(body.cloudAgentAuthority);
      if (
        !parsed.success ||
        parsed.data.ownerId !== id ||
        parsed.data.expiresAt <= Math.floor(Date.now() / 1000)
      )
        return null;
      identity = { kiloUserId: id, cloudAgentAuthority: parsed.data };
    } else {
      if (hasCloudAgentAuthorityClaim(options.token)) return null;
      identity = { kiloUserId: id };
    }
    if (cache && cacheKey) {
      const now = Date.now();
      const ttlExpiry = now + cache.ttlMs;
      const expiresAt = identity.cloudAgentAuthority
        ? Math.min(ttlExpiry, identity.cloudAgentAuthority.expiresAt * 1000)
        : ttlExpiry;
      cache.set(cacheKey, identity, expiresAt, now);
    }
    return identity;
  } catch {
    // Non-2xx, malformed body, timeout and transport errors all answer the same
    // way. Swallow the cause: it could carry the request (and so the bearer).
    return null;
  }
}
