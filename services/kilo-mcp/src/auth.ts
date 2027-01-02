import type { LegacyForwardedAuth, GrantProps } from './types';
import { sha256Hex } from './sha256';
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

/** Upper bound on tracked in-flight verifications (matches the cache bound). */
const VERIFY_TOKEN_IN_FLIGHT_MAX_ENTRIES = 256;

/** How often a coalesced joiner re-checks shared flight state. */
const VERIFY_TOKEN_IN_FLIGHT_POLL_MS = 10;

/** Overall deadline for a tracked flight; the upstream fetch already times out first. */
const VERIFY_TOKEN_IN_FLIGHT_DEADLINE_MS = VERIFY_TOKEN_TIMEOUT_MS + 1_000;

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
  key: string;
  /** Cache generation when the flight started; stale flights never mutate the cache. */
  generation: number;
  deadlineMs: number;
  state: 'pending' | 'resolved' | 'failed';
  result: VerifiedKiloIdentity | null;
};

/**
 * Concurrent misses for the same key share one upstream lookup. Joiners poll
 * plain shared state on their own timer instead of awaiting the originating
 * request's promise, which can be dropped when that request ends.
 */
const inFlightVerifications = new Map<string, InFlightKiloVerification>();

let cacheGeneration = 0;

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

function isAuthorityExpired(identity: VerifiedKiloIdentity, nowMs: number): boolean {
  const authority = identity.cloudAgentAuthority;
  return authority !== undefined && authority.expiresAt <= Math.floor(nowMs / 1000);
}

function readCachedIdentity(key: string): VerifiedKiloIdentity | null {
  const entry = verifiedIdentityCache.get(key);
  if (!entry) return null;
  const nowMs = Date.now();
  if (entry.expiresAtMs <= nowMs || isAuthorityExpired(entry.identity, nowMs)) {
    verifiedIdentityCache.delete(key);
    return null;
  }
  // Re-insert to mark this entry as most recently used.
  verifiedIdentityCache.delete(key);
  verifiedIdentityCache.set(key, entry);
  return cloneIdentity(entry.identity);
}

