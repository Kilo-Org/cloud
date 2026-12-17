import {
  BrowserRecoveryBindingSchema,
  type BrowserRecoveryBinding,
  KILO_WEB_ASSERTION_MAX_LIFETIME_SECONDS,
  SessionHandleSchema,
  KILO_WEB_CLIENT_ID,
  KILO_WEB_KID_PREFIX,
  KILO_WEB_RECOVERY_REQUEST_TYP,
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  encodeBase64Url,
  KiloWebClientJwksSchema,
  UTS_CLIENT_ASSERTION_TYPE,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { calculateJwkThumbprint, decodeProtectedHeader, importJWK, jwtVerify } from 'jose';
import { z } from 'zod';
import type { Env } from '../env';
import { oauthError } from '../oauth/errors';
import { type HandleWindows, handleRetryAfter } from './limits';
import { invalidClient, slowDown, webClientUnavailable } from './responses';
import type { Params } from '../oauth/params';
import { CodeChallengeSchema } from '../oauth/pkce';
import { sha256 } from '../token/credentials';

/**
 * `kilo-web` client authentication (design 5.1; RFC 7523 section 2.2, `private_key_jwt`): a JWT
 * signed with Ed25519 under a key whose public half the UTS var `KILO_WEB_CLIENT_JWKS` lists (one
 * or two keys, so a rotation has no gap). Its `typ` is absent, `JWT` or
 * `client-authentication+jwt`. The assertion's `iss` and `sub` are `kilo-web`, its
 * `aud` is a single value, the issuer identifier or the exact URL of the endpoint called (RFC 7523
 * as updated by RFC 10070, Expand step: both are accepted until clients send only the issuer), it
 * lives at most 300 seconds,
 * and the statement it authorizes records its `jti` under the key's RFC 7638 thumbprint, so it is
 * accepted once.
 */

/** Clock skew the checks allow, as the verifier library does (design 7). */
export const CLIENT_ASSERTION_SKEW_SECONDS = 60;

/** One `kilo-web` public key, imported, with its thumbprint as the 32 bytes a jti row stores. */
type ClientKey = { key: CryptoKey; jkt: Uint8Array };

/** The `kilo-web` keys by `kid`. */
export type ClientKeys = ReadonlyMap<string, ClientKey>;

/**
 * `unconfigured`: the var is not set, so `kilo-web` is not served.
 * `misconfigured`: the var is set but is not one or two well-formed keys whose `kid` is the
 * expected prefix and the key's thumbprint; nothing is served either, and the failure is logged.
 * Both answer 503, never 500.
 */
export type WebClientKeys =
  | { status: 'unconfigured' }
  | { status: 'misconfigured' }
  | { status: 'ready'; keys: ClientKeys };

type ParsedKeys = { raw: string; keys: WebClientKeys } | null;
/** The keys of the last value of each var this isolate parsed: one value per Worker version. */
let parsedClient: ParsedKeys = null;

async function parseKeys(raw: string): Promise<WebClientKeys> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = null;
  }
  const jwks = KiloWebClientJwksSchema.safeParse(value);
  if (!jwks.success) {
    console.error(JSON.stringify({ event: 'uts.kilo_web.jwks_invalid' }));
    return { status: 'misconfigured' };
  }
  const keys = new Map<string, ClientKey>();
  for (const jwk of jwks.data.keys) {
    const thumbprint = await calculateJwkThumbprint({ kty: jwk.kty, crv: jwk.crv, x: jwk.x });
    if (jwk.kid !== `${KILO_WEB_KID_PREFIX}${thumbprint}`) {
      console.error(JSON.stringify({ event: 'uts.kilo_web.kid_mismatch', kid: jwk.kid }));
      return { status: 'misconfigured' };
    }
    const key = await importJWK(jwk, 'EdDSA');
    if (!(key instanceof CryptoKey)) return { status: 'misconfigured' };
    keys.set(jwk.kid, { key, jkt: new Uint8Array(Buffer.from(thumbprint, 'base64url')) });
  }
  return { status: 'ready', keys };
}

/** The `kilo-web` public keys of this Worker's `KILO_WEB_CLIENT_JWKS`. */
export async function webClientKeys(
  env: Pick<Env, 'KILO_WEB_CLIENT_JWKS'>
): Promise<WebClientKeys> {
  const raw = env.KILO_WEB_CLIENT_JWKS;
  if (raw === undefined || raw === '') return { status: 'unconfigured' };
  if (parsedClient !== null && parsedClient.raw === raw) return parsedClient.keys;
  // Only resolved plain data is shared across requests, never a promise: concurrent cold
  // requests each parse on their own and publish their result when it settles, and a parse
  // that throws (a failed import) is never cached. A result for a value a newer request has
  // already replaced does not overwrite the newer cache entry.
  const previous = parsedClient;
  const keys = await parseKeys(raw);
  if (parsedClient === previous || parsedClient?.raw === raw) parsedClient = { raw, keys };
  return keys;
}

