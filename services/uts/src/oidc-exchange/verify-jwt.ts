/**
 * External OIDC JWT verification via `jose` (`createLocalJWKSet` + `jwtVerify`), matching
 * `services/uts/src/signin/providers/exchange.ts`.
 */

import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import type { JwksDocument } from './ssrf-jwks';

export type VerifiedOidcJwt = {
  header: { alg: string; kid?: string; typ?: string };
  payload: JWTPayload & {
    iss: string;
    sub: string;
    aud: string | string[];
    exp: number;
  };
};

/** Clock tolerance shared by `jwtVerify` and client-assertion verification (seconds). */
export const OIDC_JWT_CLOCK_SKEW_SECONDS = 30;
/**
 * Replay-ledger retention past `exp`: shared clock tolerance plus 5 s for the every-minute
 * `dpop_proofs` prune, so a row never expires while the assertion is still verifiable.
 */
export const ASSERTION_REPLAY_CLOCK_MARGIN_SECONDS = OIDC_JWT_CLOCK_SKEW_SECONDS + 5;
/** The asymmetric JWS algorithms an external issuer may sign with; never `none` or an HMAC. */
export const SUPPORTED_ALGS = [
  'ML-DSA-87',
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
  'PS256',
  'PS384',
  'PS512',
  'EdDSA',
];
/**
 * The supported algorithms that are not legacy under NSA PP-26-4956 section 6. A token verified
 * with any other one logs `uts.oidc.legacy_alg_used`.
 */
const CNSA_ALGS = new Set(['ML-DSA-87', 'ES384', 'ES512', 'RS384', 'RS512', 'PS384', 'PS512']);

/**
 * UTF-8-safe extraction of the unverified `iss` claim via `jose`'s `decodeJwt`.
 * Used strictly to pre-filter candidate policies before cryptographic verification.
 */
export function decodeUnverifiedOidcIssuer(token: string): string | null {
  try {
    const decoded = decodeJwt(token);
    if (typeof decoded.iss !== 'string' || decoded.iss.length === 0) {
      return null;
    }
    return new URL(decoded.iss).toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * The unverified payload, or null for a malformed token. Used strictly to pick a refusal before
 * cryptographic verification; a decision on a claim reads the verified payload.
 */
export function decodeUnverifiedJwtPayload(token: string): JWTPayload | null {
  try {
    return decodeJwt(token);
  } catch {
    return null;
  }
}

/**
 * The unverified `typ` header, lowercased without an `application/` prefix (RFC 8725 section
 * 3.11, the comparison `jwtVerify` makes), or null for a malformed token or a missing `typ`. Used
 * strictly to refuse a token of another type before any policy read or JWKS fetch.
 */
export function decodeUnverifiedJwtType(token: string): string | null {
  try {
    const { typ } = decodeProtectedHeader(token);
    return typeof typ === 'string' ? typ.toLowerCase().replace(/^application\//, '') : null;
  } catch {
    return null;
  }
}

export type VerifyOidcJwtOutcome =
  | { ok: true; jwt: VerifiedOidcJwt }
  | { ok: false; refreshable: boolean };

/**
 * What the verified JWT must carry. `requireIat` holds an OIDC ID Token (`subject_token_type`
 * `urn:ietf:params:oauth:token-type:id_token`) to OIDC Core section 2, where `iat` is REQUIRED; a
 * plain `urn:ietf:params:oauth:token-type:jwt` subject (RFC 7523) may omit it. `typ` pins the
 * JWT's `typ` header, as an ID-JAG's `oauth-id-jag+jwt`.
 */
export type ExpectedOidcJwt = {
  /** The trusted issuer in its canonical form. */
  issuer: string;
  /**
   * The issuer as its own discovery document spells it, already checked to name the trusted issuer
   * (`fetchIssuerJwksWithStatus`). An IdP that writes its host in capitals or with `:443` signs the
   * same spelling into `iss`.
   */
  declaredIssuer?: string;
  audience: string;
  nowSeconds?: number;
  requireIat?: boolean;
  typ?: string;
};

const REFRESHABLE_JOSE_ERROR_CODES = new Set([
  'ERR_JWKS_NO_MATCHING_KEY',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
]);

export async function verifyExternalOidcJwtDetailed(
  token: string,
  jwks: JwksDocument,
  expected: ExpectedOidcJwt
): Promise<VerifyOidcJwtOutcome> {
  const normalizedExpectedIssuer = expected.issuer.replace(/\/+$/, '');
  const localJwks = createLocalJWKSet(jwks as unknown as JSONWebKeySet);

  try {
    const { payload, protectedHeader } = await jwtVerify(token, localJwks, {
      algorithms: SUPPORTED_ALGS,
      issuer: [
        normalizedExpectedIssuer,
        `${normalizedExpectedIssuer}/`,
        ...(expected.declaredIssuer === undefined ? [] : [expected.declaredIssuer]),
      ],
      audience: expected.audience,
      clockTolerance: OIDC_JWT_CLOCK_SKEW_SECONDS,
      ...(expected.typ !== undefined ? { typ: expected.typ } : {}),
      ...(expected.nowSeconds !== undefined
        ? { currentDate: new Date(expected.nowSeconds * 1000) }
        : {}),
    });

    if (
      typeof payload.iss !== 'string' ||
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      typeof payload.exp !== 'number' ||
      payload.aud === undefined ||
      (expected.requireIat === true && typeof payload.iat !== 'number')
    ) {
      return { ok: false, refreshable: false };
    }

    if (!CNSA_ALGS.has(protectedHeader.alg)) {
      console.log(
        JSON.stringify({
          event: 'uts.oidc.legacy_alg_used',
          direction: 'inbound',
          alg: protectedHeader.alg,
          issuer: normalizedExpectedIssuer,
        })
      );
    }

    return {
      ok: true,
      jwt: {
        header: {
          alg: protectedHeader.alg,
          ...(protectedHeader.kid !== undefined ? { kid: protectedHeader.kid } : {}),
          ...(protectedHeader.typ !== undefined ? { typ: protectedHeader.typ } : {}),
        },
        payload: payload as VerifiedOidcJwt['payload'],
      },
    };
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
        ? err.code
        : '';
    return { ok: false, refreshable: REFRESHABLE_JOSE_ERROR_CODES.has(code) };
  }
}

export async function verifyExternalOidcJwt(
  token: string,
  jwks: JwksDocument,
  expected: ExpectedOidcJwt
): Promise<VerifiedOidcJwt | null> {
  const outcome = await verifyExternalOidcJwtDetailed(token, jwks, expected);
  return outcome.ok ? outcome.jwt : null;
}
