import { Buffer } from 'node:buffer';
import { googleEmailIsAuthoritative, UTS_APPLE_ISSUER } from '@kilocode/uts-contracts';
import {
  type JWK,
  type JWTPayload,
  type JWTVerifyGetKey,
  SignJWT,
  createLocalJWKSet,
  errors,
  importJWK,
  importPKCS8,
  jwtVerify,
} from 'jose';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import { z } from 'zod';
import { readBoundedText } from '../../request-body';
import type { ClientCredentials, SsoConfig } from './config';
import {
  type DiscordSpec,
  type GitHubSpec,
  type OidcSpec,
  type ProviderSpec,
  provesReauthentication,
} from './specs';
import type { ProviderIdentity } from './store';

/**
 * The provider side of a sign-in: the authorization request, the code exchange at the token
 * endpoint, and the identity check. Every outbound call ends within 10 seconds; the calls of one
 * callback run one after another (the token call, then the key set or the user reads), so a cold
 * isolate's OpenID Connect callback can wait up to 20 seconds. Nothing here logs or returns a
 * provider token; only the checked identity leaves.
 *
 * * OpenID Connect: the ID token from the token endpoint is verified against the provider's key
 *   set (signature, `iss`, `aud` = client id, `exp`, `iat`, and `nonce` = the flow's nonce; a
 *   provider whose spec says `idTokenNonce: 'if_present'` may leave `nonce` out, never send another).
 *   The isolate keeps each valid key set for 10 minutes and refreshes it on an unknown `kid` at
 *   most once per 30 seconds. Transient JWKS fetch failures use bounded exponential backoff that
 *   respects a larger clamped `Retry-After`, and deterministic refusals are negative-cached for
 *   the same cooldown, suppressing refetch storms until the window expires. Keys are validated
 *   and imported before caching, and the token header and algorithm allowlist are checked before
 *   an outbound key-set fetch.
 * * GitHub has no OpenID Connect: the access token reads `/user` and `/user/emails`, and only the
 *   primary address counts.
 * * Discord: the access token reads the user object.
 */

const CALL_TIMEOUT_MS = 10_000;
/** A provider's token and identity answers are small documents, never held whole beyond this. */
const PROVIDER_RESPONSE_MAX_BYTES = 64 * 1024;
const KEY_SET_CACHE_MS = 10 * 60 * 1000;
const KEY_SET_COOLDOWN_MS = 30 * 1000;
/** An Apple client secret or a Claude client assertion covers one request plus clock skew. */
const CLIENT_JWT_LIFETIME_SECONDS = 300;
const APPLE_AUDIENCE = UTS_APPLE_ISSUER;
/**
 * Every outbound call names UTS: a Workers `fetch` sends no `User-Agent`, and GitHub's REST API and
 * Anaconda's Cloudflare edge refuse a request without one (Anaconda answers 403 "Attention
 * Required" before its token endpoint sees the request).
 */
const USER_AGENT = 'kilo-uts';
/** How far a provider's clock may stand from the flow's start when `auth_time` is checked. */
const AUTH_TIME_SKEW_SECONDS = 60;

export type FlowValues = { state: string; challenge: string; nonce: string };

/**
 * The provider's authorization URL for one flow. `reauthenticate` asks the provider to
 * authenticate the user again; the ID token's `auth_time` then proves it (`providerIdentity`),
 * because the user's browser carries this request and could drop the parameters.
 */
export function authorizationUrl(
  spec: ProviderSpec,
  clientId: string,
  redirectUri: string,
  flow: FlowValues,
  reauthenticate = false
): URL {
  const url = new URL(spec.endpoints.authorization);
  const params = url.searchParams;
  params.set('response_type', 'code');
  params.set('client_id', clientId);
  params.set('redirect_uri', redirectUri);
  params.set('scope', spec.scope);
  params.set('state', flow.state);
  if (spec.protocol !== 'oidc' || spec.pkce) {
    params.set('code_challenge', flow.challenge);
    params.set('code_challenge_method', 'S256');
  }
  if (spec.protocol === 'oidc') {
    params.set('nonce', flow.nonce);
    if (spec.responseMode === 'form_post') params.set('response_mode', 'form_post');
    if (spec.resource !== null) params.set('resource', spec.resource);
    if (reauthenticate) {
      params.set('prompt', 'login');
      params.set('max_age', '0');
    }
  }
  return url;
}

/**
 * WorkOS's authorization URL for one flow, with its PKCE challenge. `loginHint`, the address the
 * person already typed, lets WorkOS and the organization's identity provider pre-fill it.
 * `reauthenticate` sends `prompt=login`, which makes the organization's identity provider
 * authenticate the user again (`ForceAuthn` for SAML). The WorkOS profile states no `auth_time`,
 * so UTS relies on that request: an organization that requires SSO admits no other method to fall
 * back to.
 */
export function workosAuthorizationUrl(
  sso: Extract<SsoConfig, { status: 'on' }>,
  redirectUri: string,
  flow: Pick<FlowValues, 'state' | 'challenge'>,
  connection: string,
  { loginHint, reauthenticate = false }: { loginHint?: string; reauthenticate?: boolean } = {}
): URL {
  const url = new URL(sso.endpoints.authorization);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', sso.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', flow.state);
  url.searchParams.set('code_challenge', flow.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('connection', connection);
  if (loginHint !== undefined) url.searchParams.set('login_hint', loginHint);
  if (reauthenticate) url.searchParams.set('prompt', 'login');
  return url;
}

/**
 * Why the provider side failed. `retryable`: the provider did not answer, answered 5xx, or asked
 * the caller to slow down (429, or a 403 whose rate-limit budget is spent), so the same sign-in
 * can succeed later (a 503 page with its retry delay). `denied`: the provider answered the
 * exchange with a 4xx, or with an OAuth error code, so the code expired or was reused, or the
 * provider refused the user's authorization; the user starts again (a 400 page). `refused`: the
 * provider's answer failed its checks, or our client authentication is wrong (an identity that
 * does not verify, a body that does not parse, a redirect, a 401), so the upstream is broken
 * rather than the sign-in (a 502 page). `stale`: the flow needs a new authentication and the
 * provider did not prove one, so the user picks a method that can (a 403 page).
 */
