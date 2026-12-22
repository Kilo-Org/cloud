import { Buffer } from 'node:buffer';
import { OIDC_BACKCHANNEL_LOGOUT_EVENT, UTS_LOGOUT_TOKEN_JWT_TYPE } from '@kilocode/uts-contracts';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import {
  decodeProtectedHeader,
  errors,
  importJWK,
  jwtVerify,
  type JWK,
  type ProtectedHeaderParameters,
} from 'jose';
import { z } from 'zod';
import { IdentityStoreError } from '../../db/client';
import { readBoundedText, readMediaBody } from '../../request-body';
import { jsonResponse } from '../../responses';
import type { FeedEntry } from '../../revocation/entries';
import type { FeedPublish } from '../../revocation/publish';
import { RETRY_AFTER_SECONDS } from '../../subjects/operations';
import { peekWindowRetryAfter, type Window, windowRetryAfter } from '../../windows';
import { anonymousWriter, requestNetwork } from '../network';

/**
 * OpenID Connect Back-Channel Logout 1.0 receiver for Sign in with ChatGPT (OpenAI) Account
 * Security Notifications (https://developers.openai.com/siwc/account-security-notification).
 *
 * OpenAI POSTs `Content-Type: application/x-www-form-urlencoded` with `logout_token=<JWT>` to this
 * public endpoint. The receiver verifies the Logout Token strictly against the configured OpenAI
 * JWKS, issuer, and client ID, deduplicates by `jti` atomically until `exp + 5s`, revokes matching
 * sessions (user logout when only `sub` is present; session logout when `sid` is present, never
 * widening an unknown `sid` to user logout), and publishes the revocation feed entries.
 */
export const OPENAI_BACKCHANNEL_LOGOUT_PATH = '/signin/oauth/openai/backchannel-logout';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TOKEN_BYTES = 64 * 1024;
const MAX_JWKS_BYTES = 1024 * 1024;
const JWKS_TIMEOUT_MS = 5_000;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000;
const USER_AGENT = 'kilo-uts';

/** OpenAI Account Security Notification clock skew and maximum token lifetime. */
export const LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS = 5;
export const LOGOUT_TOKEN_MAX_LIFETIME_SECONDS = 120;

const REFUSALS_PER_MINUTE = 30;
const MIN_RSA_MODULUS_BITS = 2048;
const MAX_CLAIM_LENGTH = 512;

export type OpenAiBackchannelLogoutConfig = {
  clientId: string;
  issuers: readonly string[];
  jwksUrl: string;
};

export type VerifiedLogoutToken = {
  issuer: string;
  clientId: string;
  jti: string;
  exp: number;
  sub?: string;
  sid?: string;
};

export type LogoutTokenVerification =
  | { ok: true; token: VerifiedLogoutToken }
  | { ok: false; kind: 'invalid'; reason: string }
  | { ok: false; kind: 'unavailable'; reason: 'jwks_unavailable' }
  | {
      ok: false;
      kind: 'unavailable';
      reason: 'jwks_refresh_cooldown';
      /** Seconds until an unknown `kid` can force the next refresh, 1 to 30. */
      retryAfterSeconds: number;
    };

export type BackchannelLogoutResult =
  | { outcome: 'replayed'; feedEntries: FeedEntry[] }
  | {
      outcome: 'applied';
      scope: 'user' | 'session';
      accounts: number;
      browserSessions: number;
      deviceGrants: number;
      feedEntries: FeedEntry[];
    };

export type BackchannelLogoutStore = {
  apply(token: VerifiedLogoutToken): Promise<BackchannelLogoutResult>;
  publish: FeedPublish;
};

export type BackchannelLogoutFetcher = (url: string, init: RequestInit) => Promise<Response>;

export type JwksLoadResult = {
  keys: readonly JWK[];
  /** True when the key set was freshly fetched during this call (not served from cooldown cache). */
  refreshed: boolean;
  /** Seconds left of the cooldown that suppressed a forced refresh. */
  retryAfterSeconds?: number;
};

export type BackchannelLogoutJwksLoader = (
  jwksUrl: string,
  forceRefresh: boolean
) => Promise<readonly JWK[] | JwksLoadResult>;

