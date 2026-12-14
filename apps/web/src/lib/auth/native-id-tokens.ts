import 'server-only';
import { createHash } from 'node:crypto';
import type jwt from 'jsonwebtoken';
import { OAuth2Client, type Certificates } from 'google-auth-library';
import { verifyAppleJwtWithJwks } from '@/lib/auth/apple-jwks';
import {
  APPLE_APP_BUNDLE_ID,
  GOOGLE_CLIENT_ID,
  GOOGLE_IOS_CLIENT_ID,
} from '@kilocode/web-shared/lib/config.server';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isReleaseToggleEnabled } from '@kilocode/web-shared/lib/posthog-feature-flags';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { captureMessage } from '@sentry/nextjs';

/** Thrown when a native (mobile) ID token fails verification — maps to 401 INVALID_TOKEN. */
export class NativeIdTokenError extends Error {}

/** Thrown when the single-use record cannot be written — maps to 503, retryable. */
export class NonceStoreUnavailableError extends Error {}

/**
 * Seconds past `exp` a verifier's clock skew can still accept a token. The
 * single-use record must outlive that whole acceptance window, or a token
 * replayed inside the skew finds no record.
 */
const TOKEN_CLOCK_SKEW_SECONDS = 300;

// Upper bound for the single-use record: the longest Apple ID-token lifetime,
// plus the acceptance skew after it.
const NONCE_TTL_CAP_SECONDS = 10 * 60 + TOKEN_CLOCK_SKEW_SECONDS;
const APPLE_TOKEN_LIFETIME_SECONDS = 10 * 60;

/**
 * End instant for the transition window: the nonce requirement applies from
 * this instant onward. Before it, the deployment can enable a runtime toggle
 * (below) to keep accepting earlier request shapes. Unset (or passed) ⇒ the
 * requirement applies unconditionally. Read per call so a deployment can
 * change it without a redeploy.
 */
function relaxedPathEnd(): Date | null {
  const raw = getEnvVariable('NATIVE_APPLE_NONCE_REQUIRED_SINCE');
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Deployment switch for the transition window: while enabled and before the
 * end instant, the nonce requirement is deferred. It reads as false whenever
 * the check cannot complete, so the requirement stays active by default.
 */
const RELAXED_NONCE_PATH_TOGGLE = 'native-apple-signin-nonce-relaxed-path';

async function relaxedNoncePathAllowed(): Promise<boolean> {
  const end = relaxedPathEnd();
  if (!end || end <= new Date()) return false;
  // Local verification runs without PostHog credentials opt in explicitly;
  // the toggle still governs every other environment.
  if (
    process.env.NODE_ENV === 'development' &&
    process.env.VERCEL_ENV === undefined &&
    getEnvVariable('NATIVE_APPLE_NONCE_TRANSITION_LOCAL') === 'true'
  ) {
    return true;
  }
  try {
    return await isReleaseToggleEnabled(RELAXED_NONCE_PATH_TOGGLE);
  } catch {
    return false;
  }
}

/** Returns true when the error carries an HTTP response from Google's servers,
 *  as opposed to a network or infrastructure failure. */
function hasResponse(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'response' in error &&
    (error as { response: unknown }).response !== undefined
  );
}

export type VerifiedAppleIdToken = { sub: string; email: string };

/**
 * Lifetime of a single-use acceptance record: as long as the identity token it
 * binds, clamped to [1, capSeconds]. Both providers share this rule.
 */
function recordTtlSeconds(exp: number | undefined, capSeconds: number): number {
  if (typeof exp !== 'number') return capSeconds;
  // Round up and add the acceptance skew: the marker must outlive the last
  // instant a verifier can accept the token, never expire before it. The cap
  // still bounds the record for tokens whose stated lifetime exceeds policy.
  const remaining = Math.ceil(exp - Date.now() / 1000) + TOKEN_CLOCK_SKEW_SECONDS;
  return Math.max(1, Math.min(remaining, capSeconds));
}

