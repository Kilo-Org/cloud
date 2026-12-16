/**
 * External OIDC JWT verification using Web Crypto (`crypto.subtle`) for Cloudflare Workers.
 * Supports RS256, ES256, and EdDSA (Ed25519).
 */

import type { JwkKey, JwksDocument } from './ssrf-jwks';

export type VerifiedOidcJwt = {
  header: { alg: string; kid?: string; typ?: string };
  payload: Record<string, unknown> & {
    iss: string;
    sub: string;
    aud: string | string[];
    exp: number;
    nbf?: number;
    iat?: number;
  };
};

const CLOCK_SKEW_SECONDS = 30;
const SUPPORTED_ALGS = new Set(['RS256', 'ES256', 'EdDSA']);

function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  try {
    const text = new TextDecoder().decode(base64UrlToBytes(segment));
    const parsed = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function importVerificationKey(jwk: JwkKey, alg: string): Promise<CryptoKey | null> {
  try {
    if (alg === 'RS256' && jwk.kty === 'RSA') {
      return await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );
    }
    if (alg === 'ES256' && jwk.kty === 'EC' && jwk.crv === 'P-256') {
      return await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
    }
    if (alg === 'EdDSA' && jwk.kty === 'OKP' && jwk.crv === 'Ed25519') {
      return await crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['verify']);
    }
    return null;
  } catch {
    return null;
  }
}

async function verifySignature(
  key: CryptoKey,
  alg: string,
  signingInput: Uint8Array,
  signature: Uint8Array
): Promise<boolean> {
  try {
    if (alg === 'RS256') {
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signingInput);
    }
    if (alg === 'ES256') {
      return await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        signature,
        signingInput
      );
    }
    if (alg === 'EdDSA') {
      return await crypto.subtle.verify('Ed25519', key, signature, signingInput);
    }
    return false;
  } catch {
    return false;
  }
}

export function audienceMatches(aud: unknown, expectedAudience: string): boolean {
  if (typeof aud === 'string') return aud === expectedAudience;
  if (Array.isArray(aud)) return aud.some(item => item === expectedAudience);
  return false;
}

export async function verifyExternalOidcJwt(
  token: string,
  jwks: JwksDocument,
  expected: { issuer: string; audience: string; nowSeconds?: number }
): Promise<VerifiedOidcJwt | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [rawHeader, rawPayload, rawSig] = parts;
  if (!rawHeader || !rawPayload || !rawSig) return null;

  const header = decodeJsonSegment(rawHeader);
  const payload = decodeJsonSegment(rawPayload);
  if (!header || !payload) return null;

  const alg = typeof header.alg === 'string' ? header.alg : null;
  if (!alg || !SUPPORTED_ALGS.has(alg)) return null;
  const kid = typeof header.kid === 'string' ? header.kid : undefined;

  const normalizedExpectedIssuer = expected.issuer.replace(/\/+$/, '');
  const tokenIssuer = typeof payload.iss === 'string' ? payload.iss.replace(/\/+$/, '') : null;
  if (tokenIssuer !== normalizedExpectedIssuer) return null;
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null;
  if (!audienceMatches(payload.aud, expected.audience)) return null;

  const nowSeconds = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds - CLOCK_SKEW_SECONDS) {
    return null;
  }
  if (typeof payload.nbf === 'number' && payload.nbf > nowSeconds + CLOCK_SKEW_SECONDS) {
    return null;
  }

  const candidates = jwks.keys.filter(key => {
    if (key.use !== undefined && key.use !== 'sig') return false;
    if (kid !== undefined && key.kid !== undefined && key.kid !== kid) return false;
    return true;
  });
  if (candidates.length === 0) return null;

  const signingInput = new TextEncoder().encode(`${rawHeader}.${rawPayload}`);
  let signature: Uint8Array;
  try {
    signature = base64UrlToBytes(rawSig);
  } catch {
    return null;
  }

  for (const jwk of candidates) {
    const cryptoKey = await importVerificationKey(jwk, alg);
    if (!cryptoKey) continue;
    if (await verifySignature(cryptoKey, alg, signingInput, signature)) {
      return {
        header: {
          alg,
          ...(kid !== undefined ? { kid } : {}),
          ...(typeof header.typ === 'string' ? { typ: header.typ } : {}),
        },
        payload: payload as VerifiedOidcJwt['payload'],
      };
    }
  }

  return null;
}