export type BackchannelLogoutDeps = {
  config: OpenAiBackchannelLogoutConfig;
  /** Null until the identity store is bound: valid tokens answer `503` so OpenAI retries. */
  store: BackchannelLogoutStore | null;
  /**
   * Per-isolate refusal windows (`REFUSALS_PER_MINUTE` per anonymized writer): every `400`, and the
   * `503` of an unknown `kid` inside the refresh cooldown, which an anonymous caller can force.
   */
  refusals: Map<string, Window>;
  jwks?: BackchannelLogoutJwksLoader;
  nowSeconds?: () => number;
};

export class JwksUnavailableError extends Error {
  override name = 'JwksUnavailableError';
}

const JwksResponseSchema = z.object({
  keys: z.array(z.record(z.string(), z.unknown())),
});

type CachedJwks = {
  keys: readonly JWK[];
  fetchedAt: number;
};

// Plain data only in module-level state (never Promises, which wedge in workerd if a request cancels).
const jwksCache = new Map<string, CachedJwks>();
const negativeCache = new Map<string, number>();
const lastForceRefreshAt = new Map<string, number>();

/** Clears the in-isolate JWKS cache; tests use it between independent runs. */
export function clearBackchannelJwksCache(): void {
  jwksCache.clear();
  negativeCache.clear();
  lastForceRefreshAt.clear();
}

function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\u0000');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decodeBase64UrlBytes(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || value.length === 0 || !BASE64URL.test(value)) return null;
  return new Uint8Array(Buffer.from(value, 'base64url'));
}

function rsaModulusBitLength(modulus: Uint8Array): number {
  let offset = 0;
  while (offset < modulus.length && modulus[offset] === 0) offset++;
  if (offset === modulus.length) return 0;
  const leadingByte = modulus[offset];
  const leadingBits = 32 - Math.clz32(leadingByte);
  return (modulus.length - offset - 1) * 8 + leadingBits;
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

function selectValidRsaSigningKey(keys: readonly JWK[], kid: string): JWK | 'missing' | 'invalid' {
  const matches = keys.filter(key => key.kid === kid);
  if (matches.length === 0) return 'missing';
  if (matches.length > 1) return 'invalid';
  const key = matches[0];
  if (
    key.kty !== 'RSA' ||
    (key.use !== undefined && key.use !== 'sig') ||
    (key.alg !== undefined && key.alg !== 'RS256') ||
    (key.key_ops !== undefined && (!Array.isArray(key.key_ops) || !key.key_ops.includes('verify')))
  ) {
    return 'invalid';
  }
  const n = decodeBase64UrlBytes(key.n);
  const e = decodeBase64UrlBytes(key.e);
  if (n === null || e === null) return 'invalid';
  if (rsaModulusBitLength(n) < MIN_RSA_MODULUS_BITS || !validRsaExponent(e)) return 'invalid';
  return key;
}

async function fetchJwksDocument(
  jwksUrl: string,
  fetcher: BackchannelLogoutFetcher
): Promise<readonly JWK[]> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      (input, init) =>
        fetcher(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          init ?? {}
        ),
      jwksUrl,
      {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
        },
      },
      JWKS_TIMEOUT_MS
    );
  } catch {
    throw new JwksUnavailableError('jwks_fetch_failed');
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => undefined);
    throw new JwksUnavailableError(`jwks_status_${response.status}`);
  }
  let text: string | null;
  try {
    text = await readBoundedText(response.body, MAX_JWKS_BYTES);
  } catch {
    throw new JwksUnavailableError('jwks_body_unreadable');
  }
  if (text === null) throw new JwksUnavailableError('jwks_too_large');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    throw new JwksUnavailableError('jwks_invalid_json');
  }
  const parsed = JwksResponseSchema.safeParse(parsedJson);
  if (!parsed.success) throw new JwksUnavailableError('jwks_invalid_shape');
  return parsed.data.keys as JWK[];
}

/**
 * Fetches and caches OpenAI's JWKS from the configured URL (never a token-supplied URL). Uses only
 * plain data in module state, applies a 30s negative cache on fetch failures to avoid outbound
 * fetch amplification, and tracks forced-refresh cooldowns separately from initial/TTL fetches so a
 * rotated key is never dropped as terminal `400`.
 */