/**
 * Refuses a token whose own lifetime outruns the single-use record that can
 * bind it (or that is already expired): such a token could be replayed after
 * its record lapses, so it is not accepted at all.
 */
function assertTokenLifetimeBounded(
  payload: { exp?: number; iat?: number },
  lifetimeSeconds: number,
  provider: string
): void {
  if (typeof payload.exp === 'number' && payload.exp <= Math.floor(Date.now() / 1000)) {
    throw new NativeIdTokenError(`${provider} ID token expired`);
  }
  if (
    typeof payload.exp === 'number' &&
    typeof payload.iat === 'number' &&
    payload.exp - payload.iat > lifetimeSeconds + TOKEN_CLOCK_SKEW_SECONDS
  ) {
    throw new NativeIdTokenError(`${provider} ID token lifetime exceeds the accepted bound`);
  }
}

/**
 * The signing input of a compact JWT: everything before the signature
 * segment. A record keyed on the whole token string can be evaded by
 * re-encoding the signature segment's unused trailing bits — the decoded
 * signature (and so the verification) is identical while the string differs.
 * The signing input cannot be re-encoded without invalidating the signature.
 */
function signingInputOf(idToken: string): string {
  const lastDot = idToken.lastIndexOf('.');
  return lastDot > 0 ? idToken.slice(0, lastDot) : idToken;
}

function tokenRecordDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Consume the single-use records of one token so it is accepted exactly
 * once: every key is written in one transaction, and any key already present
 * refuses. A store write that cannot complete refuses the request with the
 * retryable error, so the acceptance rule never depends on the store being
 * reachable.
 */
async function recordSingleUseKeys(params: {
  recordKeys: readonly string[];
  ttlSeconds: number;
  storeUnavailableMessage: string;
  alreadyUsedMessage: string;
}): Promise<void> {
  let results: Array<string | null> = [];
  try {
    const redis = await getRedisClient();
    if (params.recordKeys.length === 1) {
      const only = params.recordKeys[0];
      if (only !== undefined) {
        results = [await redis.set(only, '1', { nx: true, ex: params.ttlSeconds })];
      }
    } else {
      const multi = redis.multi();
      for (const key of params.recordKeys) multi.set(key, '1', { nx: true, ex: params.ttlSeconds });
      results = (await multi.exec<Array<string | null>>()) ?? [];
    }
  } catch {
    throw new NonceStoreUnavailableError(params.storeUnavailableMessage);
  }
  if (results.length !== params.recordKeys.length || results.some(result => result !== 'OK')) {
    throw new NativeIdTokenError(params.alreadyUsedMessage);
  }
}

/** The claims every native Apple path requires from a verified identity token. */
function appleIdentityFromPayload(payload: jwt.JwtPayload): VerifiedAppleIdToken {
  if (typeof payload.email !== 'string' || !payload.email) {
    throw new NativeIdTokenError('Apple ID token missing email');
  }
  if (payload.email_verified !== true && payload.email_verified !== 'true') {
    throw new NativeIdTokenError('Apple email not verified');
  }
  if (typeof payload.sub !== 'string' || !payload.sub) {
    throw new NativeIdTokenError('Apple ID token missing sub');
  }
  return { sub: payload.sub, email: payload.email };
}

/** Key of the single-use record for one identity token. */
function appleTokenRecordKey(idToken: string): string {
  return `auth:apple-signin-token:${tokenRecordDigest(signingInputOf(idToken))}`;
}

/** The pre-transition record key, over the whole token string. */
function legacyAppleTokenRecordKey(idToken: string): string {
  return `auth:apple-signin-token:${tokenRecordDigest(idToken)}`;
}