function writeCachedIdentity(key: string, identity: VerifiedKiloIdentity): void {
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

function removeInFlightVerification(flight: InFlightKiloVerification): void {
  // Only remove the exact flight we hold; a replacement for the same key may have taken its place.
  if (inFlightVerifications.get(flight.key) === flight) inFlightVerifications.delete(flight.key);
}

function expireInFlightVerification(flight: InFlightKiloVerification): void {
  if (flight.state !== 'pending') return;
  removeInFlightVerification(flight);
  flight.state = 'failed';
  flight.result = null;
}

function pruneExpiredInFlightVerifications(nowMs: number): void {
  for (const flight of inFlightVerifications.values()) {
    if (flight.state !== 'pending' || flight.deadlineMs <= nowMs) {
      expireInFlightVerification(flight);
    }
  }
}

function finishInFlightVerification(
  flight: InFlightKiloVerification,
  identity: VerifiedKiloIdentity | null
): void {
  if (flight.state !== 'pending') return;
  removeInFlightVerification(flight);
  flight.state = identity === null ? 'failed' : 'resolved';
  flight.result = identity === null ? null : cloneIdentity(identity);
  if (flight.generation !== cacheGeneration) return;
  if (identity === null) {
    // A failed verification must not leave an older cached identity behind.
    verifiedIdentityCache.delete(flight.key);
    return;
  }
  writeCachedIdentity(flight.key, identity);
}

async function waitForInFlightVerification(
  flight: InFlightKiloVerification
): Promise<VerifiedKiloIdentity | null> {
  while (flight.state === 'pending') {
    const remaining = flight.deadlineMs - Date.now();
    if (remaining <= 0) {
      expireInFlightVerification(flight);
      break;
    }
    await new Promise<void>(resolve => {
      setTimeout(resolve, Math.min(VERIFY_TOKEN_IN_FLIGHT_POLL_MS, remaining));
    });
  }
  if (flight.generation !== cacheGeneration) return null;
  if (flight.state !== 'resolved' || flight.result === null) return null;
  const identity = cloneIdentity(flight.result);
  if (isAuthorityExpired(identity, Date.now())) return null;
  return identity;
}

/** Drop every cached verification (tests and explicit logout/reset paths). */
export function clearKiloSessionTokenCache(): void {
  cacheGeneration += 1;
  verifiedIdentityCache.clear();
  for (const flight of inFlightVerifications.values()) expireInFlightVerification(flight);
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
 * Perform one upstream `GET /api/user` verification. Returns `null` and logs
 * bounded diagnostics on any failure; cache mutations and in-flight cleanup
 * belong to the caller.
 */
async function fetchAndVerifySessionToken(
  options: VerifyKiloSessionTokenOptions
): Promise<VerifiedKiloIdentity | null> {
  type FailureReason =
    | 'http_error'
    | 'timeout'
    | 'fetch_error'
    | 'invalid_json'
    | 'invalid_body'
    | 'invalid_authority'
    | 'missing_authority';

  const fail = (reason: FailureReason, details?: { status?: number; error?: unknown }): null => {
    const errorCode = details?.error === undefined ? undefined : diagnosticErrorCode(details.error);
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
      return { kiloUserId: id, cloudAgentAuthority: parsed.data };
    }
    if (hasCloudAgentAuthorityClaim(options.token)) return fail('missing_authority');
    return { kiloUserId: id };
  } catch (error) {
    // Non-2xx, malformed body, timeout and transport errors all answer the same
    // way. Log only bounded diagnostics: raw errors could carry the request
    // (and so the bearer).
    const errorName = diagnosticErrorName(error);
    if (errorName === 'AbortError' || errorName === 'TimeoutError')
      return fail('timeout', { error });
    return fail(stage === 'parse_json' ? 'invalid_json' : 'fetch_error', { error });
  }
}

function logUnexpectedVerificationFailure(error: unknown): void {
  const errorCode = diagnosticErrorCode(error);
  console.error(
    JSON.stringify({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'fetch_error',
      errorName: diagnosticErrorName(error),
      ...(errorCode !== undefined ? { errorCode } : {}),
    })
  );
}

function storeVerificationResult(
  key: string,
  generation: number,
  identity: VerifiedKiloIdentity | null
): void {
  if (generation !== cacheGeneration) return;
  if (identity === null) {
    verifiedIdentityCache.delete(key);
    return;
  }
  writeCachedIdentity(key, identity);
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
 * upstream lookup. Concurrent misses for the same key also share a single
 * bounded in-flight lookup. The short TTL bounds the stale-auth window because
 * apps/web remains the trust anchor for revocation and pepper rotation and the
 * cache lives per isolate. Failures are never cached and evict any entry for
 * the key. Expired entries always fall through to a fresh upstream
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

  const nowMs = Date.now();
  let existing = inFlightVerifications.get(cacheKey);
  if (existing !== undefined && (existing.state !== 'pending' || existing.deadlineMs <= nowMs)) {
    expireInFlightVerification(existing);
    existing = undefined;
  }
  if (existing !== undefined) return waitForInFlightVerification(existing);

  const generation = cacheGeneration;
  if (inFlightVerifications.size >= VERIFY_TOKEN_IN_FLIGHT_MAX_ENTRIES) {
    pruneExpiredInFlightVerifications(nowMs);
  }

  if (inFlightVerifications.size < VERIFY_TOKEN_IN_FLIGHT_MAX_ENTRIES) {
    const flight: InFlightKiloVerification = {
      key: cacheKey,
      generation,
      deadlineMs: nowMs + VERIFY_TOKEN_IN_FLIGHT_DEADLINE_MS,
      state: 'pending',
      result: null,
    };
    inFlightVerifications.set(cacheKey, flight);
    let identity: VerifiedKiloIdentity | null = null;
    try {
      identity = await fetchAndVerifySessionToken(options);
    } catch (error) {
      logUnexpectedVerificationFailure(error);
      identity = null;
    } finally {
      finishInFlightVerification(flight, identity);
    }
    return identity === null ? null : cloneIdentity(identity);
  }

  // Do not evict live work when the registry is full; this request performs its own lookup.
  let identity: VerifiedKiloIdentity | null = null;
  try {
    identity = await fetchAndVerifySessionToken(options);
  } catch (error) {
    logUnexpectedVerificationFailure(error);
    identity = null;
  }
  storeVerificationResult(cacheKey, generation, identity);
  return identity === null ? null : cloneIdentity(identity);
}