export async function readConfiguredJwks(
  jwksUrl: string,
  forceRefresh: boolean,
  fetcher: BackchannelLogoutFetcher = fetch
): Promise<JwksLoadResult> {
  const now = Date.now();
  const cached = jwksCache.get(jwksUrl);
  if (!forceRefresh && cached !== undefined && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return { keys: cached.keys, refreshed: false };
  }
  // Before the cooldown: a failed forced refresh starts both, and it is an outage, not a refusal.
  const negativeUntil = negativeCache.get(jwksUrl);
  if (negativeUntil !== undefined && now < negativeUntil) {
    throw new JwksUnavailableError('jwks_negative_cache');
  }
  if (forceRefresh) {
    const lastForced = lastForceRefreshAt.get(jwksUrl);
    if (lastForced !== undefined && now - lastForced < JWKS_REFRESH_COOLDOWN_MS) {
      return {
        keys: cached?.keys ?? [],
        refreshed: false,
        retryAfterSeconds: Math.ceil((lastForced + JWKS_REFRESH_COOLDOWN_MS - now) / 1000),
      };
    }
    lastForceRefreshAt.set(jwksUrl, now);
  }
  try {
    const keys = await fetchJwksDocument(jwksUrl, fetcher);
    negativeCache.delete(jwksUrl);
    jwksCache.set(jwksUrl, { keys, fetchedAt: Date.now() });
    return { keys, refreshed: true };
  } catch (error) {
    negativeCache.set(jwksUrl, Date.now() + JWKS_NEGATIVE_CACHE_TTL_MS);
    throw error;
  }
}

function normalizeJwksResult(
  result: readonly JWK[] | JwksLoadResult,
  forceRefresh: boolean
): JwksLoadResult {
  if (Array.isArray(result)) return { keys: result, refreshed: forceRefresh };
  return result as JwksLoadResult;
}

/**
 * Verifies one OpenAI OIDC Back-Channel Logout Token against the fixed issuer, client ID, and
 * configured JWKS. Distinguishes JWKS fetch failures and cooldown-suppressed refreshes
 * (`unavailable` -> 503) from invalid tokens or unknown signing keys in a freshly fetched key set
 * (`invalid` -> 400). Only a `kid` missing from the cached key set forces a refresh: a signature
 * that fails under a known `kid` is a forgery, never a rotation.
 */
