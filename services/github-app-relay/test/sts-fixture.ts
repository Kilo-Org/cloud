import {
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
} from '@kilocode/sts-contracts';
import { createVerifier, type JwksSource } from '@kilocode/verify';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import type { StsVerifier } from '../src/relay';

export const PRODUCTION_ISSUER = 'https://sts.test';
export const DEVELOPMENT_ISSUER = 'https://sts-development.test';

export type Issuer = {
  issuer: string;
  environment: 'development' | 'production';
  kid: string;
  key: CryptoKey;
  jwks: JwksSource;
};

export async function createIssuer(
  url: string,
  environment: Issuer['environment']
): Promise<Issuer> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(jwk);
  const body = { keys: [{ ...jwk, kid, alg: 'EdDSA', use: 'sig' }] };
  return {
    issuer: url,
    environment,
    kid,
    key: privateKey,
    jwks: async () => ({ body, age: 0, oldestAge: 0 }),
  };
}

export async function stsToken(
  from: Issuer,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    iss: from.issuer,
    exp: now + 300,
    aud: STS_GITHUB_APP_RELAY_STS_MINT.audience,
    sub: `service:${STS_INTERNAL_WORKLOAD}`,
    client_id: STS_INTERNAL_WORKLOAD,
    iat: now,
    jti: crypto.randomUUID(),
    scope: STS_GITHUB_APP_RELAY_STS_MINT.scope,
    req: STS_INTERNAL_WORKLOAD,
    env: from.environment,
    ...overrides,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: from.kid })
    .sign(from.key);
}

export function verifierOf(from: Issuer): StsVerifier {
  return {
    issuer: from.issuer,
    environment: from.environment,
    verifier: createVerifier({
      audience: STS_GITHUB_APP_RELAY_STS_MINT.audience,
      environment: from.environment,
      resourceMetadataUrl: 'https://github-app-relay.test/.well-known/oauth-protected-resource',
      sts: { issuer: from.issuer, jwks: from.jwks },
    }),
  };
}

export function stsAppAssertion(
  nowMs: number,
  claims: Record<string, unknown> = {},
  alg = 'RS256'
): string {
  const nowSeconds = Math.floor(nowMs / 1000);
  const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: STS_GITHUB_APP_RELAY.clientId,
      iat: nowSeconds - 60,
      exp: nowSeconds + 540,
      ...claims,
    })
  ).toString('base64url');
  return `Bearer ${header}.${payload}.synthetic_signature`;
}
