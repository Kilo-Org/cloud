import type { LegacyForwardedAuth, GrantProps } from './types';
import { traceHeaders, type TraceContext } from './trace';
import {
  CloudAgentAuthoritySchema,
  type CloudAgentAuthority,
} from '../../../packages/worker-utils/src/cloud-agent-authority';

/**
 * Whether `authority` is bound to the authenticated identity: same owner, same
 * organization scope, and not expired.
 */
export function isCloudAgentAuthorityBound(
  authority: CloudAgentAuthority | undefined,
  binding: { kiloUserId: string; organizationId?: string | null }
): authority is CloudAgentAuthority {
  return (
    authority !== undefined &&
    authority.ownerId === binding.kiloUserId &&
    authority.organizationId === (binding.organizationId ?? null) &&
    authority.expiresAt > Math.floor(Date.now() / 1000)
  );
}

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

export { ORGANIZATION_ID_HEADER } from '@kilocode/uts-contracts';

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
  if (authority && !isCloudAgentAuthorityBound(authority, props)) {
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

/**
 * How long a verified identity may be reused before asking apps/web again.
 * Deliberately short: revocation, blocked accounts, and token-pepper rotation
 * happen in apps/web, and this worker-local cache has no cross-isolate
 * invalidation path, so the TTL bounds the stale-auth window while still
 * collapsing the duplicate verification within one request and short bursts.
 */
const VERIFY_TOKEN_CACHE_TTL_MS = 5_000;

/** Upper bound on cached identities so a long-lived isolate cannot grow unbounded. */
const VERIFY_TOKEN_CACHE_MAX_ENTRIES = 256;

/** Options for `verifyKiloSessionToken`; `fetchImpl` is injectable for tests. */
export type VerifyKiloSessionTokenOptions = {
  /** Base URL of apps/web, e.g. `https://app.kilo.ai` (the worker's WEB_BASE_URL). */
  webBaseUrl: string;
  /** The raw Kilo session token the signed-in app holds. Never logged. */
  token: string;
  /** Injectable fetch; defaults to the runtime's global fetch. */
  fetchImpl?: typeof fetch;
  /** Validated W3C trace context from the inbound request, forwarded to apps/web. */
  trace?: TraceContext;
};

type VerifiedKiloIdentity = { kiloUserId: string; cloudAgentAuthority?: CloudAgentAuthority };

type CachedKiloIdentity = {
  identity: VerifiedKiloIdentity;
  /** Wall-clock millisecond deadline; also clamped to any authority expiry. */
  expiresAtMs: number;
};

/**
 * Positive verifications only, keyed by a SHA-256 digest of
 * `[webBaseUrl, token]` so raw bearer tokens never sit in cache keys. Insertion
 * order doubles as recency (delete + set on use), giving a bounded LRU.
 */
const verifiedIdentityCache = new Map<string, CachedKiloIdentity>();

type InFlightKiloVerification = {
  /** Cache generation when the upstream attempt started. */
  generation: number;
  promise: Promise<VerifiedKiloIdentity | null>;
};

/**
 * Concurrent cache misses for the same key share one upstream verification.
 * Bounded FIFO by insertion order; entries are removed when the attempt
 * settles so failures are never cached.
 */
const inFlightVerifications = new Map<string, InFlightKiloVerification>();

/** Bumped by `clearKiloSessionTokenCache` to fence off pre-clear settlements. */
let cacheGeneration = 0;

// WebCrypto's `crypto.subtle.digest` is asynchronous and costs ~0.1 ms per call
// under workerd/Node, which dominates a cached verification. A compact
// synchronous SHA-256 over the short cache-key string is ~8x faster and works
// in both runtimes without extra dependencies.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const utf8Encoder = new TextEncoder();
const sha256Schedule = new Uint32Array(64);

function sha256Hex(input: string): string {
  const data = utf8Encoder.encode(input);
  const bitLength = data.length * 8;
  const paddedLength = ((data.length + 9 + 63) >> 6) << 6;
  const bytes = new Uint8Array(paddedLength);
  bytes.set(data);
  bytes[data.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = sha256Schedule;

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return (
    (h0 >>> 0).toString(16).padStart(8, '0') +
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0') +
    (h3 >>> 0).toString(16).padStart(8, '0') +
    (h4 >>> 0).toString(16).padStart(8, '0') +
    (h5 >>> 0).toString(16).padStart(8, '0') +
    (h6 >>> 0).toString(16).padStart(8, '0') +
    (h7 >>> 0).toString(16).padStart(8, '0')
  );
}

function sessionTokenCacheKey(webBaseUrl: string, token: string): string {
  return sha256Hex(JSON.stringify([webBaseUrl, token]));
}

function cloneIdentity(identity: VerifiedKiloIdentity): VerifiedKiloIdentity {
  return identity.cloudAgentAuthority === undefined
    ? { kiloUserId: identity.kiloUserId }
    : {
        kiloUserId: identity.kiloUserId,
        cloudAgentAuthority: { ...identity.cloudAgentAuthority },
      };
}

function readCachedIdentity(key: string): VerifiedKiloIdentity | null {
  const entry = verifiedIdentityCache.get(key);
  if (!entry) return null;
  const nowMs = Date.now();
  const authority = entry.identity.cloudAgentAuthority;
  const authorityExpired =
    authority !== undefined && authority.expiresAt <= Math.floor(nowMs / 1000);
  if (entry.expiresAtMs <= nowMs || authorityExpired) {
    verifiedIdentityCache.delete(key);
    return null;
  }
  // Re-insert to mark this entry as most recently used.
  verifiedIdentityCache.delete(key);
  verifiedIdentityCache.set(key, entry);
  return cloneIdentity(entry.identity);
}

function writeCachedIdentity(
  key: string,
  identity: VerifiedKiloIdentity,
  generation: number
): void {
  // A verification started before an explicit clear must not repopulate it.
  if (generation !== cacheGeneration) return;
  const nowMs = Date.now();
  const expiresAtMs =
    identity.cloudAgentAuthority === undefined
      ? nowMs + VERIFY_TOKEN_CACHE_TTL_MS
      : Math.min(nowMs + VERIFY_TOKEN_CACHE_TTL_MS, identity.cloudAgentAuthority.expiresAt * 1000);
  if (expiresAtMs <= nowMs) return;
  verifiedIdentityCache.delete(key);
  verifiedIdentityCache.set(key, { identity: cloneIdentity(identity), expiresAtMs });
  while (verifiedIdentityCache.size > VERIFY_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = verifiedIdentityCache.keys().next().value;
    if (oldest === undefined) break;
    verifiedIdentityCache.delete(oldest);
  }
}

/** Drop every cached verification (tests and explicit logout/reset paths). */
export function clearKiloSessionTokenCache(): void {
  cacheGeneration++;
  verifiedIdentityCache.clear();
  inFlightVerifications.clear();
}

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,40}$/;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/**
 * Extract only a bounded machine error code (for example `ECONNREFUSED` from
 * a fetch `cause.code`) for structured diagnostics. Never returns messages or
 * arbitrary thrown values, which may contain URLs, tokens, or payload text.
 */
function diagnosticErrorCode(error: unknown): string | undefined {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause];
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const code = (candidate as { code?: unknown }).code;
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) return code;
  }
  return undefined;
}

