import { Buffer } from 'node:buffer';
import { googleEmailIsAuthoritative } from '@kilocode/uts-contracts';
import {
  type JWK,
  type JWTPayload,
  SignJWT,
  createLocalJWKSet,
  errors,
  importPKCS8,
  jwtVerify,
} from 'jose';
import { fetchWithTimeout, withTimeoutSignal } from '@kilocode/worker-utils';
import { z } from 'zod';
import {
  cacheJwks,
  isJwksNegativeCached,
  isJwksRefreshCoolingDown,
  readCachedJwks,
  recordJwksFailure,
  recordJwksRefresh,
} from '../../jwks-cache';
import { readBoundedText } from '../../request-body';
import type { ClientCredentials, SsoConfig } from './config';
import type { DiscordSpec, GitHubSpec, OidcSpec, ProviderSpec } from './specs';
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
 *   The key set lives in the shared UTS JWKS cache (5-minute positive TTL, 30-second forced-refresh
 *   cooldown) and is verified through a local JWK set; an unknown `kid` or signature failure
 *   retries once with a cooldown-throttled forced refresh, so a callback fetches at most once.
 * * GitHub has no OpenID Connect: the access token reads `/user` and `/user/emails`, and only the
 *   primary address counts.
 * * Discord: the access token reads the user object.
 */

const CALL_TIMEOUT_MS = 10_000;
/** A provider's token and identity answers are small documents, never held whole beyond this. */
const PROVIDER_RESPONSE_MAX_BYTES = 64 * 1024;
/** An Apple client secret or a Claude client assertion covers one request plus clock skew. */
const CLIENT_JWT_LIFETIME_SECONDS = 300;
const APPLE_AUDIENCE = 'https://appleid.apple.com';
/**
 * Every outbound call names UTS: a Workers `fetch` sends no `User-Agent`, and GitHub's REST API and
 * Anaconda's Cloudflare edge refuse a request without one (Anaconda answers 403 "Attention
 * Required" before its token endpoint sees the request).
 */
const USER_AGENT = 'kilo-uts';

export type FlowValues = { state: string; challenge: string; nonce: string };

/** The provider's authorization URL for one flow. */
export function authorizationUrl(
  spec: ProviderSpec,
  clientId: string,
  redirectUri: string,
  flow: FlowValues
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
  }
  return url;
}

/**
 * WorkOS's authorization URL for one flow. `loginHint`, the address the person already typed,
 * lets WorkOS and the organization's identity provider pre-fill it.
 */
