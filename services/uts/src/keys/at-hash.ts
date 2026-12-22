import { Buffer } from 'node:buffer';
import { shake256 } from './shake256';

/** The algorithms UTS signs relying-party tokens with. */
export type IdTokenSigningAlg = 'ML-DSA-87' | 'EdDSA';

/**
 * Computes OIDC `at_hash` per *OpenID Connect Token Hash Algorithms 1.0* Table 1:
 * - `ML-DSA-87`: left 32 octets of `SHAKE256(ASCII(accessToken), 64)` base64url-encoded (43 chars).
 * - `EdDSA` (Ed25519): left 32 octets of `SHA-512(ASCII(accessToken))` base64url-encoded (43 chars).
 */
export async function computeAtHash(accessToken: string, alg: IdTokenSigningAlg): Promise<string> {
  const bytes = new TextEncoder().encode(accessToken);
  if (alg === 'ML-DSA-87') {
    return Buffer.from(shake256(bytes, 64).subarray(0, 32)).toString('base64url');
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', bytes));
  return Buffer.from(digest.subarray(0, 32)).toString('base64url');
}