export type ProviderFailure = {
  kind: 'retryable' | 'denied' | 'refused' | 'stale';
  reason: string;
  /** Seconds a retryable answer asked for; absent lets the page use its own default of two. */
  retryAfterSeconds?: number;
};

export type IdentityResult =
  | { status: 'ok'; identity: ProviderIdentity }
  | { status: 'failed'; failure: ProviderFailure };

export class ProviderError extends Error {
  override name = 'ProviderError';
  readonly failure: ProviderFailure;
  constructor(kind: ProviderFailure['kind'], reason: string, retryAfterSeconds?: number) {
    super(reason);
    this.failure = {
      kind,
      reason,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  }
}

/**
 * The provider's OAuth error code (RFC 6749 section 5.2), or Anaconda's `{ error: { code } }`.
 * Only a short token-shaped code leaves, never the description: a body can echo request values.
 */
const OAuthErrorSchema = z.looseObject({
  error: z.union([z.string(), z.looseObject({ code: z.string() })]),
});
const OAUTH_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function oauthErrorCode(body: unknown): string | null {
  const parsed = OAuthErrorSchema.safeParse(body);
  if (!parsed.success) return null;
  const { error } = parsed.data;
  const code = typeof error === 'string' ? error : error.code;
  return OAUTH_ERROR_CODE.test(code) ? code : null;
}

/** The provider's bounded `message` text, or null; it classifies an answer, never a log line. */
function providerMessage(body: unknown): string | null {
  const parsed = z.looseObject({ message: z.string() }).safeParse(body);
  return parsed.success ? parsed.data.message.slice(0, 512) : null;
}

type CallInit = { method?: 'POST'; headers: Record<string, string>; body?: string };

/** The longest delay a sign-in page asks a browser to wait. */
const MAX_RETRY_AFTER_SECONDS = 300;

/** GitHub names no delay for its secondary throttling and asks for a minute's wait. */
const SECONDARY_RATE_LIMIT_RETRY_SECONDS = 60;
const SECONDARY_RATE_LIMIT = /secondary rate limit/i;

/** Seconds a `Retry-After` header names: a plain number, or an HTTP date (RFC 9110). */
function retryAfterHeaderSeconds(header: string): number | undefined {
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(header);
  return Number.isFinite(date) ? (date - Date.now()) / 1000 : undefined;
}

/** Seconds until GitHub's `x-ratelimit-reset`, when the answer names one. */
function resetDelay(response: Response): number | undefined {
  const header = response.headers.get('x-ratelimit-reset');
  const reset = header === null ? Number.NaN : Number(header);
  return Number.isFinite(reset) ? reset - Date.now() / 1000 : undefined;
}

/** One delay clamped to the 1..300 seconds a sign-in page may ask for. */
function clampedDelay(seconds: number | undefined): number | undefined {
  if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
  return Math.min(Math.max(Math.ceil(seconds), 1), MAX_RETRY_AFTER_SECONDS);
}

/**
 * One outbound call; a network failure, a timeout, a 5xx, a 429 or a throttling 403 is retryable,
 * carrying the answer's own delay. The failure reason is `<step>_<status>`, followed by `_<code>`
 * when the body carries an OAuth error code. A redirect (never followed), a 401 and a
 * client-authentication error are refusals: our configuration or a broken upstream, never the
 * user's sign-in. Any other OAuth error code (even with status 200, as GitHub answers a refused
 * code) and any other 4xx are denials: the provider refused the sign-in.
 */
async function call(url: string, init: CallInit, step: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetch,
      url,
      {
        ...init,
        headers: { ...init.headers, 'User-Agent': USER_AGENT },
        redirect: 'manual',
      },
      CALL_TIMEOUT_MS
    );
  } catch {
    throw new ProviderError('retryable', `${step}_unreachable`);
  }
  let body: unknown;
  try {
    const text = await readBoundedText(response.body, PROVIDER_RESPONSE_MAX_BYTES);
    // An oversized answer is an upstream failure the caller may retry, like a stalled body.
    if (text === null) throw new ProviderError('retryable', `${step}_unreachable`);
    try {
      body = JSON.parse(text);
    } catch {
      // A completed body that is not JSON classifies by its status alone.
      body = null;
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    // A transport failure while the body streamed (abort, timeout, reset) is retryable,
    // never a malformed answer.
    throw new ProviderError('retryable', `${step}_unreachable`);
  }
  const code = oauthErrorCode(body);
  const reason =
    code === null ? `${step}_${response.status}` : `${step}_${response.status}_${code}`;
  // A redirect is never followed: the upstream breaks its contract whatever the body says.
  if (response.status >= 300 && response.status < 400) throw new ProviderError('refused', reason);
  const retryHeader = response.headers.get('Retry-After');
  const headerDelay = retryHeader === null ? undefined : retryAfterHeaderSeconds(retryHeader);
  // A 403 is a rate limit only when the budget is spent or the answer names a Retry-After:
  // GitHub sends x-ratelimit-reset on every ordinary answer, so it classifies nothing by itself.
  // Its secondary throttling names no header at all and says so in the body's message.
  const remaining = response.headers.get('x-ratelimit-remaining');
  const throttled = remaining === '0' || headerDelay !== undefined;
  const secondary =
    response.status === 403 && !throttled && SECONDARY_RATE_LIMIT.test(providerMessage(body) ?? '');
  if (response.status >= 500)
    throw new ProviderError('retryable', reason, clampedDelay(headerDelay));
  if (response.status === 429 || (response.status === 403 && (throttled || secondary))) {
    const delay = secondary
      ? SECONDARY_RATE_LIMIT_RETRY_SECONDS
      : clampedDelay(headerDelay ?? resetDelay(response));
    throw new ProviderError('retryable', reason, delay);
  }
  if (
    response.status === 401 ||
    code === 'invalid_client' ||
    code === 'unauthorized_client' ||
    code === 'incorrect_client_credentials' ||
    code === 'redirect_uri_mismatch'
  )
    throw new ProviderError('refused', reason);
  if (code !== null || response.status >= 400) throw new ProviderError('denied', reason);
  if (!response.ok) throw new ProviderError('refused', reason);
  return body;
}

