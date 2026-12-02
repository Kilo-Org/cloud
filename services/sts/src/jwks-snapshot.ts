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

let signingKeyCache: { source: string; key: CryptoKey | null } | undefined;

export async function importSnapshotKey(source: string | undefined): Promise<CryptoKey | null> {
  if (!source) return null;
  if (signingKeyCache?.source === source) return signingKeyCache.key;
  let key: CryptoKey | null = null;
  try {
    const imported = await importPKCS8(source, ACCESS_TOKEN_ALGORITHM);
    if (imported instanceof CryptoKey) key = imported;
  } catch {
    // Parser diagnostics can contain key material.
  }
  signingKeyCache = { source, key };
  return key;
}

/** The JSON payload of a snapshot, all times in Unix milliseconds. */
export type JwksSnapshotPayload = {
  issuer: string;
  key_version: string;
  issued_at: number;
  expires_at: number;
  jwks: { keys: readonly TokenJwk[] };
};

/**
 * Signs `keys` as a compact JWS: `alg` EdDSA, `typ` the snapshot type, protected `kid` the key
 * version, and the payload carrying the issuer, version, issue and expiry times and the key set.
 * `issued_at` is fixed by the caller before it reads the keys, and `expires_at` is exactly
 * `JWKS_SNAPSHOT_LIFETIME_MS` later. Returns null if signing fails.
 */
export async function signJwksSnapshot(input: {
  issuer: string;
  keyVersion: string;
  issuedAt: number;
  keys: readonly TokenJwk[];
  signingKey: CryptoKey;
}): Promise<string | null> {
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
      .sign(input.signingKey);
  } catch {
    return null;
  }
}