async function recordSingleUseAppleToken(idToken: string, exp: number | undefined): Promise<void> {
  // During the transition both keys are written: a token accepted just
  // before the key changed is still refused on replay, and a re-encoded
  // signature finds the signing-input record either way. A token string
  // without segments keys identically under both, so it writes once.
  await recordSingleUseKeys({
    recordKeys: [...new Set([legacyAppleTokenRecordKey(idToken), appleTokenRecordKey(idToken)])],
    ttlSeconds: recordTtlSeconds(exp, NONCE_TTL_CAP_SECONDS),
    storeUnavailableMessage: 'Apple token record unavailable',
    alreadyUsedMessage: 'Apple ID token already used',
  });
}

/**
 * Consume both acceptance records of one nonce-bound sign-in in a single
 * transaction, so a store fault commits neither of them: the caller can retry
 * the same request instead of finding one record already spent. Each record
 * keeps its own key, value and lifetime.
 */
async function recordSingleUseAppleNonceAcceptance(
  nonceDigest: string,
  idToken: string,
  exp: number | undefined
): Promise<void> {
  const ex = recordTtlSeconds(exp, NONCE_TTL_CAP_SECONDS);
  // The legacy whole-token key rides along during the transition so a replay
  // of a just-accepted token is refused under either keying.
  const tokenKeys = [
    ...new Set([legacyAppleTokenRecordKey(idToken), appleTokenRecordKey(idToken)]),
  ];
  let results: Array<string | null> = [];
  try {
    const redis = await getRedisClient();
    const multi = redis
      .multi()
      .set(`auth:apple-signin-nonce:${nonceDigest}`, '1', { nx: true, ex });
    for (const key of tokenKeys) multi.set(key, '1', { nx: true, ex });
    results = (await multi.exec<Array<string | null>>()) ?? [];
  } catch {
    throw new NonceStoreUnavailableError('Apple sign-in records unavailable');
  }
  if (results[0] !== 'OK') {
    throw new NativeIdTokenError('Apple nonce already used');
  }
  if (results.length !== tokenKeys.length + 1 || results.slice(1).some(result => result !== 'OK')) {
    throw new NativeIdTokenError('Apple ID token already used');
  }
}

export type VerifiedGoogleIdToken = {
  sub: string;
  email: string;
  name?: string;
  picture?: string;
  hd?: string;
};

export async function verifyNativeAppleIdToken(
  idToken: string,
  nonce?: string
): Promise<VerifiedAppleIdToken> {
  // The Apple identity token's `aud` claim is the native app's bundle ID.  Use
  // the configured bundle ID and fall back to the shipped default so
  // deployments that have not set APPLE_APP_BUNDLE_ID keep accepting tokens
  // from the current release.
  const audience = APPLE_APP_BUNDLE_ID || 'com.kilocode.kiloapp';
  const payload = await verifyAppleJwtWithJwks(idToken, audience);
  assertTokenLifetimeBounded(payload, APPLE_TOKEN_LIFETIME_SECONDS, 'Apple');

  // The mobile client pre-computes the SHA-256 digest of the raw nonce and passes the
  // digest to AppleAuthentication.signInAsync.  Apple embeds the digest in the identity
  // token payload as-is (no second hash).  The server must compute SHA-256 of the raw
  // nonce the mobile client sent and compare against payload.nonce.
  //
  // Each digest is accepted once: the record below exists only for a digest that
  // is not yet present, and it expires with the token.
  if (nonce === undefined || nonce === '') {
    // Compatibility never discards a nonce the signed token actually
    // carries: only a genuinely nonce-less assertion may use the relaxed
    // path, and every nonce-bearing assertion requires proof of it.
    if (typeof payload.nonce === 'string' && payload.nonce !== '') {
      throw new NativeIdTokenError('Apple nonce missing');
    }
    if (!(await relaxedNoncePathAllowed())) {
      throw new NativeIdTokenError('Apple nonce missing');
    }
    captureMessage('native_apple_nonce_legacy_count: 1');
    const identity = appleIdentityFromPayload(payload);
    await recordSingleUseAppleToken(idToken, payload.exp);
    return identity;
  }

  const expectedNonce = createHash('sha256').update(nonce).digest('hex');
  if (payload.nonce !== expectedNonce) {
    throw new NativeIdTokenError('Apple nonce mismatch');
  }

  const identity = appleIdentityFromPayload(payload);
  // Both acceptance records commit together, so a store fault leaves neither
  // of them spent and the caller can retry the same request. The identity
  // token record is shared with the path that accepts a token without a nonce,
  // so one token signs in once whichever path accepted it first.
  await recordSingleUseAppleNonceAcceptance(expectedNonce, idToken, payload.exp);
  return identity;
}