function parse<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  reason: string
): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ProviderError('refused', reason);
  return parsed.data;
}

async function signClientJwt(
  pem: string,
  keyId: string,
  claims: { iss: string; sub: string; aud: string; jti?: string }
): Promise<string> {
  const key = await importPKCS8(pem.replaceAll('\\n', '\n'), 'ES256');
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT(claims.jti === undefined ? {} : { jti: claims.jti })
    .setProtectedHeader({ alg: 'ES256', kid: keyId, typ: 'JWT' })
    .setIssuer(claims.iss)
    .setSubject(claims.sub)
    .setAudience(claims.aud)
    .setIssuedAt(now)
    .setExpirationTime(now + CLIENT_JWT_LIFETIME_SECONDS);
  return await jwt.sign(key);
}

/** A form POST to the token endpoint with the client authentication the provider expects. */
async function tokenRequest(
  endpoint: string,
  spec: ProviderSpec,
  credentials: ClientCredentials,
  fields: Record<string, string>
): Promise<unknown> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const method = spec.protocol === 'oidc' ? spec.clientAuth : 'client_secret_post';
  if (method === 'private_key_jwt_json') {
    if (credentials.kind !== 'assertion') throw new ProviderError('refused', 'credentials_kind');
    const assertion = await signClientJwt(credentials.privateKeyPem, credentials.keyId, {
      iss: credentials.issuer,
      sub: credentials.subject,
      aud: credentials.audience,
      // The provider accepts an assertion with a given `jti` once.
      jti: crypto.randomUUID(),
    });
    return await call(
      endpoint,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...fields,
          client_id: credentials.clientId,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: assertion,
        }),
      },
      'token'
    );
  }
  const body = new URLSearchParams(fields);
  if (method === 'apple_client_secret') {
    if (credentials.kind !== 'apple') throw new ProviderError('refused', 'credentials_kind');
    body.set('client_id', credentials.clientId);
    body.set(
      'client_secret',
      await signClientJwt(credentials.privateKeyPem, credentials.keyId, {
        iss: credentials.teamId,
        sub: credentials.clientId,
        aud: APPLE_AUDIENCE,
      })
    );
  } else {
    if (credentials.kind !== 'secret') throw new ProviderError('refused', 'credentials_kind');
    if (method === 'client_secret_basic') {
      // RFC 6749 section 2.3.1: both values form-encoded before the Basic encoding.
      const user = encodeURIComponent(credentials.clientId);
      const password = encodeURIComponent(credentials.clientSecret);
      headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    } else {
      body.set('client_id', credentials.clientId);
      body.set('client_secret', credentials.clientSecret);
    }
  }
  return await call(
    endpoint,
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    },
    'token'
  );
}

const EMAIL = /^[^@\s]+@[^@\s]+$/;

/** The address in the identity store's form (lower case, at most 320 characters), or null. */
export function normalizeEmail(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const email = value.trim().toLowerCase();
  return email.length <= 320 && EMAIL.test(email) ? email : null;
}

type IdTokenAlgorithm = OidcSpec['idTokenAlgorithms'][number];

type KeySetState = {
  keySet: JWTVerifyGetKey | null;
  expiresAt: number;
  fetchedAt: number;
  /** Attempt generation: a concurrent failure from an older generation charges no backoff. */
  epoch: number;
  /**
   * Monotonic sequence assigned when a fetch starts, and the newest-started attempt whose outcome
   * has been applied (or an invalidation barrier). A later-started success must win regardless of
   * which fetch settles first.
   */
  attemptSeq: number;
  latestAppliedSeq: number;
  backoffUntil: number;
  consecutiveFailures: number;
  lastFailureReason: string | null;
  refusedUntil: number;
  lastRefusalReason: string | null;
};

/** Plain isolate state: no promise is ever shared across requests. */
const keySets = new Map<string, KeySetState>();

function keySetState(jwksUri: string): KeySetState {
  let state = keySets.get(jwksUri);
  if (state === undefined) {
    state = {
      keySet: null,
      expiresAt: 0,
      fetchedAt: 0,
      epoch: 0,
      attemptSeq: 0,
      latestAppliedSeq: 0,
      backoffUntil: 0,
      consecutiveFailures: 0,
      lastFailureReason: null,
      refusedUntil: 0,
      lastRefusalReason: null,
    };
    keySets.set(jwksUri, state);
  }
  return state;
}

const PRIVATE_JWK_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'] as const;
const ProviderJwkSchema = z
  .looseObject({
    kty: z.string().min(1),
    kid: z.string().min(1).optional(),
    alg: z.string().min(1).optional(),
    use: z.string().min(1).optional(),
    key_ops: z.array(z.string()).optional(),
    crv: z.string().min(1).optional(),
    n: z.string().min(1).optional(),
    e: z.string().min(1).optional(),
    x: z.string().min(1).optional(),
    y: z.string().min(1).optional(),
  })
  .refine(
    key => PRIVATE_JWK_MEMBERS.every(member => !(member in key)),
    'JWKS must not contain private or symmetric key material'
  );