export async function verifyLogoutToken(
  rawToken: string,
  config: OpenAiBackchannelLogoutConfig,
  deps: {
    jwks?: BackchannelLogoutJwksLoader;
    nowSeconds?: () => number;
  } = {}
): Promise<LogoutTokenVerification> {
  if (Buffer.byteLength(rawToken, 'utf8') > MAX_TOKEN_BYTES) {
    return { ok: false, kind: 'invalid', reason: 'token_too_large' };
  }
  let header: ProtectedHeaderParameters;
  try {
    header = decodeProtectedHeader(rawToken);
  } catch {
    return { ok: false, kind: 'invalid', reason: 'invalid_header' };
  }
  if (
    header.alg !== 'RS256' ||
    header.typ !== UTS_LOGOUT_TOKEN_JWT_TYPE ||
    !nonemptyString(header.kid)
  ) {
    return { ok: false, kind: 'invalid', reason: 'invalid_header' };
  }
  const kid = header.kid;
  const loadJwks = deps.jwks ?? ((url, force) => readConfiguredJwks(url, force));
  const now = deps.nowSeconds?.() ?? Date.now() / 1000;

  const verifyWithKeys = async (
    keys: readonly JWK[]
  ): Promise<
    | { status: 'verified'; payload: Record<string, unknown> }
    | { status: 'unknown_kid'; reason: 'unknown_kid' }
    | { status: 'invalid'; reason: string }
  > => {
    const selected = selectValidRsaSigningKey(keys, kid);
    if (selected === 'missing') return { status: 'unknown_kid', reason: 'unknown_kid' };
    if (selected === 'invalid') return { status: 'invalid', reason: 'invalid_signing_key' };
    let publicKey: CryptoKey | Uint8Array;
    try {
      const imported = await importJWK(selected, 'RS256');
      if (imported instanceof Uint8Array) {
        return { status: 'invalid', reason: 'invalid_signing_key' };
      }
      publicKey = imported;
    } catch {
      return { status: 'invalid', reason: 'invalid_signing_key' };
    }
    try {
      const { payload } = await jwtVerify(rawToken, publicKey, {
        algorithms: ['RS256'],
        issuer: [...config.issuers],
        audience: config.clientId,
        typ: UTS_LOGOUT_TOKEN_JWT_TYPE,
        clockTolerance: LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS,
        currentDate: new Date(now * 1000),
      });
      return { status: 'verified', payload };
    } catch (error) {
      if (error instanceof errors.JWSSignatureVerificationFailed) {
        return { status: 'invalid', reason: 'signature_invalid' };
      }
      return { status: 'invalid', reason: 'jwt_verify_failed' };
    }
  };

  let loaded: JwksLoadResult;
  try {
    loaded = normalizeJwksResult(await loadJwks(config.jwksUrl, false), false);
  } catch {
    return { ok: false, kind: 'unavailable', reason: 'jwks_unavailable' };
  }
  let attempt = await verifyWithKeys(loaded.keys);
  if (attempt.status === 'unknown_kid' && !loaded.refreshed) {
    try {
      loaded = normalizeJwksResult(await loadJwks(config.jwksUrl, true), true);
    } catch {
      return { ok: false, kind: 'unavailable', reason: 'jwks_unavailable' };
    }
    if (!loaded.refreshed) {
      // Forced refresh was suppressed by cooldown; answer 503 so OpenAI retries after cooldown
      // instead of permanently dropping a rotated-key notification with 400.
      const cooldownSeconds = JWKS_REFRESH_COOLDOWN_MS / 1000;
      const left = loaded.retryAfterSeconds ?? cooldownSeconds;
      return {
        ok: false,
        kind: 'unavailable',
        reason: 'jwks_refresh_cooldown',
        retryAfterSeconds: Math.min(Math.max(left, 1), cooldownSeconds),
      };
    }
    attempt = await verifyWithKeys(loaded.keys);
  }
  if (attempt.status !== 'verified') {
    return { ok: false, kind: 'invalid', reason: attempt.reason };
  }

  const payload = attempt.payload;
  const iss = payload.iss;
  const aud = payload.aud;
  const iat = payload.iat;
  const exp = payload.exp;
  const jti = payload.jti;
  const events = payload.events;

  const audMatches =
    typeof aud === 'string'
      ? aud === config.clientId
      : Array.isArray(aud) && aud.length > 0 && aud.some(entry => entry === config.clientId);

  const hasNbf = Object.hasOwn(payload, 'nbf');
  const nbf = payload.nbf;
  const nbfValid =
    !hasNbf ||
    (typeof nbf === 'number' &&
      Number.isFinite(nbf) &&
      nbf <= now + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS);

  const hasSub = Object.hasOwn(payload, 'sub');
  const hasSid = Object.hasOwn(payload, 'sid');
  const sub = payload.sub;
  const sid = payload.sid;

  if (
    typeof iss !== 'string' ||
    !config.issuers.includes(iss) ||
    !audMatches ||
    typeof iat !== 'number' ||
    !Number.isFinite(iat) ||
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    iat > now + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS ||
    iat < now - LOGOUT_TOKEN_MAX_LIFETIME_SECONDS - LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS ||
    exp <= iat ||
    exp > iat + LOGOUT_TOKEN_MAX_LIFETIME_SECONDS ||
    exp <= now - LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS ||
    !nbfValid ||
    !nonemptyString(jti) ||
    jti.length > MAX_CLAIM_LENGTH ||
    Object.hasOwn(payload, 'nonce') ||
    (!hasSub && !hasSid) ||
    (hasSub && (!nonemptyString(sub) || sub.length > MAX_CLAIM_LENGTH)) ||
    (hasSid && (!nonemptyString(sid) || sid.length > MAX_CLAIM_LENGTH)) ||
    !isPlainObject(events) ||
    !Object.hasOwn(events, OIDC_BACKCHANNEL_LOGOUT_EVENT)
  ) {
    return { ok: false, kind: 'invalid', reason: 'invalid_claims' };
  }

  const event = events[OIDC_BACKCHANNEL_LOGOUT_EVENT];
  if (!isPlainObject(event) || Object.keys(event).length !== 0) {
    return { ok: false, kind: 'invalid', reason: 'invalid_event' };
  }

  const verifiedSub = hasSub && nonemptyString(sub) ? sub : undefined;
  const verifiedSid = hasSid && nonemptyString(sid) ? sid : undefined;

  return {
    ok: true,
    token: {
      issuer: iss,
      clientId: config.clientId,
      jti,
      exp,
      ...(verifiedSub !== undefined ? { sub: verifiedSub } : {}),
      ...(verifiedSid !== undefined ? { sid: verifiedSid } : {}),
    },
  };
}

