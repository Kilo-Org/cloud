import 'server-only';
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto';
import { z } from 'zod';
import { isLoopbackHostname } from '../loopback-host';
import { cookieValues } from './browser-session-config';

/**
 * Device Bound Session Credentials (W3C DBSC, https://w3c.github.io/webappsec-dbsc/) for the
 * `kilo-web` browser session, as a progressive enhancement. A DBSC browser binds a hardware key
 * to the signed-in session and keeps a short-lived `kilo-web-dbsc` cookie alive by proving that
 * key every few minutes. The long-lived session cookie still authenticates every request, so a
 * browser without DBSC, a busy TPM or a failed refresh never signs anyone out.
 *
 * The binding is stateless: the DBSC session identifier seals the public key and the UTS
 * generation. Each seal, challenge and cookie uses a separate key derived from the server secret.
 *
 * Wire contract (Chrome `net/device_bound_sessions`): the browser sends `Secure-Session-Response`
 * (a compact JWS: header `typ: "dbsc+jwt"`, `alg`, and `jwk` on registration only; payload `jti`
 * = the challenge, and `aud` = the endpoint URL when Chrome includes it) and, on refresh,
 * `Sec-Secure-Session-Id`. Both are read as a bare value or as a quoted structured-field string.
 */

export const DBSC_REGISTRATION_HEADER = 'Secure-Session-Registration';
export const DBSC_CHALLENGE_HEADER = 'Secure-Session-Challenge';
export const DBSC_RESPONSE_HEADER = 'Secure-Session-Response';
export const DBSC_SESSION_ID_HEADER = 'Sec-Secure-Session-Id';

export const DBSC_REGISTER_PATH = '/api/auth/uts/dbsc/register';
export const DBSC_REFRESH_PATH = '/api/auth/uts/dbsc/refresh';

/** A challenge is good for two minutes; a refresh signs a fresh one. */
export const DBSC_CHALLENGE_TTL_SECONDS = 120;
/** The bound cookie lives ten minutes; the browser refreshes it before it lapses. */
export const DBSC_COOKIE_MAX_AGE_SECONDS = 600;

const ALGORITHMS = ['ES256', 'RS256'] as const;
export type DbscAlgorithm = (typeof ALGORITHMS)[number];

export const DBSC_PENDING_COOKIE = '__Host-kilo-web-dbsc-pending';
const PENDING_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict';
const COOKIE_NAME = '__Host-kilo-web-dbsc';
const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const MAX_PROOF_LENGTH = 8192;
const MIN_RSA_BITS = 2048;
const MAX_RSA_BITS = 4096;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAC = '[A-Za-z0-9_-]{43}';
const CHALLENGE = new RegExp(`^(\\d{1,12})\\.([A-Za-z0-9_-]{22})\\.(${MAC})$`);
const BOUND_COOKIE = new RegExp(`^(\\d{1,12})\\.(${MAC})$`);
const SEALED_SESSION = /^([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{100,1300})$/;
const SESSION_BODY = /^([0-9a-f-]{36})\.(ES256|RS256)\.([A-Za-z0-9_-]{100,800})$/;

/** DBSC applies only to HTTPS origins and to loopback development. */
export function dbscOriginSupported(appOrigin: string): boolean {
  const url = new URL(appOrigin);
  return (
    url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHostname(url.hostname))
  );
}

function dbscKey(secret: string, purpose: 'challenge' | 'seal' | 'cookie'): Buffer {
  return createHmac('sha256', secret).update(`kilo-web:dbsc:${purpose}:v1`).digest();
}

function mac(secret: string, purpose: 'challenge' | 'cookie', parts: readonly string[]): string {
  return createHmac('sha256', dbscKey(secret, purpose))
    .update(JSON.stringify(parts))
    .digest('base64url');
}