function signingAlgorithmOf(
  key: z.infer<typeof ProviderJwkSchema>,
  allowed: readonly IdTokenAlgorithm[]
): IdTokenAlgorithm | null {
  if (key.use !== undefined && key.use !== 'sig') return null;
  if (key.key_ops !== undefined && !key.key_ops.includes('verify')) return null;
  if (key.alg !== undefined) return allowed.find(algorithm => algorithm === key.alg) ?? null;
  if (key.kty === 'RSA' && allowed.includes('RS256')) return 'RS256';
  if (key.kty === 'EC' && key.crv === 'P-256' && allowed.includes('ES256')) return 'ES256';
  return null;
}

const MIN_RSA_MODULUS_BITS = 2048;
const BASE64URL_PARAM = /^[A-Za-z0-9_-]+$/;

function decodeKeyParameter(value: string | undefined): Uint8Array | null {
  if (value === undefined || value.length === 0 || !BASE64URL_PARAM.test(value)) return null;
  return new Uint8Array(Buffer.from(value, 'base64url'));
}

function rsaModulusBitLength(modulus: Uint8Array): number {
  let offset = 0;
  while (offset < modulus.length && modulus[offset] === 0) offset++;
  if (offset === modulus.length) return 0;
  const leadingByte = modulus[offset];
  if (leadingByte === undefined) return 0;
  return (modulus.length - offset - 1) * 8 + (32 - Math.clz32(leadingByte));
}

function validRsaExponent(exponent: Uint8Array): boolean {
  let offset = 0;
  while (offset < exponent.length && exponent[offset] === 0) offset++;
  const significant = exponent.subarray(offset);
  if (significant.length === 0 || significant.length > 4) return false;
  let value = 0;
  for (const byte of significant) value = value * 256 + byte;
  return value >= 3 && value <= 2_147_483_647 && value % 2 === 1;
}

function validRsaSigningKey(key: z.infer<typeof ProviderJwkSchema>): boolean {
  const modulus = decodeKeyParameter(key.n);
  const exponent = decodeKeyParameter(key.e);
  if (modulus === null || exponent === null) return false;
  return rsaModulusBitLength(modulus) >= MIN_RSA_MODULUS_BITS && validRsaExponent(exponent);
}

/**
 * Validates and imports every usable signing key before the set is cached, so malformed key
 * material is refused as an upstream configuration error instead of surfacing later as a
 * retryable verification failure. Non-signing or unsupported keys are ignored.
 */
async function validateKeySet(
  rawKeys: readonly unknown[],
  allowed: readonly IdTokenAlgorithm[]
): Promise<JWK[] | null> {
  const keys: JWK[] = [];
  const signingKids = new Set<string>();
  for (const raw of rawKeys) {
    const parsed = ProviderJwkSchema.safeParse(raw);
    if (!parsed.success) return null;
    const key = parsed.data;
    const algorithm = signingAlgorithmOf(key, allowed);
    if (algorithm === null) continue;
    if (key.kty === 'RSA' && !validRsaSigningKey(key)) return null;
    if (key.kid !== undefined) {
      if (signingKids.has(key.kid)) return null;
      signingKids.add(key.kid);
    }
    const normalized = key.alg === undefined ? { ...key, alg: algorithm } : key;
    try {
      await importJWK(normalized as unknown as JWK, algorithm);
    } catch {
      return null;
    }
    keys.push(normalized as unknown as JWK);
  }
  return keys.length > 0 ? keys : null;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The status already classified this answer; a failed cancel has nothing more to settle.
  }
}

type KeySetFetchResult =
  | { ok: true; keySet: JWTVerifyGetKey }
  | { ok: false; kind: 'retryable' | 'refused'; reason: string; retryAfterSeconds?: number };

/**
 * Fetches a provider's JWKS once. Network failures, timeouts, oversized bodies, aborted streams,
 * malformed JSON, 429s, 5xxs and rate-limited 403s are retryable; redirects, other 4xx answers
 * and documents without a usable keys array of well-formed signing keys are refusals.
 */
