import { ACCESS_TOKEN_ALGORITHM } from '@kilocode/sts-contracts';
import { CompactSign, importPKCS8 } from 'jose';
import type { TokenJwk } from './tokens/key-ring';

/** The public, signed copy of the service-token key set. */
export const JWKS_SNAPSHOT_PATH = '/.well-known/jwks-snapshot';

/** The JWS `typ` every snapshot carries. */
export const JWKS_SNAPSHOT_TYPE = 'sts-jwks-snapshot+jws';

/** Maximum age of every signed snapshot, counted from the start of the issuer's JWKS read. */
export const JWKS_SNAPSHOT_LIFETIME_MS = 280_000;

const utf8 = new TextEncoder();

/** The JSON payload of a snapshot, all times in Unix milliseconds. */
export type JwksSnapshotPayload = {
  issuer: string;
  key_version: string;
  issued_at: number;
  expires_at: number;
  jwks: { keys: readonly TokenJwk[] };
};

/**
 * The imported key of the last secret this isolate saw. A Worker secret does not change under a
 * running isolate, so the source string only guards against a test or a redeploy presenting
 * another key. A failed import is cached too: a bad secret answers 503 without retrying the parse
 * on every request.
 */
let signingKeyCache: { source: string; key: CryptoKey | null } | null = null;

/** The dedicated Ed25519 signing key, or null when the secret is absent or not a PKCS#8 key. */
async function snapshotSigningKey(source: string | undefined): Promise<CryptoKey | null> {
  if (source === undefined || source.length === 0) return null;
  const cached = signingKeyCache;
  if (cached !== null && cached.source === source) return cached.key;
  let key: CryptoKey | null = null;
  try {
    const imported = await importPKCS8(source, ACCESS_TOKEN_ALGORITHM);
    key = imported instanceof CryptoKey ? imported : null;
  } catch {
    // Never log the secret or the parser's error: either could carry key material.
    key = null;
  }
  signingKeyCache = { source, key };
  return key;
}

/**
 * Signs `keys` as a compact JWS: `alg` EdDSA, `typ` the snapshot type, protected `kid` the key
 * version, and the payload carrying the issuer, version, issue and expiry times and the key set.
 * `issued_at` is fixed by the caller before it reads the keys, and `expires_at` is exactly
 * `JWKS_SNAPSHOT_LIFETIME_MS` later. Returns null when the key is absent or invalid.
 */
export async function signJwksSnapshot(input: {
  issuer: string;
  keyVersion: string;
  issuedAt: number;
  keys: readonly TokenJwk[];
  signingKeyPkcs8: string | undefined;
}): Promise<string | null> {
  const key = await snapshotSigningKey(input.signingKeyPkcs8);
  if (key === null) return null;
  const payload: JwksSnapshotPayload = {
    issuer: input.issuer,
    key_version: input.keyVersion,
    issued_at: input.issuedAt,
    expires_at: input.issuedAt + JWKS_SNAPSHOT_LIFETIME_MS,
    jwks: { keys: input.keys },
  };
  try {
    return await new CompactSign(utf8.encode(JSON.stringify(payload)))
      .setProtectedHeader({
        alg: ACCESS_TOKEN_ALGORITHM,
        typ: JWKS_SNAPSHOT_TYPE,
        kid: input.keyVersion,
      })
      .sign(key);
  } catch {
    return null;
  }
}