function sameMac(received: string, expected: string): boolean {
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** What a challenge is good for: one endpoint URL and one subject (account or DBSC session). */
export type DbscChallengeScope = { audience: string; binding: string };

/** A registration challenge names the exact UTS browser generation the sign-in published. */
export function dbscRegistrationScope(appOrigin: string, generation: string): DbscChallengeScope {
  return { audience: `${appOrigin}${DBSC_REGISTER_PATH}`, binding: generation };
}

/** A refresh challenge names the DBSC session it was issued to. */
export function dbscRefreshScope(appOrigin: string, sessionIdentifier: string): DbscChallengeScope {
  return { audience: `${appOrigin}${DBSC_REFRESH_PATH}`, binding: sessionIdentifier };
}

/** `<expiry seconds>.<nonce>.<MAC>`: base64url and dots only, so it is a valid sf-string. */
export function mintDbscChallenge(
  secret: string,
  scope: DbscChallengeScope,
  now: number = Date.now()
): string {
  const expires = String(Math.floor(now / 1000) + DBSC_CHALLENGE_TTL_SECONDS);
  const nonce = randomBytes(16).toString('base64url');
  const tag = mac(secret, 'challenge', [scope.audience, scope.binding, expires, nonce]);
  return `${expires}.${nonce}.${tag}`;
}

export function verifyDbscChallenge(
  secret: string,
  challenge: string,
  scope: DbscChallengeScope,
  now: number = Date.now()
): boolean {
  const match = CHALLENGE.exec(challenge);
  if (match === null) return false;
  const [, expires, nonce, received] = match;
  if (Number(expires) * 1000 <= now) return false;
  return sameMac(
    received,
    mac(secret, 'challenge', [scope.audience, scope.binding, expires, nonce])
  );
}

/** Carry only the sign-in's short-lived, generation-bound challenge to the first-party check. */
export function dbscRegistrationCookie(secret: string, origin: string, generation: string): string {
  const challenge = mintDbscChallenge(secret, dbscRegistrationScope(origin, generation));
  return `${DBSC_PENDING_COOKIE}=${challenge}; Max-Age=${DBSC_CHALLENGE_TTL_SECONDS}; ${PENDING_ATTRIBUTES}`;
}

/** `(ES256 RS256);path="…";challenge="…"`: the header the session response carries. */
export function dbscRegistrationHeader(challenge: string): string {
  return `(${ALGORITHMS.join(' ')});path="${DBSC_REGISTER_PATH}";challenge="${challenge}"`;
}

/**
 * Never turn an ordinary session read into permission to bind a new device key. Only the
 * callback can start registration, and the bound cookie stops further offers for that sign-in.
 */
export function pendingDbscRegistration(
  secret: string,
  origin: string,
  generation: string,
  cookieHeader: string,
  now = Date.now()
): string | null {
  const pending = cookieValues(cookieHeader, DBSC_PENDING_COOKIE);
  if (pending.length !== 1) return null;
  const [challenge] = pending;
  if (!verifyDbscChallenge(secret, challenge, dbscRegistrationScope(origin, generation), now)) {
    return null;
  }
  for (const cookie of cookieValues(cookieHeader, COOKIE_NAME)) {
    const match = BOUND_COOKIE.exec(cookie);
    if (match === null) continue;
    const [, expires, tag] = match;
    if (
      Number(expires) * 1000 > now &&
      sameMac(tag, mac(secret, 'cookie', [origin, expires, generation]))
    ) {
      return null;
    }
  }
  return dbscRegistrationHeader(challenge);
}

/** `"<challenge>";id="<session identifier>"`: sent with a 403 to ask for a signed refresh. */
export function dbscChallengeHeader(challenge: string, sessionIdentifier: string): string {
  return `"${challenge}";id="${sessionIdentifier}"`;
}

/**
 * The value of a DBSC request header: a bare value (what Chrome sends) or a quoted sf-string whose
 * parameters are ignored. Every value this protocol accepts is base64url with dots, so any other
 * character is refused rather than unescaped.
 */
export function readDbscHeaderString(value: string | null): string | null {
  if (value === null || value.length > MAX_PROOF_LENGTH) return null;
  const trimmed = value.trim();
  const quoted = /^"([A-Za-z0-9_.-]+)"(?:;[^,]*)?$/.exec(trimmed);
  return quoted?.[1] ?? (/^[A-Za-z0-9_.-]+$/.test(trimmed) ? trimmed : null);
}

/** A session public key whose type matches its algorithm. */
export type DbscPublicKey = { alg: DbscAlgorithm; key: KeyObject };

function dbscPublicKey(alg: DbscAlgorithm, key: KeyObject): DbscPublicKey | null {
  if (key.type !== 'public') return null;
  const details = key.asymmetricKeyDetails;
  if (alg === 'ES256') {
    return key.asymmetricKeyType === 'ec' && details?.namedCurve === 'prime256v1'
      ? { alg, key }
      : null;
  }
  const bits = details?.modulusLength;
  return key.asymmetricKeyType === 'rsa' &&
    bits !== undefined &&
    bits >= MIN_RSA_BITS &&
    bits <= MAX_RSA_BITS
    ? { alg, key }
    : null;
}

const Base64UrlSchema = z.string().regex(BASE64URL);
const EcJwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: Base64UrlSchema.length(43),
  y: Base64UrlSchema.length(43),
  d: z.never().optional(),
});
const RsaJwkSchema = z.object({
  kty: z.literal('RSA'),
  n: Base64UrlSchema.max(700),
  e: Base64UrlSchema.max(8),
  d: z.never().optional(),
});