async function fetchKeySet(
  jwksUri: string,
  algorithms: readonly IdTokenAlgorithm[]
): Promise<KeySetFetchResult> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetch,
      jwksUri,
      {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        redirect: 'manual',
      },
      CALL_TIMEOUT_MS
    );
  } catch (error) {
    return {
      ok: false,
      kind: 'retryable',
      reason: isTimeoutError(error) ? 'jwks_timeout' : 'jwks_unreachable',
    };
  }

  const status = response.status;
  if (status >= 300 && status < 400) {
    await cancelResponseBody(response);
    return { ok: false, kind: 'refused', reason: `jwks_${status}` };
  }

  const retryHeader = response.headers.get('Retry-After');
  const headerDelay = retryHeader === null ? undefined : retryAfterHeaderSeconds(retryHeader);
  const remaining = response.headers.get('x-ratelimit-remaining');
  const headerThrottled = remaining === '0' || headerDelay !== undefined;

  if (status === 429 || status >= 500) {
    const delay = clampedDelay(
      status === 429
        ? (headerDelay ?? resetDelay(response))
        : (headerDelay ?? (remaining === '0' ? resetDelay(response) : undefined))
    );
    await cancelResponseBody(response);
    return {
      ok: false,
      kind: 'retryable',
      reason: `jwks_${status}`,
      ...(delay === undefined ? {} : { retryAfterSeconds: delay }),
    };
  }

  if (status === 403) {
    if (headerThrottled) {
      const delay = clampedDelay(
        headerDelay ?? (remaining === '0' ? resetDelay(response) : undefined)
      );
      await cancelResponseBody(response);
      return {
        ok: false,
        kind: 'retryable',
        reason: 'jwks_403',
        ...(delay === undefined ? {} : { retryAfterSeconds: delay }),
      };
    }
    let bodyText: string | null;
    try {
      bodyText = await readBoundedText(response.body, PROVIDER_RESPONSE_MAX_BYTES);
    } catch (error) {
      return {
        ok: false,
        kind: 'retryable',
        reason: isTimeoutError(error) ? 'jwks_timeout' : 'jwks_unreachable',
      };
    }
    if (bodyText === null) {
      return { ok: false, kind: 'retryable', reason: 'jwks_unreachable' };
    }
    let body: unknown = null;
    try {
      body = JSON.parse(bodyText);
    } catch {
      // The status and headers classify this answer; a non-JSON body is not a secondary limit.
    }
    if (SECONDARY_RATE_LIMIT.test(providerMessage(body) ?? '')) {
      return {
        ok: false,
        kind: 'retryable',
        reason: 'jwks_403',
        retryAfterSeconds: clampedDelay(SECONDARY_RATE_LIMIT_RETRY_SECONDS),
      };
    }
    return { ok: false, kind: 'refused', reason: 'jwks_403' };
  }

  if (status >= 400 || !response.ok) {
    await cancelResponseBody(response);
    return { ok: false, kind: 'refused', reason: `jwks_${status}` };
  }

  let text: string | null;
  try {
    text = await readBoundedText(response.body, PROVIDER_RESPONSE_MAX_BYTES);
  } catch (error) {
    return {
      ok: false,
      kind: 'retryable',
      reason: isTimeoutError(error) ? 'jwks_timeout' : 'jwks_unreachable',
    };
  }
  if (text === null) return { ok: false, kind: 'retryable', reason: 'jwks_unreachable' };

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // A truncated or malformed document is an upstream transfer failure, not a bad token.
    return { ok: false, kind: 'retryable', reason: 'jwks_unreachable' };
  }
  if (
    typeof body !== 'object' ||
    body === null ||
    !Array.isArray((body as { keys?: unknown }).keys)
  ) {
    return { ok: false, kind: 'refused', reason: 'jwks_invalid' };
  }
  const keys = await validateKeySet((body as { keys: unknown[] }).keys, algorithms);
  if (keys === null) return { ok: false, kind: 'refused', reason: 'jwks_invalid' };
  try {
    return { ok: true, keySet: createLocalJWKSet({ keys }) };
  } catch {
    return { ok: false, kind: 'refused', reason: 'jwks_invalid' };
  }
}

/** Drops a cached key set whose material failed verification and bounds refetching. */
function invalidateKeySet(jwksUri: string, reason: string): void {
  const state = keySetState(jwksUri);
  state.epoch += 1;
  // Every fetch already in flight started before this invalidation and must not re-cache keys.
  state.latestAppliedSeq = Math.max(state.latestAppliedSeq, state.attemptSeq);
  state.keySet = null;
  state.expiresAt = 0;
  state.fetchedAt = 0;
  state.backoffUntil = 0;
  state.consecutiveFailures = 0;
  state.lastFailureReason = null;
  state.refusedUntil = Date.now() + KEY_SET_COOLDOWN_MS;
  state.lastRefusalReason = reason;
}

async function keySetFor(
  jwksUri: string,
  algorithms: readonly IdTokenAlgorithm[],
  forceRefresh = false
): Promise<JWTVerifyGetKey> {
  const state = keySetState(jwksUri);
  const now = Date.now();
  if (state.keySet !== null && !forceRefresh && now < state.expiresAt) return state.keySet;
  if (now < state.refusedUntil) {
    throw new ProviderError('refused', state.lastRefusalReason ?? 'jwks_invalid');
  }
  if (now < state.backoffUntil) {
    const remaining = Math.min(
      MAX_RETRY_AFTER_SECONDS,
      Math.max(1, Math.ceil((state.backoffUntil - now) / 1000))
    );
    throw new ProviderError('retryable', state.lastFailureReason ?? 'jwks_unreachable', remaining);
  }
  if (state.keySet !== null && forceRefresh && now - state.fetchedAt < KEY_SET_COOLDOWN_MS) {
    return state.keySet;
  }

  const attemptEpoch = state.epoch;
  state.attemptSeq += 1;
  const attemptSeq = state.attemptSeq;
  const result = await fetchKeySet(jwksUri, algorithms);
  const finishedAt = Date.now();

  if (!result.ok) {
    if (result.kind === 'refused') {
      // Deterministic refusals are negative-cached for the cooldown window so a cold or
      // unknown-kid request cannot refetch on every attempt during an upstream misconfiguration.
      if (state.epoch === attemptEpoch) {
        state.epoch += 1;
        state.latestAppliedSeq = Math.max(state.latestAppliedSeq, attemptSeq);
        state.refusedUntil = finishedAt + KEY_SET_COOLDOWN_MS;
        state.lastRefusalReason = result.reason;
        state.backoffUntil = 0;
        state.consecutiveFailures = 0;
        state.lastFailureReason = null;
      }
      throw new ProviderError('refused', result.reason);
    }
    // Charge at most one failure per backoff wave: concurrent requests in this isolate may each
    // fetch (no promise is shared), but only the first settled failure advances the counter and
    // opens the backoff window.
    if (state.epoch === attemptEpoch) {
      state.epoch += 1;
      state.latestAppliedSeq = Math.max(state.latestAppliedSeq, attemptSeq);
      state.consecutiveFailures += 1;
      const exponentialSeconds = Math.min(
        MAX_RETRY_AFTER_SECONDS,
        2 ** Math.min(state.consecutiveFailures - 1, 9)
      );
      const delaySeconds = Math.min(
        MAX_RETRY_AFTER_SECONDS,
        Math.max(1, exponentialSeconds, result.retryAfterSeconds ?? 0)
      );
      state.backoffUntil = finishedAt + delaySeconds * 1000;
      state.lastFailureReason = result.reason;
      state.refusedUntil = 0;
      state.lastRefusalReason = null;
      throw new ProviderError('retryable', result.reason, delaySeconds);
    }
    if (finishedAt < state.backoffUntil) {
      const remaining = Math.min(
        MAX_RETRY_AFTER_SECONDS,
        Math.max(1, Math.ceil((state.backoffUntil - finishedAt) / 1000))
      );
      throw new ProviderError('retryable', state.lastFailureReason ?? result.reason, remaining);
    }
    if (finishedAt < state.refusedUntil) {
      throw new ProviderError('refused', state.lastRefusalReason ?? 'jwks_invalid');
    }
    if (state.keySet !== null && finishedAt < state.expiresAt) return state.keySet;
    const fallbackDelay = Math.min(
      MAX_RETRY_AFTER_SECONDS,
      Math.max(1, result.retryAfterSeconds ?? 1)
    );
    throw new ProviderError('retryable', result.reason, fallbackDelay);
  }

  if (attemptSeq <= state.latestAppliedSeq) {
    // A newer-started attempt or an invalidation settled first: keep its cached keys or refusal
    // rather than letting this older completion overwrite newer state.
    if (state.keySet !== null) return state.keySet;
    if (finishedAt < state.refusedUntil) {
      throw new ProviderError('refused', state.lastRefusalReason ?? 'jwks_invalid');
    }
    if (finishedAt < state.backoffUntil) {
      const remaining = Math.min(
        MAX_RETRY_AFTER_SECONDS,
        Math.max(1, Math.ceil((state.backoffUntil - finishedAt) / 1000))
      );
      throw new ProviderError(
        'retryable',
        state.lastFailureReason ?? 'jwks_unreachable',
        remaining
      );
    }
    return result.keySet;
  }
  state.epoch += 1;
  state.latestAppliedSeq = attemptSeq;
  state.keySet = result.keySet;
  state.expiresAt = finishedAt + KEY_SET_CACHE_MS;
  state.fetchedAt = finishedAt;
  state.backoffUntil = 0;
  state.consecutiveFailures = 0;
  state.lastFailureReason = null;
  state.refusedUntil = 0;
  state.lastRefusalReason = null;
  return result.keySet;
}