// Lazily constructed so module import order doesn't matter for tests mocking OAuth2Client.
let googleClient: OAuth2Client | undefined;
function getGoogleClient(): OAuth2Client {
  googleClient ??= new OAuth2Client();
  return googleClient;
}

/** Issuers Google uses for ID tokens, shared by every native Google path. */
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

// Upper bound for the single-use record: the longest Google ID-token lifetime,
// plus the acceptance skew after it.
const GOOGLE_TOKEN_TTL_CAP_SECONDS = 60 * 60 + TOKEN_CLOCK_SKEW_SECONDS;
const GOOGLE_TOKEN_LIFETIME_SECONDS = 60 * 60;

async function recordSingleUseGoogleToken(
  idToken: string,
  expiresAt: number | undefined
): Promise<void> {
  // Both the legacy whole-token key and the signing-input key, atomically:
  // see recordSingleUseAppleToken.
  await recordSingleUseKeys({
    recordKeys: [
      ...new Set([
        `auth:google-signin-token:${tokenRecordDigest(idToken)}`,
        `auth:google-signin-token:${tokenRecordDigest(signingInputOf(idToken))}`,
      ]),
    ],
    ttlSeconds: recordTtlSeconds(expiresAt, GOOGLE_TOKEN_TTL_CAP_SECONDS),
    storeUnavailableMessage: 'Google token record unavailable',
    alreadyUsedMessage: 'Google ID token already used',
  });
}

type GoogleVerificationMessages = {
  /** Message for a token the JWT verification rejects. */
  verificationFailed: string;
  /** Message for a verified ticket that carries no payload. */
  invalidPayload: string;
};

/**
 * Verify a Google ID token against one audience and apply the acceptance rules
 * every native Google path shares: a payload with a verified email and both
 * `email` and `sub`, mapped onto VerifiedGoogleIdToken.
 *
 * The certificate fetch stays outside the try so provider or network failures
 * propagate as server errors (5xx); only a rejected token becomes a
 * NativeIdTokenError (401). A caller that must not spend a single-use
 * credential before the certificates exist fetches them first and passes them
 * in as `certs`, so that one fetch is the only one for the request.
 */
async function verifyGoogleIdTokenWith(
  client: OAuth2Client,
  idToken: string,
  audience: string[],
  messages: GoogleVerificationMessages,
  certs?: Certificates
): Promise<VerifiedGoogleIdToken> {
  // Outside the try on purpose: a certificate/network fault must surface as a
  // server error (5xx), not as a rejected token (401).
  const signingCerts = certs ?? (await client.getFederatedSignonCertsAsync()).certs;
  let ticket;
  try {
    ticket = await client.verifySignedJwtWithCertsAsync(
      idToken,
      signingCerts,
      audience,
      GOOGLE_ISSUERS
    );
  } catch (error) {
    throw new NativeIdTokenError(messages.verificationFailed, { cause: error });
  }
  const payload = ticket.getPayload();

  if (!payload) {
    throw new NativeIdTokenError(messages.invalidPayload);
  }
  if (!payload.email_verified) {
    throw new NativeIdTokenError('Google email not verified');
  }
  if (!payload.email || !payload.sub) {
    throw new NativeIdTokenError('Google ID token missing email or sub');
  }
  assertTokenLifetimeBounded(payload, GOOGLE_TOKEN_LIFETIME_SECONDS, 'Google');

  // Both Google paths — the legacy `idToken` field and the ID token returned
  // by the server-auth-code exchange — run through here, so an assertion is
  // accepted for one sign-in whichever path delivered it.
  await recordSingleUseGoogleToken(idToken, payload.exp);

  return {
    sub: payload.sub,
    email: payload.email,
    name: payload.name,
    picture: payload.picture,
    hd: payload.hd,
  };
}

