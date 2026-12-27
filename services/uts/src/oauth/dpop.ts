import { TOKEN_CLOCK_SKEW_SECONDS } from '@kilocode/sts-contracts';
import { UTS_DPOP_ALGORITHMS } from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { EmbeddedJWK, calculateJwkThumbprint, decodeProtectedHeader, jwtVerify } from 'jose';
import { z } from 'zod';
import { type DpopNonceConfig, dpopNonceIsValid } from './dpop-nonce';

/**
 * DPoP proof verification at the authorization server (RFC 9449, section 4.3). The token
 * endpoint verifies one proof per call, before it reads the grant; the grant statement then
 * records the proof's `jti` under the proof's key, so a proof is accepted once (design 5.7).
 */

const DPOP_TYPE = 'dpop+jwt';
/** A proof holds one public key and a few claims; anything larger is refused unread. */
const MAX_PROOF_LENGTH = 4096;
/**
 * How long a proof's `jti` stays in `uts.dpop_proofs`: past the latest instant its `iat` window
 * accepts, so a replay can never fall outside the retention ledger while still verifying.
 */
export const DPOP_REPLAY_LIFETIME_SECONDS = 2 * TOKEN_CLOCK_SKEW_SECONDS + 1;

const Base64Url32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Base64Url48 = z.string().regex(/^[A-Za-z0-9_-]{64}$/);
const PRIVATE_JWK_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth'];

/** Each proof algorithm requires its own curve and fixed-width public key coordinates. */
const HeaderSchema = z
  .discriminatedUnion('alg', [
    z.looseObject({
      typ: z.literal(DPOP_TYPE),
      alg: z.literal('EdDSA'),
      jwk: z.looseObject({ kty: z.literal('OKP'), crv: z.literal('Ed25519'), x: Base64Url32 }),
    }),
    z.looseObject({
      typ: z.literal(DPOP_TYPE),
      alg: z.literal('ES256'),
      jwk: z.looseObject({
        kty: z.literal('EC'),
        crv: z.literal('P-256'),
        x: Base64Url32,
        y: Base64Url32,
      }),
    }),
    z.looseObject({
      typ: z.literal(DPOP_TYPE),
      alg: z.literal('ES384'),
      jwk: z.looseObject({
        kty: z.literal('EC'),
        crv: z.literal('P-384'),
        x: Base64Url48,
        y: Base64Url48,
      }),
    }),
  ])
  .refine(({ jwk }) => PRIVATE_JWK_MEMBERS.every(member => !(member in jwk)), 'a private key');

/** RFC 9449 asks for enough entropy and warns against large values; visible ASCII, 16 to 128. */
const ClaimsSchema = z.looseObject({
  jti: z.string().regex(/^[\x21-\x7e]{16,128}$/),
  htm: z.string(),
  htu: z.string(),
  iat: z.number().int(),
  /** RFC 9449, section 8: the server nonce, which a client sends once it received one. */
  nonce: z.string().optional(),
});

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
 * RFC 3986, section 6.2.2.2: decode percent-encoded unreserved characters and uppercase the hex
 * digits of every other triplet, so equivalent paths compare equal (RFC 9449, section 4.3, item 9).
 */
function normalizePercentEncoding(path: string): string {
  return path.replace(/%([0-9A-Fa-f]{2})/g, (_triplet, hex: string) => {
    const char = String.fromCharCode(parseInt(hex, 16));
    return /^[A-Za-z0-9\-._~]$/.test(char) ? char : `%${hex.toUpperCase()}`;
  });
}

/** RFC 9449, section 4.3, item 9: strip query and fragment from the target request URL. */
function withoutQuery(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return `${parsed.origin}${normalizePercentEncoding(parsed.pathname)}`;
}

/** RFC 9449, section 4.3, item 9: a proof's `htu` must carry no query, fragment, or userinfo. */
function parseProofHtu(htu: string): string | null {
  if (htu.includes('?') || htu.includes('#')) return null;
  let parsed: URL;
  try {
    parsed = new URL(htu);
  } catch {
    return null;
  }
  if (parsed.search !== '' || parsed.hash !== '') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  return `${parsed.origin}${normalizePercentEncoding(parsed.pathname)}`;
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
  // Headers joins repeated fields with ", ", and a compact JWS never holds a comma.
  if (value.includes(',')) return { status: 'invalid', reason: 'more than one DPoP header' };
  if (value.length > MAX_PROOF_LENGTH) return { status: 'invalid', reason: 'proof too large' };

  let header: z.output<typeof HeaderSchema>;
  let claims: z.output<typeof ClaimsSchema>;
  try {
    const parsedHeader = HeaderSchema.safeParse(decodeProtectedHeader(value));
    if (!parsedHeader.success) return { status: 'invalid', reason: 'proof header' };
    header = parsedHeader.data;
    const verified = await jwtVerify(value, EmbeddedJWK, {
      typ: DPOP_TYPE,
      algorithms: [...UTS_DPOP_ALGORITHMS],
    });
    const parsedClaims = ClaimsSchema.safeParse(verified.payload);
    if (!parsedClaims.success) return { status: 'invalid', reason: 'proof claims' };
    claims = parsedClaims.data;
  } catch {
    return { status: 'invalid', reason: 'proof signature' };
  }

  if (claims.htm !== method) return { status: 'invalid', reason: 'htm' };
  const targetUrl = withoutQuery(url);
  if (targetUrl === null || parseProofHtu(claims.htu) !== targetUrl) {
    return { status: 'invalid', reason: 'htu' };
  }
  if (Math.abs(claims.iat - nowSeconds) > TOKEN_CLOCK_SKEW_SECONDS) {
    return { status: 'invalid', reason: 'iat' };
  }
  if (nonce !== undefined) {
    if (claims.nonce === undefined) {
      if (nonce.strict) return { status: 'use_dpop_nonce', reason: 'missing nonce' };
    } else if (!(await dpopNonceIsValid(nonce, claims.nonce, nowSeconds))) {
      return { status: 'use_dpop_nonce', reason: 'invalid nonce' };
    }
  }
  // The RFC 7638 members only, so the thumbprint ignores every optional member of the key.
  const { jwk } = header;
  const thumbprint = await calculateJwkThumbprint(
    jwk.kty === 'OKP'
      ? { kty: jwk.kty, crv: jwk.crv, x: jwk.x }
      : { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    'sha256'
  );
  return {
    status: 'valid',
    proof: { jkt: Buffer.from(thumbprint, 'base64url'), jti: claims.jti, iat: claims.iat },
  };
}

/** The raw thumbprint a `dpop_jkt` authorization parameter names (RFC 9449, section 10). */
export function jktOfParameter(value: string): Uint8Array | null {
  return Base64Url32.safeParse(value).success ? Buffer.from(value, 'base64url') : null;
}