export const IdTokenClaimsSchema = z.looseObject({
  sub: z.string().min(1).max(512),
  iss: z.string(),
  nonce: z.string().optional(),
  email: z.string().optional(),
  email_verified: z.union([z.boolean(), z.enum(['true', 'false'])]).optional(),
  hd: z.string().min(1).optional(),
});

/**
 * The display facts a provider shows, read apart from the identity claims: an over-long value
 * drops the fact instead of failing the whole parse, so a provider cannot refuse a sign-in with
 * a name. The picture is not a page image (`img-src 'self'`); it is stored for the Web account.
 */
const ProfileNameSchema = z.string().trim().min(1).max(256);
const ProfileNamePartSchema = z.string().trim().min(1);
const ProfilePictureSchema = z.string().trim().min(1).max(2048);
const ProviderSidSchema = z
  .string()
  .max(512)
  .refine(value => value.trim().length > 0 && !value.includes('\u0000'));
const RawAttributesSchema = z.record(z.string(), z.unknown());
/** Read apart: a provider's malformed `auth_time` fails only a flow that needs it. */
const AuthTimeSchema = z.number().nonnegative();
const PLACEHOLDER_DISPLAY_NAME_RE = /^(undefined|null)(\s+(undefined|null))?$/i;

function isUsableDisplayName(value: string | undefined): value is string {
  return (
    value !== undefined &&
    !value.includes('@') &&
    !value.includes('＠') &&
    !PLACEHOLDER_DISPLAY_NAME_RE.test(value)
  );
}

function isEmailLocalPart(value: string, email?: string | null): boolean {
  const localPart = email?.split('@')[0]?.toLowerCase();
  return localPart !== undefined && localPart.length > 0 && value.toLowerCase() === localPart;
}

/**
 * The `name` claim, else the given and family names. Prefers a real name over
 * an email local-part fallback and drops email-shaped or placeholder values so
 * private addresses never enter display-name fields.
 */
function displayNameOf(payload: JWTPayload, email?: string | null): string | undefined {
  const rawName = ProfileNameSchema.safeParse(payload.name).data;
  const name = isUsableDisplayName(rawName) ? rawName : undefined;
  const parts = [payload.given_name, payload.family_name].flatMap(
    part => ProfileNamePartSchema.safeParse(part).data ?? []
  );
  const rawFull = ProfileNameSchema.safeParse(parts.join(' ')).data;
  const fullName = isUsableDisplayName(rawFull) ? rawFull : undefined;
  if (name !== undefined && !isEmailLocalPart(name, email)) return name;
  if (fullName !== undefined && !isEmailLocalPart(fullName, email)) return fullName;
  return name ?? fullName;
}