export async function verifyNativeGoogleIdToken(idToken: string): Promise<VerifiedGoogleIdToken> {
  const audience = [GOOGLE_CLIENT_ID, GOOGLE_IOS_CLIENT_ID].filter(Boolean);
  return verifyGoogleIdTokenWith(getGoogleClient(), idToken, audience, {
    verificationFailed: 'Google ID token verification failed',
    invalidPayload: 'Invalid Google ID token payload',
  });
}

/**
 * Exchanges a Google server authorization code for tokens, then verifies the
 * returned ID token.  Uses the web app client credentials because the mobile
 * app passes `GOOGLE_WEB_CLIENT_ID` as `webClientId`, which must equal the
 * server `GOOGLE_CLIENT_ID` — they are the same OAuth client.
 */
export async function exchangeNativeGoogleAuthCode(
  serverAuthCode: string
): Promise<VerifiedGoogleIdToken> {
  // Fetch the signing certificates BEFORE the code is redeemed, in parallel
  // with the client-secret read. The code is single-use: if a certificate
  // fetch happened after `getToken`, a transient signer/network fault would
  // arrive with the code already spent, and the client's retry would
  // re-submit a spent code and get a 401 instead of the retryable 5xx.
  // Fetched here, the same fault throws while the code is still unspent, and
  // the set fetched here is the set verification uses, so no fetch can follow
  // the redemption. The shared client keeps the set only for as long as the
  // certificate response allows, so treat this as one fetch per request, not
  // a cache the next request can rely on. Outcomes are evaluated in the
  // original order (secret fault, missing configuration, certificate fault),
  // so the error precedence is deterministic even though the reads overlap.
  const [secretResult, certsResult] = await Promise.allSettled([
    readServerSecret('GOOGLE_CLIENT_SECRET'),
    getGoogleClient().getFederatedSignonCertsAsync(),
  ] as const);

  if (secretResult.status === 'rejected') {
    throw secretResult.reason;
  }
  const clientSecret = secretResult.value;
  if (!GOOGLE_CLIENT_ID || !clientSecret) {
    throw new Error('GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET is not configured');
  }
  if (certsResult.status === 'rejected') {
    throw certsResult.reason;
  }
  const certs = certsResult.value.certs;

  const client = new OAuth2Client(GOOGLE_CLIENT_ID, clientSecret);

  let tokenResponse;
  try {
    tokenResponse = await client.getToken(serverAuthCode);
  } catch (error) {
    // A replayed or expired authorization code surfaces as an OAuth error from
    // Google with a response body.  Network or infrastructure failures have no
    // response — propagate those as server errors so the route returns 5xx.
    if (hasResponse(error)) {
      throw new NativeIdTokenError('Google authorization code exchange failed');
    }
    throw new Error('Google authorization code exchange unavailable');
  }

  const idToken = tokenResponse.tokens.id_token;
  if (!idToken) {
    throw new NativeIdTokenError('Google token response missing id_token');
  }

  return verifyGoogleIdTokenWith(
    client,
    idToken,
    [GOOGLE_CLIENT_ID],
    {
      verificationFailed: 'Google ID token verification failed after code exchange',
      invalidPayload: 'Invalid Google ID token payload from code exchange',
    },
    certs
  );
}
