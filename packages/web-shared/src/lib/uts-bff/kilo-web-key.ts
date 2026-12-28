import 'server-only';
import { createHash } from 'node:crypto';
import { isLocalStsIssuer } from '@kilocode/web-shared/lib/sts-deployment';
import {
  KILO_WEB_CLIENT_ID,
  KILO_WEB_RECOVERY_REQUEST_TYP,
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  type BrowserRecoveryBinding,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint } from 'jose';
import { z } from 'zod';
import {
  lazyStsSecretReader,
  STS_TRANSPORT_LOAD_TIMEOUT_MS,
} from '@kilocode/web-shared/lib/sts-secret-reader';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';

/**
 * The `kilo-web` client key (design 5.1; `@kilocode/uts-contracts` `browser-sessions.ts`). Every
 * call the BFF makes to UTS carries a private-key JWT (RFC 7523) signed with this Ed25519 or
 * P-384 key, whose public half UTS lists in `KILO_WEB_CLIENT_JWKS`.
 *
 * The key is the `UTS_KILO_WEB_CLIENT_KEY` field of the web workload's STS bundle: one private JWK,
 * `kid` = `kilo-web-` plus its RFC 7638 thumbprint. During a rotation `UTS_KILO_WEB_CLIENT_KEY_NEXT`
 * stages the next key until its public half reaches UTS; this module never reads it. Production
 * reads the bundle only. Local development reads the same name from its environment, unless
 * `STS_URL` names the local STS.
 */
export const KILO_WEB_CLIENT_KEY_SECRET = 'UTS_KILO_WEB_CLIENT_KEY';

/** UTS refuses an assertion living over 300 s; one request needs far less. */
const CLIENT_ASSERTION_LIFETIME_SECONDS = 60;

export type KiloWebSigningKeyAlg = 'EdDSA' | 'ES384';

export type KiloWebSigningKey = { kid: string; alg: KiloWebSigningKeyAlg; privateKey: CryptoKey };

/**
 * `unavailable`: temporary (the bundle cannot be read now). `invalid`: the key is missing or
 * unusable; only a configuration change helps.
 */
export type KiloWebSigningKeyAnswer =
  | { status: 'ready'; key: KiloWebSigningKey }
  | { status: 'unavailable' }
  | { status: 'invalid' };

export type KiloWebSigningKeyProvider = () => Promise<KiloWebSigningKeyAnswer>;

const KeyBytesSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .refine(value => Buffer.from(value, 'base64url').toString('base64url') === value);

const P384CoordinateSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{64}$/)
  .refine(value => Buffer.from(value, 'base64url').toString('base64url') === value);

const PrivateJwkSchema = z.discriminatedUnion('kty', [
  z.strictObject({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    alg: z.literal('EdDSA'),
    use: z.literal('sig'),
    kid: z.string(),
    x: KeyBytesSchema,
    d: KeyBytesSchema,
  }),
  z.strictObject({
    kty: z.literal('EC'),
    crv: z.literal('P-384'),
    alg: z.literal('ES384'),
    use: z.literal('sig'),
    kid: z.string(),
    x: P384CoordinateSchema,
    y: P384CoordinateSchema,
    d: P384CoordinateSchema,
  }),
]);

const PROBE = new TextEncoder().encode('kilo-web signing key check');

/**
 * Imports the key from its stored value. It is `ready` only when the JWK has exactly the agreed
 * members, `kid` is `kilo-web-` plus the RFC 7638 thumbprint of the public JWK, and a probe signed with `d` verifies
 * under `x`. The private key is imported non-extractable, for signing only. Any failure is
 * `invalid`, and neither its reason nor the value is kept, so neither can reach a log.
 */
export async function importKiloWebSigningKey(value: string): Promise<KiloWebSigningKeyAnswer> {
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return { status: 'invalid' };
  }
  const parsed = PrivateJwkSchema.safeParse(json);
  if (!parsed.success) return { status: 'invalid' };
  const { kty, crv, alg, kid, x, d } = parsed.data;
  const thumbprintInput = kty === 'EC' ? { kty, crv, x, y: parsed.data.y } : { kty, crv, x };
  if (kid !== `kilo-web-${await calculateJwkThumbprint(thumbprintInput, 'sha256')}`) {
    return { status: 'invalid' };
  }
  try {
    const importAlgorithm: EcKeyImportParams | Algorithm =
      kty === 'EC' ? { name: 'ECDSA', namedCurve: 'P-384' } : { name: 'Ed25519' };
    const operationAlgorithm: EcdsaParams | Algorithm =
      kty === 'EC' ? { name: 'ECDSA', hash: 'SHA-384' } : { name: 'Ed25519' };
    const publicJwk = kty === 'EC' ? { kty, crv, x, y: parsed.data.y } : { kty, crv, x };
    const privateKey = await crypto.subtle.importKey(
      'jwk',
      { ...publicJwk, d },
      importAlgorithm,
      false,
      ['sign']
    );
    const publicKey = await crypto.subtle.importKey('jwk', publicJwk, importAlgorithm, false, [
      'verify',
    ]);
    const signature = await crypto.subtle.sign(operationAlgorithm, privateKey, PROBE);
    if (!(await crypto.subtle.verify(operationAlgorithm, publicKey, signature, PROBE))) {
      return { status: 'invalid' };
    }
    return { status: 'ready', key: { kid, alg, privateKey } };
  } catch {
    return { status: 'invalid' };
  }
}