const MIN_RSA_EXPONENT = 65_537;
const MAX_RSA_EXPONENT = 0x7fff_ffff;

/**
 * Validates an RSA JWK public exponent (`e`): canonical unsigned big-endian bytes, odd, and in
 * `[65537, 2^31 - 1]` so weak exponents such as `e = 1` or `e = 3` are refused.
 */
export function isSafeRsaExponent(encoded: string): boolean {
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.length === 0 || bytes.length > 4 || bytes[0] === 0) return false;
  if (bytes.toString('base64url') !== encoded) return false;
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value >= MIN_RSA_EXPONENT && value <= MAX_RSA_EXPONENT && value % 2 === 1;
}

/** Only the public members are imported; a JWK that carries a private member is refused. */
function publicKeyFromJwk(alg: DbscAlgorithm, jwk: unknown): DbscPublicKey | null {
  try {
    if (alg === 'ES256') {
      const parsed = EcJwkSchema.safeParse(jwk);
      if (!parsed.success) return null;
      const { kty, crv, x, y } = parsed.data;
      return dbscPublicKey(alg, createPublicKey({ key: { kty, crv, x, y }, format: 'jwk' }));
    }
    const parsed = RsaJwkSchema.safeParse(jwk);
    if (!parsed.success) return null;
    const { kty, n, e } = parsed.data;
    if (!isSafeRsaExponent(e)) return null;
    return dbscPublicKey(alg, createPublicKey({ key: { kty, n, e }, format: 'jwk' }));
  } catch {
    return null;
  }
}

const ProofHeaderSchema = z.object({
  alg: z.enum(ALGORITHMS),
  typ: z.literal('dbsc+jwt'),
  jwk: z.unknown().optional(),
  // No extension this verifier understands may be marked critical (RFC 7515 4.1.11).
  crit: z.never().optional(),
});
const ProofPayloadSchema = z.object({
  jti: z.string().min(1).max(256),
  aud: z.string().optional(),
});

type ParsedProof = {
  header: z.infer<typeof ProofHeaderSchema>;
  payload: z.infer<typeof ProofPayloadSchema>;
  signingInput: Buffer;
  signature: Buffer;
};

function decodeJsonSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

function parseProof(proof: string): ParsedProof | null {
  if (proof.length > MAX_PROOF_LENGTH) return null;
  const segments = proof.split('.');
  if (segments.length !== 3 || !segments.every(segment => BASE64URL.test(segment))) return null;
  const [encodedHeader, encodedPayload, encodedSignature] = segments;
  const header = ProofHeaderSchema.safeParse(decodeJsonSegment(encodedHeader));
  const payload = ProofPayloadSchema.safeParse(decodeJsonSegment(encodedPayload));
  if (!header.success || !payload.success) return null;
  return {
    header: header.data,
    payload: payload.data,
    signingInput: Buffer.from(`${encodedHeader}.${encodedPayload}`),
    signature: Buffer.from(encodedSignature, 'base64url'),
  };
}

function signatureVerifies(publicKey: DbscPublicKey, proof: ParsedProof): boolean {
  if (proof.header.alg !== publicKey.alg) return false;
  try {
    if (publicKey.alg === 'ES256') {
      return (
        proof.signature.length === 64 &&
        verify(
          'sha256',
          proof.signingInput,
          { key: publicKey.key, dsaEncoding: 'ieee-p1363' },
          proof.signature
        )
      );
    }
    const bits = publicKey.key.asymmetricKeyDetails?.modulusLength ?? 0;
    return (
      proof.signature.length === Math.ceil(bits / 8) &&
      verify(
        'sha256',
        proof.signingInput,
        { key: publicKey.key, padding: constants.RSA_PKCS1_PADDING },
        proof.signature
      )
    );
  } catch {
    return false;
  }
}

/**
 * A registration proof signed by the key its own `jwk` header names. Returns that key and the
 * signed challenge (`jti`), which the caller checks against the admitted account.
 */
export function verifyDbscRegistrationProof(
  proof: string,
  audience: string
): { publicKey: DbscPublicKey; challenge: string } | null {
  const parsed = parseProof(proof);
  if (parsed === null || parsed.header.jwk === undefined) return null;
  const publicKey = publicKeyFromJwk(parsed.header.alg, parsed.header.jwk);
  if (publicKey === null || !signatureVerifies(publicKey, parsed)) return null;
  // Chrome sends `aud` (the endpoint URL) only behind a feature; when present it must match.
  if (parsed.payload.aud !== undefined && parsed.payload.aud !== audience) return null;
  return { publicKey, challenge: parsed.payload.jti };
}