function diagnosticErrorName(error: unknown): string {
  // AbortSignal.timeout() and aborted fetches reject with a DOMException, which
  // is not an Error subclass in every runtime (for example Workers).
  if (
    (error instanceof Error ||
      (typeof DOMException !== 'undefined' && error instanceof DOMException)) &&
    SAFE_ERROR_NAME.test(error.name)
  )
    return error.name;
  return 'NonError';
}

/**
 * Verify a Kilo session token the signed-in app already holds — no key pasted
 * and no URL typed — by asking apps/web's `GET /api/user`
 * (apps/web/src/app/api/user/route.ts), which runs the same `getUserFromAuth`
 * the rest of the API uses. apps/web is the only trust anchor: a 2xx JSON body
 * with a non-empty string `id` is the identity, and everything else — a
 * non-2xx response, a malformed body, a timeout, or a network error — is
 * `null`.
 *
 * Positive identities are cached briefly (bounded LRU, clamped to any
 * `cloudAgentAuthority.expiresAt`, and at most VERIFY_TOKEN_CACHE_TTL_MS) so
 * repeated verification in the same request and shortly after reuses one
 * upstream lookup. Concurrent cache misses for the same key share one bounded
 * in-flight upstream verification. The short TTL bounds the stale-auth window
 * because apps/web remains the trust anchor for revocation and pepper rotation
 * and the cache lives per isolate. Failures are never cached and evict any
 * entry for the key. Expired entries always fall through to a fresh upstream
 * verification.
 *
 * The token is never logged, and failure details are reduced to bounded
 * diagnostics (a closed-vocabulary reason, numeric HTTP status, and sanitized
 * error name/code) rather than put on the wire, so the worker's error responses
 * stay generic.
 */