/**
 * A `private_key_jwt` client assertion for the UTS issuer (RFC 7523 as updated by RFC 10070
 * section 4): EdDSA or ES384 (the key's alg), `typ: 'client-authentication+jwt'`, `iss` = `sub` = `kilo-web`, `aud` the
 * issuer identifier, a random single-use `jti`, 60 seconds. UTS records the `jti` and refuses it
 * again.
 */
export async function signClientAssertion(
  key: KiloWebSigningKey,
  issuer: string,
  recovery?: BrowserRecoveryBinding
): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000);
  return await new SignJWT(recovery === undefined ? {} : { recovery })
    .setProtectedHeader({ alg: key.alg, kid: key.kid, typ: 'client-authentication+jwt' })
    .setIssuer(KILO_WEB_CLIENT_ID)
    .setSubject(KILO_WEB_CLIENT_ID)
    .setAudience(issuer)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + CLIENT_ASSERTION_LIFETIME_SECONDS)
    .setJti(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'))
    .sign(key.privateKey);
}

/** This request object can resume the same authorization page, not authenticate a token call. */
export function signBrowserRecoveryRequest(
  key: KiloWebSigningKey,
  authorizationUrl: string,
  input: { state: string; codeChallenge: string; freshAfterMs: number }
): Promise<string> {
  const issuedAt = Math.floor(input.freshAfterMs / 1000);
  return new SignJWT({
    state: input.state,
    code_challenge: input.codeChallenge,
    fresh_after: input.freshAfterMs,
  })
    .setProtectedHeader({ alg: key.alg, kid: key.kid, typ: KILO_WEB_RECOVERY_REQUEST_TYP })
    .setIssuer(KILO_WEB_CLIENT_ID)
    .setSubject(KILO_WEB_CLIENT_ID)
    .setAudience(authorizationUrl)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + UTS_BROWSER_REAUTH_MAX_AGE_SECONDS)
    .sign(key.privateKey);
}

/** Reads one secret by name; a missing or refused secret rejects with the client's reason. */
type SecretRead = (name: string) => Promise<string>;

const readBundleSecret: SecretRead = lazyStsSecretReader(async () => {
  // Loaded on the first bundle read only, as `sts-secret-reader.ts` does, so local development
  // on its environment never loads the STS transport, the Vercel OIDC exchange or the cache.
  const { createVercelStsSecretReader } =
    await import('@kilocode/web-shared/lib/sts-secret-transport');
  return createVercelStsSecretReader();
}, STS_TRANSPORT_LOAD_TIMEOUT_MS);

/** A read that no configuration change can fix right now counts as `invalid`, else `unavailable`. */
function failureAnswer(error: unknown): KiloWebSigningKeyAnswer {
  const reason = stsSecretReadFailureReason(error);
  return reason === 'missing' ||
    reason === 'not_granted' ||
    reason === 'denied' ||
    reason === 'config'
    ? { status: 'invalid' }
    : { status: 'unavailable' };
}

/**
 * The single-entry import cache, keyed by SHA-256 digest of the raw secret string so plaintext key
 * material is never retained at module scope. The secret is read on every provider call, so a
 * rotation takes effect immediately; only the thumbprint, the two `importKey` calls and the
 * sign/verify probe are skipped for an unchanged value.
 * `unavailable`/`invalid` read failures are never cached: they carry no digest to key on. An
 * import that settles `invalid` or rejects leaves the cache too, so one transient failure never
 * pins the key as unusable for the life of the process.
 * A mismatched digest replaces the entry synchronously (before any await), so a stale in-flight
 * import for the old value can never overwrite the entry for the new one.
 */
let cachedImport: { digest: string; promise: Promise<KiloWebSigningKeyAnswer> } | null = null;

function importCached(value: string): Promise<KiloWebSigningKeyAnswer> {
  const digest = createHash('sha256').update(value).digest('hex');
  if (cachedImport?.digest === digest) return cachedImport.promise;
  const entry = { digest, promise: importKiloWebSigningKey(value) };
  // A rejection or a non-`ready` answer is never cached: a transient import failure must not pin
  // the key as unusable until a rotation. Evicting only the entry this call still owns means an
  // older failure settling after a rotation leaves the rotated key in place.
  entry.promise.then(
    answer => {
      if (answer.status !== 'ready' && cachedImport === entry) cachedImport = null;
    },
    () => {
      if (cachedImport === entry) cachedImport = null;
    }
  );
  cachedImport = entry;
  return entry.promise;
}

/**
 * The key provider of a deployment. Each call reads the current secret value, so a rotation
 * applies as soon as the bundle serves it; the import of an unchanged value is reused from the
 * module-level single-entry cache. A rejected read's error, which may name the secret, is dropped.
 */
export function kiloWebSigningKeyProvider(
  environment: UtsEnvironment,
  runtime: Readonly<Record<string, string | undefined>> = process.env,
  readSecret: SecretRead = readBundleSecret
): KiloWebSigningKeyProvider {
  return async () => {
    // Only a process outside Vercel reads its own environment; a Vercel runtime never does.
    if (
      environment === 'development' &&
      runtime.VERCEL === undefined &&
      !isLocalStsIssuer(runtime.STS_URL)
    ) {
      const value = runtime[KILO_WEB_CLIENT_KEY_SECRET];
      return value ? await importCached(value) : { status: 'invalid' };
    }
    let value: string;
    try {
      value = await readSecret(KILO_WEB_CLIENT_KEY_SECRET);
    } catch (error) {
      return failureAnswer(error);
    }
    return await importCached(value);
  };
}