export async function verifyIdToken(
  spec: OidcSpec,
  audience: string | readonly string[],
  idToken: string
): Promise<JWTPayload> {
  const jwksUri = spec.endpoints.jwks;
  const options = {
    issuer: [...spec.endpoints.issuers],
    audience: typeof audience === 'string' ? audience : [...audience],
    algorithms: [...spec.idTokenAlgorithms],
    requiredClaims:
      spec.idTokenNonce === 'required' ? ['sub', 'iat', 'exp', 'nonce'] : ['sub', 'iat', 'exp'],
    clockTolerance: 60,
  };
  // jose validates the compact JWS and its algorithm allowlist before invoking this resolver, so
  // malformed tokens and disallowed algorithms are refused without an outbound JWKS fetch.
  const resolveKey: JWTVerifyGetKey = async (protectedHeader, token) => {
    const state = keySetState(jwksUri);
    // Record whether the key set was already cached before this call: a key missing from a
    // freshly fetched set is unknown to the provider, whereas a key missing from a cached set
    // during the refresh cooldown may have rotated in after the last fetch.
    const cachedBefore = state.keySet !== null && Date.now() < state.expiresAt;
    let keys = await keySetFor(jwksUri, spec.idTokenAlgorithms);
    try {
      return await keys(protectedHeader, token);
    } catch (error) {
      if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
      const now = Date.now();
      if (state.keySet === null) throw error;
      const elapsed = now - state.fetchedAt;
      if (elapsed < KEY_SET_COOLDOWN_MS) {
        if (cachedBefore) {
          const remaining = Math.min(
            MAX_RETRY_AFTER_SECONDS,
            Math.max(1, Math.ceil((KEY_SET_COOLDOWN_MS - elapsed) / 1000))
          );
          throw new ProviderError('retryable', 'jwks_refresh_cooldown', remaining);
        }
        throw error;
      }
      keys = await keySetFor(jwksUri, spec.idTokenAlgorithms, true);
      return await keys(protectedHeader, token);
    }
  };
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(idToken, resolveKey, options));
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (error instanceof errors.JWKSTimeout) throw new ProviderError('retryable', 'jwks_timeout');
    if (error instanceof errors.JOSEError)
      throw new ProviderError('refused', `id_token_${error.code}`);
    // A non-JOSE failure during verification is key material WebCrypto could not use (a
    // TypeError or DOMException): refuse it and drop the cached set instead of reporting an outage.
    invalidateKeySet(jwksUri, 'jwks_invalid');
    throw new ProviderError('refused', 'jwks_invalid');
  }
  // OIDC Core section 3.1.3.7: an ID token may name several audiences, and the client must be one
  // of them. `jwtVerify` refuses a token that names none of the trusted audiences; this closes the
  // other side, so a token carrying a trusted audience plus an extra one is refused too.
  const allowed = new Set(typeof audience === 'string' ? [audience] : audience);
  const named = payload.aud;
  const audiences = typeof named === 'string' ? [named] : Array.isArray(named) ? named : [];
  if (audiences.length === 0 || audiences.some(value => !allowed.has(value))) {
    throw new ProviderError('refused', 'id_token_audience');
  }
  return payload;
}

/** Whether the ID token proves control of `email` (src/signin/providers/specs.ts). */
export function oidcEmailProven(
  spec: Pick<OidcSpec, 'emailProof'>,
  claims: z.output<typeof IdTokenClaimsSchema>,
  email: string | null
): boolean {
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  if (email === null || !verified) return false;
  if (spec.emailProof === 'google')
    return googleEmailIsAuthoritative(email, claims.hd !== undefined);
  return true;
}

/**
 * OIDC Core 3.1.3.7: refuses an ID token whose `auth_time` is absent, precedes the flow that asked
 * for a new authentication, or lies in the future, so UTS never states a new `auth_time` for an
 * older upstream session. Answers when the user authenticated, never before the flow's start or
 * after now, which the clock skew it admits would otherwise allow.
 */
function requireNewAuthentication(authTime: unknown, since: Date): Date {
  const seconds = AuthTimeSchema.safeParse(authTime).data;
  if (seconds === undefined) throw new ProviderError('stale', 'id_token_auth_time_missing');
  if (
    seconds < Math.floor(since.getTime() / 1000) - AUTH_TIME_SKEW_SECONDS ||
    seconds > Math.ceil(Date.now() / 1000) + AUTH_TIME_SKEW_SECONDS
  ) {
    throw new ProviderError('stale', 'id_token_auth_time_stale');
  }
  return new Date(Math.max(since.getTime(), Math.min(seconds * 1000, Date.now())));
}

const OidcTokenSchema = z.looseObject({ id_token: z.string().min(1) });

async function oidcIdentity(
  spec: OidcSpec,
  credentials: ClientCredentials,
  code: string,
  redirectUri: string,
  verifier: string,
  nonce: string,
  reauthenticatedSince: Date | undefined
): Promise<ProviderIdentity> {
  const fields: Record<string, string> = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  };
  if (spec.pkce) fields.code_verifier = verifier;
  if (spec.resource !== null) fields.resource = spec.resource;
  const tokens = parse(
    OidcTokenSchema,
    await tokenRequest(spec.endpoints.token, spec, credentials, fields),
    'token_response'
  );
  const payload = await verifyIdToken(spec, credentials.clientId, tokens.id_token);
  const claims = parse(IdTokenClaimsSchema, payload, 'id_token_claims');
  const nonceHolds =
    claims.nonce === undefined ? spec.idTokenNonce === 'if_present' : claims.nonce === nonce;
  if (!nonceHolds) throw new ProviderError('refused', 'id_token_nonce');
  const authenticatedAt =
    reauthenticatedSince === undefined
      ? undefined
      : requireNewAuthentication(payload.auth_time, reauthenticatedSince);
  const email = normalizeEmail(claims.email);
  // Google's hosted domain, only where Google proved the address: the claim is Google's alone.
  const hostedDomain =
    spec.emailProof === 'google' && claims.hd !== undefined && claims.hd.length <= 253
      ? claims.hd
      : undefined;
  // Read apart: an over-long picture never drops a valid name, and the reverse.
  const displayName = displayNameOf(payload, email);
  const displayPicture = ProfilePictureSchema.safeParse(payload.picture).data;
  const sid = ProviderSidSchema.safeParse(payload.sid).data;
  return {
    subject: claims.sub,
    issuer: claims.iss,
    ...(sid === undefined ? {} : { sid }),
    ...(authenticatedAt === undefined ? {} : { authenticatedAt }),
    email,
    emailProven: oidcEmailProven(spec, claims, email),
    workosConnectionId: null,
    workosOrganizationId: null,
    profile: {
      clientId: credentials.clientId,
      ...(displayName === undefined ? {} : { name: displayName }),
      ...(displayPicture === undefined ? {} : { imageUrl: displayPicture }),
      ...(hostedDomain === undefined ? {} : { hostedDomain }),
    },
  };
}