export async function verifyKiloSessionToken(
  options: VerifyKiloSessionTokenOptions
): Promise<VerifiedKiloIdentity | null> {
  const cacheKey = sessionTokenCacheKey(options.webBaseUrl, options.token);
  const cached = readCachedIdentity(cacheKey);
  if (cached) return cached;

  const existing = inFlightVerifications.get(cacheKey);
  if (existing) {
    const identity = await existing.promise;
    return identity === null ? null : cloneIdentity(identity);
  }

  const generation = cacheGeneration;
  type FailureReason =
    | 'http_error'
    | 'timeout'
    | 'fetch_error'
    | 'invalid_json'
    | 'invalid_body'
    | 'invalid_authority'
    | 'missing_authority';

  const verify = async (): Promise<VerifiedKiloIdentity | null> => {
    const fail = (reason: FailureReason, details?: { status?: number; error?: unknown }): null => {
      // A failed verification must not leave an older cached identity behind,
      // but a pre-clear settlement must not remove a post-clear cached entry.
      if (generation === cacheGeneration) verifiedIdentityCache.delete(cacheKey);
      const errorCode =
        details?.error === undefined ? undefined : diagnosticErrorCode(details.error);
      console.error(
        JSON.stringify({
          event: 'kilo_mcp.session_token_verify.failed',
          reason,
          ...(details?.status !== undefined ? { status: details.status } : {}),
          ...(details?.error !== undefined
            ? {
                errorName: diagnosticErrorName(details.error),
                ...(errorCode !== undefined ? { errorCode } : {}),
              }
            : {}),
        })
      );
      return null;
    };
    const doFetch = options.fetchImpl ?? fetch;
    let stage: 'fetch' | 'parse_json' = 'fetch';
    try {
      const response = await doFetch(`${options.webBaseUrl}/api/user`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${options.token}`,
          Accept: 'application/json',
          ...traceHeaders(options.trace),
        },
        // The identity must come from apps/web itself; a redirect would be a
        // different host answering for the token.
        redirect: 'manual',
        signal: AbortSignal.timeout(VERIFY_TOKEN_TIMEOUT_MS),
      });
      if (!response.ok) return fail('http_error', { status: response.status });
      stage = 'parse_json';
      const body: unknown = await response.json();
      if (typeof body !== 'object' || body === null || Array.isArray(body))
        return fail('invalid_body');
      const id = (body as Record<string, unknown>)['id'];
      if (typeof id !== 'string' || id.length === 0) return fail('invalid_body');
      if ('cloudAgentAuthority' in body) {
        const parsed = CloudAgentAuthoritySchema.safeParse(body.cloudAgentAuthority);
        if (
          !parsed.success ||
          parsed.data.ownerId !== id ||
          parsed.data.expiresAt <= Math.floor(Date.now() / 1000)
        )
          return fail('invalid_authority');
        const identity: VerifiedKiloIdentity = {
          kiloUserId: id,
          cloudAgentAuthority: parsed.data,
        };
        writeCachedIdentity(cacheKey, identity, generation);
        return identity;
      }
      if (hasCloudAgentAuthorityClaim(options.token)) return fail('missing_authority');
      const identity: VerifiedKiloIdentity = { kiloUserId: id };
      writeCachedIdentity(cacheKey, identity, generation);
      return identity;
    } catch (error) {
      // Non-2xx, malformed body, timeout and transport errors all answer the same
      // way. Log only bounded diagnostics: raw errors could carry the request
      // (and so the bearer).
      const errorName = diagnosticErrorName(error);
      if (errorName === 'AbortError' || errorName === 'TimeoutError')
        return fail('timeout', { error });
      return fail(stage === 'parse_json' ? 'invalid_json' : 'fetch_error', { error });
    }
  };

  const promise = verify();
  const entry: InFlightKiloVerification = { generation, promise };
  while (inFlightVerifications.size >= VERIFY_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = inFlightVerifications.keys().next().value;
    if (oldest === undefined) break;
    inFlightVerifications.delete(oldest);
  }
  inFlightVerifications.set(cacheKey, entry);

  const identity = await promise.finally(() => {
    // Remove only this attempt, never a post-clear replacement for the key.
    if (inFlightVerifications.get(cacheKey) === entry) {
      inFlightVerifications.delete(cacheKey);
    }
  });
  return identity === null ? null : cloneIdentity(identity);
}