/** A verified JWT's single-use id: the statement records `jti` under `jkt` until `expiresAt`. */
export type JtiUse = { jkt: Uint8Array; jti: string; expiresAt: Date };

const HeaderSchema = z.strictObject({
  alg: z.literal('EdDSA'),
  kid: z.string().min(1).max(128),
  typ: z.string().optional(),
});

/**
 * The `typ` a client assertion may carry: none, `JWT`, or the explicit type
 * `client-authentication+jwt` (RFC 7523 as updated by RFC 10070 section 4). Any other `typ`, such
 * as a recovery request's, is refused, so one kind of `kilo-web` JWT never passes as another.
 */
const CLIENT_ASSERTION_TYPS: ReadonlySet<string | undefined> = new Set([
  undefined,
  'JWT',
  'client-authentication+jwt',
]);

/** The one `typ` a browser recovery request carries. */
const RECOVERY_REQUEST_TYPS: ReadonlySet<string | undefined> = new Set([
  KILO_WEB_RECOVERY_REQUEST_TYP,
]);

/** A `jti` the statement can store: 16 to 128 URL-safe characters. */
const JtiSchema = z.string().regex(/^[A-Za-z0-9._~-]{16,128}$/);
const Seconds = z.number().int().positive();

/**
 * The claims of a client assertion, built once for the isolate instead of once per call. The
 * audience is checked in plain code against the issuer and endpoint URL every caller passes.
 */
const ClientAssertionClaimsSchema = z.looseObject({
  iss: z.literal(KILO_WEB_CLIENT_ID),
  sub: z.literal(KILO_WEB_CLIENT_ID),
  aud: z.union([z.string().min(1), z.array(z.string().min(1)).length(1)]),
  iat: Seconds,
  exp: Seconds,
  jti: JtiSchema,
  recovery: BrowserRecoveryBindingSchema.optional(),
});

type Verified = { claims: unknown; use: { jkt: Uint8Array; exp: number } };

/**
 * Verifies `jwt`'s signature, `iss`, `exp` and `nbf` under one of `keys` with a `typ` in `typs`
 * (`undefined`: absent). The caller checks the other claims. Null for any failure.
 */
async function verifyJwt(
  jwt: string,
  keys: ClientKeys,
  typs: ReadonlySet<string | undefined>,
  nowSeconds: number
): Promise<Verified | null> {
  let header;
  try {
    header = HeaderSchema.safeParse(decodeProtectedHeader(jwt));
  } catch {
    return null;
  }
  if (!header.success) return null;
  const key = keys.get(header.data.kid);
  if (!typs.has(header.data.typ) || key === undefined) return null;
  try {
    const { payload } = await jwtVerify(jwt, key.key, {
      algorithms: ['EdDSA'],
      issuer: KILO_WEB_CLIENT_ID,
      clockTolerance: CLIENT_ASSERTION_SKEW_SECONDS,
      currentDate: new Date(nowSeconds * 1000),
    });
    const exp = Seconds.safeParse(payload.exp);
    if (!exp.success) return null;
    return { claims: payload, use: { jkt: key.jkt, exp: exp.data } };
  } catch {
    return null;
  }
}

/** The time checks every `kilo-web` JWT passes: issued, not yet past, and short enough. */
function lifetimeOk(iat: number, exp: number, maxLifetime: number, nowSeconds: number): boolean {
  return (
    exp > iat &&
    exp - iat <= maxLifetime &&
    iat <= nowSeconds + CLIENT_ASSERTION_SKEW_SECONDS &&
    exp + CLIENT_ASSERTION_SKEW_SECONDS > nowSeconds
  );
}

/** A row stays until no clock accepts the JWT again. */
function jtiUse(verified: Verified, jti: string): JtiUse {
  return {
    jkt: verified.use.jkt,
    jti,
    expiresAt: new Date((verified.use.exp + CLIENT_ASSERTION_SKEW_SECONDS) * 1000),
  };
}

/**
 * The outcome of a request's client authentication: `absent` when it sends no assertion (the
 * caller then serves it as another client), `refused` with the 401 `invalid_client` reason,
 * `unavailable` when `kilo-web` is not configured here (503), or the assertion's single-use id.
 */
export type ClientAuthentication =
  | { status: 'absent' }
  | { status: 'refused' }
  | { status: 'unavailable' }
  | { status: 'authenticated'; assertion: JtiUse; recovery?: BrowserRecoveryBinding };

/**
 * The audiences a client assertion may name: the issuer identifier (RFC 7523 as updated by RFC
 * 10070) or, during the Expand step, the exact URL of the endpoint called.
 */
export type AssertionAudiences = { issuer: string; endpointUrl: string };