const AccessTokenSchema = z.looseObject({ access_token: z.string().min(1) });
const GitHubUserSchema = z.looseObject({ id: z.number().int().positive() });
const GitHubEmailsSchema = z.array(
  z.looseObject({ email: z.string(), verified: z.boolean(), primary: z.boolean() })
);

async function githubIdentity(
  spec: GitHubSpec,
  credentials: ClientCredentials,
  code: string,
  redirectUri: string,
  verifier: string
): Promise<ProviderIdentity> {
  // GitHub answers a refused code with 200 and an `error` member, which `call` refuses.
  const { access_token: accessToken } = parse(
    AccessTokenSchema,
    await tokenRequest(spec.endpoints.token, spec, credentials, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
    'token_response'
  );
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${accessToken}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const [user, emails] = await Promise.all([
    call(`${spec.endpoints.api}/user`, { headers }, 'user'),
    call(`${spec.endpoints.api}/user/emails`, { headers }, 'emails'),
  ]);
  const primary = parse(GitHubEmailsSchema, emails, 'emails_response').find(entry => entry.primary);
  const email = normalizeEmail(primary?.email);
  return {
    subject: String(parse(GitHubUserSchema, user, 'user_response').id),
    email,
    emailProven: email !== null && primary?.verified === true,
    workosConnectionId: null,
    workosOrganizationId: null,
    profile: { clientId: credentials.clientId },
  };
}

const DiscordUserSchema = z.looseObject({
  id: z.string().regex(/^\d{1,32}$/),
  email: z.string().nullable().optional(),
  verified: z.boolean().optional(),
});

async function discordIdentity(
  spec: DiscordSpec,
  credentials: ClientCredentials,
  code: string,
  redirectUri: string,
  verifier: string
): Promise<ProviderIdentity> {
  const { access_token: accessToken } = parse(
    AccessTokenSchema,
    await tokenRequest(spec.endpoints.token, spec, credentials, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
    'token_response'
  );
  const user = parse(
    DiscordUserSchema,
    await call(
      spec.endpoints.user,
      { headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` } },
      'user'
    ),
    'user_response'
  );
  const email = normalizeEmail(user.email);
  return {
    subject: user.id,
    email,
    emailProven: email !== null && user.verified === true,
    workosConnectionId: null,
    workosOrganizationId: null,
    profile: { clientId: credentials.clientId },
  };
}

/**
 * The checked identity of a provider callback's code. `reauthenticatedSince`, the start of a flow
 * that needs a new authentication, refuses a provider that cannot prove one before its code is
 * spent, and an ID token that proves an older one.
 */
export async function providerIdentity(
  spec: ProviderSpec,
  credentials: ClientCredentials,
  callback: {
    code: string;
    redirectUri: string;
    verifier: string;
    nonce: string;
    reauthenticatedSince?: Date;
  }
): Promise<IdentityResult> {
  try {
    const { code, redirectUri, verifier, nonce, reauthenticatedSince } = callback;
    if (reauthenticatedSince !== undefined && !provesReauthentication(spec))
      throw new ProviderError('stale', 'reauthentication_unsupported');
    const identity =
      spec.protocol === 'oidc'
        ? await oidcIdentity(
            spec,
            credentials,
            code,
            redirectUri,
            verifier,
            nonce,
            reauthenticatedSince
          )
        : spec.protocol === 'github'
          ? await githubIdentity(spec, credentials, code, redirectUri, verifier)
          : await discordIdentity(spec, credentials, code, redirectUri, verifier);
    return { status: 'ok', identity };
  } catch (error) {
    if (error instanceof ProviderError) return { status: 'failed', failure: error.failure };
    throw error;
  }
}

const WorkosProfileSchema = z.looseObject({
  profile: z.looseObject({
    id: z.string().min(1).max(512),
    connection_id: z.string().min(1).max(255),
    // WorkOS answers null for a connection that belongs to no organization.
    organization_id: z.string().min(1).max(255).nullable().optional(),
    email: z.string(),
  }),
});

/**
 * WorkOS SSO: the code and the flow's PKCE verifier buy the profile in one call, authenticated by
 * the API key (https://workos.com/docs/reference/sso/profile/get-profile-and-token). The profile's
 * connection is checked against the flow's by the identity store.
 */
export async function workosIdentity(
  endpoint: string,
  clientId: string,
  apiKey: string,
  code: string,
  verifier: string
): Promise<IdentityResult> {
  try {
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: apiKey,
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    });
    const { profile } = parse(
      WorkosProfileSchema,
      await call(
        endpoint,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: body.toString(),
        },
        'token'
      ),
      'profile_response'
    );
    const email = normalizeEmail(profile.email);
    const rawAttributes = RawAttributesSchema.safeParse(profile.raw_attributes).data ?? {};
    const displayName = displayNameOf(
      {
        name:
          typeof rawAttributes.name === 'string'
            ? rawAttributes.name
            : typeof rawAttributes.displayName === 'string'
              ? rawAttributes.displayName
              : undefined,
        given_name: ProfileNamePartSchema.safeParse(profile.first_name).data,
        family_name: ProfileNamePartSchema.safeParse(profile.last_name).data,
      },
      email
    );
    const displayPicture = ProfilePictureSchema.safeParse(rawAttributes.picture).data;
    return {
      status: 'ok',
      identity: {
        subject: profile.id,
        email,
        // An SSO sign-in never links by email (design 5.2); its domain is checked instead.
        emailProven: false,
        workosConnectionId: profile.connection_id,
        workosOrganizationId: profile.organization_id ?? null,
        ...(displayName !== undefined || displayPicture !== undefined
          ? {
              profile: {
                clientId,
                ...(displayName === undefined ? {} : { name: displayName }),
                ...(displayPicture === undefined ? {} : { imageUrl: displayPicture }),
              },
            }
          : {}),
      },
    };
  } catch (error) {
    if (error instanceof ProviderError) return { status: 'failed', failure: error.failure };
    throw error;
  }
}