function log(fields: Record<string, unknown>): void {
  console.info(JSON.stringify({ event: 'uts.backchannel_logout', ...fields }));
}

function invalidRequest(): Response {
  return jsonResponse({ error: 'invalid_request' }, 400);
}

function unavailable(retryAfterSeconds: number = RETRY_AFTER_SECONDS): Response {
  return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
    'Retry-After': String(retryAfterSeconds),
  });
}

function okResponse(): Response {
  return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * `POST /signin/oauth/openai/backchannel-logout`: OIDC Back-Channel Logout 1.0 receiver for
 * OpenAI Sign in with ChatGPT Account Security Notifications.
 */
export async function handleOpenAiBackchannelLogout(
  request: Request,
  deps: BackchannelLogoutDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const writer = anonymousWriter(requestNetwork(request).clientIp) ?? 'unknown';
  const retryAfter = peekWindowRetryAfter(deps.refusals, REFUSALS_PER_MINUTE, writer, Date.now());
  if (retryAfter !== null) {
    return jsonResponse({ error: 'rate_limited' }, 429, { 'Retry-After': String(retryAfter) });
  }
  const chargeRefusal = () => {
    windowRetryAfter(deps.refusals, REFUSALS_PER_MINUTE, writer, Date.now());
  };
  const response = await receiveLogoutToken(request, deps, chargeRefusal);
  if (response.status === 400) chargeRefusal();
  return response;
}

async function receiveLogoutToken(
  request: Request,
  deps: BackchannelLogoutDeps,
  chargeRefusal: () => void
): Promise<Response> {
  const body = await readMediaBody(request, 'form', MAX_BODY_BYTES);
  if (body.status !== 'ok') {
    log({ outcome: 'rejected', reason: body.status });
    return invalidRequest();
  }
  const params = new URLSearchParams(body.text);
  const tokens = params.getAll('logout_token');
  if (tokens.length !== 1 || !nonemptyString(tokens[0])) {
    log({ outcome: 'rejected', reason: 'missing_or_multiple_logout_token' });
    return invalidRequest();
  }
  const rawToken = tokens[0].trim();
  const verification = await verifyLogoutToken(rawToken, deps.config, {
    jwks: deps.jwks,
    nowSeconds: deps.nowSeconds,
  });
  if (!verification.ok) {
    if (verification.kind === 'unavailable') {
      // The reason is the outcome, so a forged `kid` never reads as a JWKS outage.
      log({ outcome: verification.reason });
      if (verification.reason === 'jwks_unavailable') return unavailable();
      chargeRefusal();
      return unavailable(verification.retryAfterSeconds);
    }
    log({ outcome: 'rejected', reason: verification.reason });
    return invalidRequest();
  }

  const store = deps.store;
  if (store === null) {
    log({ outcome: 'store_unprovisioned' });
    return unavailable();
  }

  let applied: BackchannelLogoutResult;
  try {
    applied = await store.apply(verification.token);
  } catch (error) {
    if (!(error instanceof IdentityStoreError)) throw error;
    console.error(
      JSON.stringify({
        event: 'uts.backchannel_logout.store_failed',
        failure: error.failure,
        sqlState: error.sqlState,
      })
    );
    if (error.failure === 'permanent') {
      return jsonResponse({ error: 'internal_error' }, 500);
    }
    return unavailable();
  }

  if (
    applied.feedEntries.length > 0 &&
    (await store.publish(applied.feedEntries)) === 'unpublished'
  ) {
    log({ outcome: 'feed_unavailable', result: applied.outcome });
    return unavailable();
  }

  if (applied.outcome === 'replayed') {
    log({ outcome: 'replayed' });
    return okResponse();
  }

  log({
    outcome: 'applied',
    scope: applied.scope,
    accounts: applied.accounts,
    browserSessions: applied.browserSessions,
    deviceGrants: applied.deviceGrants,
  });
  return okResponse();
}