/** A refresh proof signed by the session's bound key; a refresh never names a key of its own. */
export function verifyDbscRefreshProof(
  proof: string,
  publicKey: DbscPublicKey,
  audience: string
): { challenge: string } | null {
  const parsed = parseProof(proof);
  if (parsed === null || parsed.header.jwk !== undefined) return null;
  if (!signatureVerifies(publicKey, parsed)) return null;
  if (parsed.payload.aud !== undefined && parsed.payload.aud !== audience) return null;
  return { challenge: parsed.payload.jti };
}

/** Opaque, stateless and origin-bound; no Redis or DB lookup is needed to recover the key. */
export function mintDbscSessionIdentifier(
  secret: string,
  origin: string,
  publicKey: DbscPublicKey,
  generation: string
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dbscKey(secret, 'seal'), iv);
  cipher.setAAD(Buffer.from(origin));
  const spki = publicKey.key.export({ type: 'spki', format: 'der' }).toString('base64url');
  const sealed = Buffer.concat([
    cipher.update(`${generation}.${publicKey.alg}.${spki}`),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag().toString('base64url');
  return `${iv.toString('base64url')}.${tag}.${sealed.toString('base64url')}`;
}

export function openDbscSessionIdentifier(
  secret: string,
  origin: string,
  sessionIdentifier: string
): { publicKey: DbscPublicKey; generation: string } | null {
  const parts = SEALED_SESSION.exec(sessionIdentifier);
  if (parts === null) return null;
  const [, iv, tag, sealed] = parts;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      dbscKey(secret, 'seal'),
      Buffer.from(iv, 'base64url'),
      { authTagLength: 16 }
    );
    decipher.setAAD(Buffer.from(origin));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const body = Buffer.concat([
      decipher.update(Buffer.from(sealed, 'base64url')),
      decipher.final(),
    ]);
    const opened = SESSION_BODY.exec(body.toString('ascii'));
    if (opened === null) return null;
    const [, generation, alg, spki] = opened;
    const key = createPublicKey({
      key: Buffer.from(spki, 'base64url'),
      format: 'der',
      type: 'spki',
    });
    const publicKey = dbscPublicKey(alg === 'ES256' ? 'ES256' : 'RS256', key);
    return publicKey === null ? null : { publicKey, generation };
  } catch {
    return null;
  }
}

export function dbscCookie(
  secret: string,
  origin: string,
  generation: string,
  now: number = Date.now()
): string {
  const expires = String(Math.floor(now / 1000) + DBSC_COOKIE_MAX_AGE_SECONDS);
  const value = `${expires}.${mac(secret, 'cookie', [origin, expires, generation])}`;
  return `${COOKIE_NAME}=${value}; Max-Age=${DBSC_COOKIE_MAX_AGE_SECONDS}; ${COOKIE_ATTRIBUTES}`;
}

/** An explicit sign-out retires only the DBSC cookies that request presented. */
export function expiredDbscCookies(cookieHeader: string | null): string[] {
  const expired: string[] = [];
  if (cookieValues(cookieHeader, COOKIE_NAME).length > 0) {
    expired.push(`${COOKIE_NAME}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`);
  }
  if (cookieValues(cookieHeader, DBSC_PENDING_COOKIE).length > 0) {
    expired.push(`${DBSC_PENDING_COOKIE}=; Max-Age=0; ${PENDING_ATTRIBUTES}`);
  }
  return expired;
}

/** The JSON session instructions (spec 9.6) that register and refresh answer with. */
export type DbscSessionInstructions = {
  session_identifier: string;
  refresh_url: string;
  scope: {
    origin: string;
    include_site: false;
    scope_specification: { type: 'exclude'; path: string }[];
  };
  credentials: [{ type: 'cookie'; name: string; attributes: string }];
};

/**
 * Origin-scoped. Static assets and the auth routes are excluded, so a pending refresh never holds
 * back a sign-in, a sign-out or the app's bundles.
 */
export function dbscSessionInstructions(
  origin: string,
  sessionIdentifier: string
): DbscSessionInstructions {
  return {
    session_identifier: sessionIdentifier,
    refresh_url: DBSC_REFRESH_PATH,
    scope: {
      origin,
      include_site: false,
      scope_specification: [
        { type: 'exclude', path: '/_next' },
        { type: 'exclude', path: '/api/auth' },
      ],
    },
    credentials: [
      {
        type: 'cookie',
        name: COOKIE_NAME,
        attributes: COOKIE_ATTRIBUTES,
      },
    ],
  };
}

/** Ends the browser's DBSC session (spec 9.6 `continue: false`); Chrome requires the identifier. */
export function dbscTermination(sessionIdentifier: string): {
  session_identifier: string;
  continue: false;
} {
  return { session_identifier: sessionIdentifier, continue: false };
}
