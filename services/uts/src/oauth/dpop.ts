import { Base64Url32Schema } from '@kilocode/sts-contracts';
import { type DpopFailureReason, verifyDpopProof as verifySharedDpopProof } from '@kilocode/verify';
import { Buffer } from 'node:buffer';
import { type DpopNonceConfig, dpopNonceIsValid } from './dpop-nonce';

export { DPOP_REPLAY_LIFETIME_SECONDS } from '@kilocode/verify';

/**
 * DPoP proof verification at the authorization server (RFC 9449, section 4.3). The token
 * endpoint verifies one proof per call, before it reads the grant; the grant statement then
 * records the proof's `jti` under the proof's key, so a proof is accepted once (design 5.7).
 *
 * Header, claim, `htu`/`htm`/`iat`, signature, and RFC 7638 thumbprint verification are delegated
 * to the shared `@kilocode/verify` implementation; this module adds the RFC 9449 section 8
 * server-nonce check against UTS's stateless nonce config.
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

function failureReason(reason: DpopFailureReason): string {
  switch (reason) {
    case 'dpop_htm_mismatch':
      return 'htm';
    case 'dpop_htu_mismatch':
      return 'htu';
    case 'dpop_iat':
      return 'iat';
    default:
      return 'proof invalid';
  }
}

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

  const result = await verifySharedDpopProof({ proof: value, method, url, nowSeconds });
  if (!result.ok) return { status: 'invalid', reason: failureReason(result.reason) };

  if (nonce !== undefined) {
    if (result.nonce === undefined) {
      if (nonce.strict) return { status: 'use_dpop_nonce', reason: 'missing nonce' };
    } else if (!(await dpopNonceIsValid(nonce, result.nonce, nowSeconds))) {
      return { status: 'use_dpop_nonce', reason: 'invalid nonce' };
    }
  }

  return {
    status: 'valid',
    proof: { jkt: Buffer.from(result.jkt, 'base64url'), jti: result.jti, iat: result.iat },
  };
}

/** The raw thumbprint a `dpop_jkt` authorization parameter names (RFC 9449, section 10). */
export function jktOfParameter(value: string): Uint8Array | null {
  return Base64Url32Schema.safeParse(value).success ? Buffer.from(value, 'base64url') : null;
}
