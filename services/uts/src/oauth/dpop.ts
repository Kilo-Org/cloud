import { DpopJktSchema } from '@kilocode/sts-contracts';
import { DPOP_MAX_PROOF_LENGTH, verifyDpopProof as verifySharedDpopProof } from '@kilocode/verify';
import { Buffer } from 'node:buffer';
import { type DpopNonceConfig, dpopNonceIsValid } from './dpop-nonce';

/**
 * DPoP proof verification at the authorization server (RFC 9449, section 4.3). The token
 * endpoint verifies one proof per call, before it reads the grant; the grant statement then
 * records the proof's `jti` under the proof's key, so a proof is accepted once (design 5.7).
 * The shared `@kilocode/verify` verifier owns proof parsing, signature verification, `htm`/`htu`
 * and `iat` checks, and thumbprint derivation; this module adds the request-level checks,
 * RFC 9449 section 8 server nonces, and the raw 32-byte thumbprint the grant stores.
 */

export type DpopProof = {
  /** RFC 7638 SHA-256 thumbprint of the proof key, as the raw 32 bytes the grant stores. */
  jkt: Uint8Array;
  jti: string;
  iat: number;
};

export type DpopCheck =
  | { status: 'missing' }
  | { status: 'invalid'; reason: string }
  /** RFC 9449, section 8: the proof lacks a nonce strict mode needs, or its nonce is stale. */
  | { status: 'use_dpop_nonce'; reason: 'missing nonce' | 'invalid nonce' }
  | { status: 'valid'; proof: DpopProof };

/**
 * Verifies the request's `DPoP` header for `method` at `url` (the endpoint's URL on the issuer
 * origin, never the request's own host). One header value only, a public Ed25519, P-256 or P-384
 * key in the header, a valid signature, the method and URL, and an `iat` within 60 seconds of now.
 * With `nonce` set, a proof's `nonce` claim must be a live server nonce; a proof without one
 * passes unless `nonce.strict`, so clients that never read `DPoP-Nonce` keep working.
 */
export async function verifyDpopProof(
  request: Request,
  method: string,
  url: string,
  nowSeconds: number,
  nonce?: DpopNonceConfig
): Promise<DpopCheck> {
  const value = request.headers.get('DPoP');
  if (value === null) return { status: 'missing' };
  // Headers joins repeated fields with ", ", and a compact JWS never holds a comma.
  if (value.includes(',')) return { status: 'invalid', reason: 'more than one DPoP header' };
  if (value.length > DPOP_MAX_PROOF_LENGTH) return { status: 'invalid', reason: 'proof too large' };

  const checked = await verifySharedDpopProof({ proof: value, method, url, nowSeconds });
  if (!checked.ok) {
    const reason =
      checked.reason === 'dpop_htm_mismatch'
        ? 'htm'
        : checked.reason === 'dpop_htu_mismatch'
          ? 'htu'
          : checked.reason === 'dpop_iat'
            ? 'iat'
            : 'dpop_invalid';
    return { status: 'invalid', reason };
  }

  if (nonce !== undefined) {
    if (checked.nonce === undefined) {
      if (nonce.strict) return { status: 'use_dpop_nonce', reason: 'missing nonce' };
    } else if (!(await dpopNonceIsValid(nonce, checked.nonce, nowSeconds))) {
      return { status: 'use_dpop_nonce', reason: 'invalid nonce' };
    }
  }

  return {
    status: 'valid',
    proof: {
      jkt: Buffer.from(checked.jkt, 'base64url'),
      jti: checked.jti,
      iat: checked.iat,
    },
  };
}

/** The raw thumbprint a `dpop_jkt` authorization parameter names (RFC 9449, section 10). */
export function jktOfParameter(value: string): Uint8Array | null {
  return DpopJktSchema.safeParse(value).success ? Buffer.from(value, 'base64url') : null;
}