/** One audience value, as a string or a one-element array, equal to one accepted audience. */
function audienceOk(aud: string | string[], audiences: AssertionAudiences): boolean {
  const value = Array.isArray(aud) ? (aud.length === 1 ? aud[0] : undefined) : aud;
  return value === audiences.issuer || value === audiences.endpointUrl;
}

/**
 * Checks a request's `kilo-web` client assertion for `audiences`. A `client_id`, when sent, must
 * be `kilo-web` (RFC 7523 section 3). A repeated or partial assertion is refused.
 */
export async function authenticateWebClient(
  params: Params,
  keys: WebClientKeys,
  audiences: AssertionAudiences,
  nowSeconds: number
): Promise<ClientAuthentication> {
  const type = params.one('client_assertion_type');
  const assertion = params.one('client_assertion');
  if (type.status === 'absent' && assertion.status === 'absent') return { status: 'absent' };
  if (keys.status !== 'ready') return { status: 'unavailable' };
  const clientId = params.one('client_id');
  if (
    type.status !== 'present' ||
    type.value !== UTS_CLIENT_ASSERTION_TYPE ||
    assertion.status !== 'present' ||
    clientId.status === 'repeated' ||
    (clientId.status === 'present' && clientId.value !== KILO_WEB_CLIENT_ID)
  ) {
    return { status: 'refused' };
  }
  const verified = await verifyJwt(assertion.value, keys.keys, CLIENT_ASSERTION_TYPS, nowSeconds);
  if (verified === null) return { status: 'refused' };
  const claims = ClientAssertionClaimsSchema.safeParse(verified.claims);
  if (
    !claims.success ||
    !audienceOk(claims.data.aud, audiences) ||
    !lifetimeOk(
      claims.data.iat,
      claims.data.exp,
      KILO_WEB_ASSERTION_MAX_LIFETIME_SECONDS,
      nowSeconds
    )
  ) {
    return { status: 'refused' };
  }
  return {
    status: 'authenticated',
    assertion: jtiUse(verified, claims.data.jti),
    ...(claims.data.recovery === undefined ? {} : { recovery: claims.data.recovery }),
  };
}

export async function authenticateBrowserSessionCall(
  params: Params,
  keys: WebClientKeys,
  audiences: AssertionAudiences,
  nowMs: number,
  windows: HandleWindows
): Promise<Response | { handleHash: Uint8Array; assertion: JtiUse }> {
  const auth = await authenticateWebClient(params, keys, audiences, Math.floor(nowMs / 1000));
  if (auth.status === 'unavailable') return webClientUnavailable();
  if (auth.status !== 'authenticated') return invalidClient();
  const handleParam = params.one('session_handle');
  const handle =
    handleParam.status === 'present' ? SessionHandleSchema.safeParse(handleParam.value) : null;
  if (handle === null || !handle.success) {
    return oauthError('invalid_request', 400, 'session_handle is required once');
  }
  const handleHash = await sha256(handle.data);
  const retryAfter = handleRetryAfter(
    windows,
    Buffer.from(handleHash).toString('base64url'),
    nowMs
  );
  if (retryAfter !== null) return slowDown(retryAfter);
  return { handleHash, assertion: auth.assertion };
}

/** A request object may be reused to resume its page, but cannot authenticate a token call. */
export async function verifyBrowserRecoveryRequest(
  request: string,
  keys: ClientKeys,
  authorizationUrl: string,
  nowMs: number
) {
  if (request.length > 1536) return null;
  const verified = await verifyJwt(request, keys, RECOVERY_REQUEST_TYPS, Math.floor(nowMs / 1000));
  if (verified === null) return null;
  const claims = z
    .strictObject({
      iss: z.literal(KILO_WEB_CLIENT_ID),
      sub: z.literal(KILO_WEB_CLIENT_ID),
      aud: z.literal(authorizationUrl),
      iat: Seconds,
      exp: Seconds,
      state: BrowserRecoveryBindingSchema.shape.state,
      code_challenge: CodeChallengeSchema,
      fresh_after: z.int().positive(),
    })
    .safeParse(verified.claims);
  if (!claims.success) return null;
  const { iat, exp, state, code_challenge, fresh_after } = claims.data;
  if (
    iat !== Math.floor(fresh_after / 1000) ||
    exp !== iat + UTS_BROWSER_REAUTH_MAX_AGE_SECONDS ||
    fresh_after <= nowMs - UTS_BROWSER_REAUTH_MAX_AGE_SECONDS * 1000 ||
    fresh_after > nowMs + CLIENT_ASSERTION_SKEW_SECONDS * 1000
  )
    return null;
  return { state, codeChallenge: code_challenge, freshAfterMs: fresh_after };
}

/** Store a binding to the entire request in the code's PKCE slot. A raw S256 exchange cannot
 * redeem it, and a different signed request cannot supply a different fence for this code. */
export async function browserRecoveryCodeChallenge(request: string) {
  return encodeBase64Url(await sha256(`kilo-web-recovery-code:v1\0${request}`));
}
