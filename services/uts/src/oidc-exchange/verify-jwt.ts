/**
 * External OIDC JWT verification via `jose` (`createLocalJWKSet` + `jwtVerify`), matching
 * `services/uts/src/signin/providers/exchange.ts`.
 */

import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from 'jose';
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

const CLOCK_SKEW_SECONDS = 30;
const SUPPORTED_ALGS = ['RS256', 'ES256', 'EdDSA'];

export async function verifyExternalOidcJwt(
  token: string,
  jwks: JwksDocument,
  expected: { issuer: string; audience: string; nowSeconds?: number }
): Promise<VerifiedOidcJwt | null> {
  const normalizedExpectedIssuer = expected.issuer.replace(/\/+$/, '');
  const localJwks = createLocalJWKSet(jwks as unknown as JSONWebKeySet);

  try {
    const { payload, protectedHeader } = await jwtVerify(token, localJwks, {
      algorithms: SUPPORTED_ALGS,
      issuer: [normalizedExpectedIssuer, `${normalizedExpectedIssuer}/`],
      audience: expected.audience,
      clockTolerance: CLOCK_SKEW_SECONDS,
      ...(expected.nowSeconds !== undefined
        ? { currentDate: new Date(expected.nowSeconds * 1000) }
        : {}),
    });

    if (
      typeof payload.iss !== 'string' ||
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      typeof payload.exp !== 'number' ||
      payload.aud === undefined
    ) {
      return null;
    }

    return {
      header: {
        alg: protectedHeader.alg,
        ...(protectedHeader.kid !== undefined ? { kid: protectedHeader.kid } : {}),
        ...(protectedHeader.typ !== undefined ? { typ: protectedHeader.typ } : {}),
      },
      payload: payload as VerifiedOidcJwt['payload'],
    };
  } catch {
    return null;
  }
}