export function workosAuthorizationUrl(
  sso: Extract<SsoConfig, { status: 'on' }>,
  redirectUri: string,
  state: string,
  connection: string,
  loginHint?: string
): URL {
  const url = new URL(sso.endpoints.authorization);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', sso.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('connection', connection);
  if (loginHint !== undefined) url.searchParams.set('login_hint', loginHint);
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
 * rather than the sign-in (a 502 page).
 */
export type ProviderFailure = {
  kind: 'retryable' | 'denied' | 'refused';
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

const JwksDocumentSchema = z.object({
  keys: z.array(z.record(z.string(), z.unknown())),
});

async function fetchProviderJwks(jwksUrl: string): Promise<readonly JWK[]> {
  return await withTimeoutSignal(CALL_TIMEOUT_MS, async signal => {
    let response: Response;
    try {
      response = await fetch(jwksUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw new errors.JWKSTimeout();
      throw error;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`JWKS fetch failed with HTTP ${response.status}`);
    }
    let text: string | null;
    try {
      text = await readBoundedText(response.body, PROVIDER_RESPONSE_MAX_BYTES, signal);
    } catch {
      if (signal.aborted) throw new errors.JWKSTimeout();
      // A body-read failure is a transport failure the caller can retry, not a malformed key set.
      throw new Error('JWKS body unreadable');
    }
    if (text === null) throw new Error('JWKS response too large');
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      throw new errors.JWKSInvalid('JWKS JSON invalid');
    }
    const parsed = JwksDocumentSchema.safeParse(parsedJson);
    if (!parsed.success) throw new errors.JWKSInvalid('JWKS shape invalid');
    return parsed.data.keys as JWK[];
  });
}

async function loadProviderJwks(
  jwksUrl: string
): Promise<{ keys: readonly JWK[]; refreshed: boolean }> {
  const now = Date.now();
  const cached = readCachedJwks<readonly JWK[]>(jwksUrl, now);
  if (cached.status === 'hit') return { keys: cached.keys, refreshed: false };
  if (cached.status === 'negative') throw new Error('JWKS negative cache');
  try {
    const keys = await fetchProviderJwks(jwksUrl);
    cacheJwks(jwksUrl, keys, Date.now());
    return { keys, refreshed: true };
  } catch (error) {
    recordJwksFailure(jwksUrl, Date.now());
    throw error;
  }
}

async function forceRefreshProviderJwks(jwksUrl: string): Promise<readonly JWK[] | null> {
  const now = Date.now();
  if (isJwksRefreshCoolingDown(jwksUrl, now)) return null;
  if (isJwksNegativeCached(jwksUrl, now)) throw new Error('JWKS negative cache');
  recordJwksRefresh(jwksUrl, now);
  try {
    const keys = await fetchProviderJwks(jwksUrl);
    cacheJwks(jwksUrl, keys, Date.now());
    return keys;
  } catch (error) {
    recordJwksFailure(jwksUrl, Date.now());
    throw error;
  }
}

function providerJwksError(error: unknown): ProviderError {
  if (error instanceof errors.JWKSTimeout) return new ProviderError('retryable', 'jwks_timeout');
  if (error instanceof errors.JOSEError) {
    return new ProviderError('refused', `id_token_${error.code}`);
  }
  return new ProviderError('retryable', 'jwks_unreachable');
}

function isRefreshableKeyError(error: unknown): boolean {
  return (
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWSSignatureVerificationFailed
  );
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
  const jwksUrl = spec.endpoints.jwks;
  const verifyWith = async (keys: readonly JWK[]): Promise<JWTPayload> => {
    const { payload } = await jwtVerify(idToken, createLocalJWKSet({ keys: keys as JWK[] }), {
      issuer: [...spec.endpoints.issuers],
      audience: typeof audience === 'string' ? audience : [...audience],
      algorithms: [...spec.idTokenAlgorithms],
      requiredClaims:
        spec.idTokenNonce === 'required' ? ['sub', 'iat', 'exp', 'nonce'] : ['sub', 'iat', 'exp'],
      clockTolerance: 60,
    });
    return payload;
  };

  let loaded: { keys: readonly JWK[]; refreshed: boolean };
  try {
    loaded = await loadProviderJwks(jwksUrl);
  } catch (error) {
    throw providerJwksError(error);
  }
  let payload: JWTPayload;
  try {
    payload = await verifyWith(loaded.keys);
  } catch (error) {
    if (loaded.refreshed || !isRefreshableKeyError(error)) {
      throw providerJwksError(error);
    }
    let refreshedKeys: readonly JWK[] | null;
    try {
      refreshedKeys = await forceRefreshProviderJwks(jwksUrl);
    } catch (refreshError) {
      throw providerJwksError(refreshError);
    }
    if (refreshedKeys === null) throw providerJwksError(error);
    try {
      payload = await verifyWith(refreshedKeys);
    } catch (retryError) {
      throw providerJwksError(retryError);
    }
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

const OidcTokenSchema = z.looseObject({ id_token: z.string().min(1) });

async function oidcIdentity(
  spec: OidcSpec,
  credentials: ClientCredentials,
  code: string,
  redirectUri: string,
  verifier: string,
  nonce: string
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

/** The checked identity of a provider callback's code. */
export async function providerIdentity(
  spec: ProviderSpec,
  credentials: ClientCredentials,
  callback: { code: string; redirectUri: string; verifier: string; nonce: string }
): Promise<IdentityResult> {
  try {
    const { code, redirectUri, verifier, nonce } = callback;
    const identity =
      spec.protocol === 'oidc'
        ? await oidcIdentity(spec, credentials, code, redirectUri, verifier, nonce)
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
 * WorkOS SSO: the code buys the profile in one call, authenticated by the API key
 * (https://workos.com/docs/reference/sso/profile/get-profile-and-token). The profile's connection
 * is checked against the flow's by the identity store.
 */
export async function workosIdentity(
  endpoint: string,
  clientId: string,
  apiKey: string,
  code: string
): Promise<IdentityResult> {
  try {
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: apiKey,
      grant_type: 'authorization_code',
      code,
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
