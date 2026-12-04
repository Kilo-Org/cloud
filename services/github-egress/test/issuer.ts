import {
  GITHUB_EGRESS_GIT_AUDIENCE,
  GITHUB_EGRESS_REST_AUDIENCE,
  type GitHubEgressAudience,
} from '@kilocode/github-egress-client/contract';
import type { StsEnvironment } from '@kilocode/sts-contracts';
import { createVerifier, type JwksSource } from '@kilocode/verify';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import type { EgressVerifier } from '../src/egress';

export const TEST_ISSUER = 'https://sts.test';
export const TEST_ENVIRONMENT: StsEnvironment = 'production';

export type TestIssuer = {
  issuer: string;
  environment: StsEnvironment;
  kid: string;
  key: CryptoKey;
  jwks: JwksSource;
};

export async function testIssuer(
  url: string = TEST_ISSUER,
  environment: StsEnvironment = TEST_ENVIRONMENT
): Promise<TestIssuer> {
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

/** One verifier per audience, as the process builds them. */
export function verifiersFor(issuer: TestIssuer): EgressVerifier[] {
  const audiences: GitHubEgressAudience[] = [
    GITHUB_EGRESS_REST_AUDIENCE,
    GITHUB_EGRESS_GIT_AUDIENCE,
  ];
  return audiences.map(audience => ({
    issuer: issuer.issuer,
    environment: issuer.environment,
    audience,
    verifier: createVerifier({
      audience,
      environment: issuer.environment,
      resourceMetadataUrl: 'https://egress.example.com/.well-known/oauth-protected-resource',
      sts: { issuer: issuer.issuer, jwks: issuer.jwks },
    }),
  }));
}

export type TokenOptions = {
  caller: string;
  audience: GitHubEgressAudience;
  /** Defaults to `<audience>:<caller>`. */
  scope?: string;
  /** The client id and `sub` subject by default equal `caller`. */
  clientId?: string;
  /** Seconds after now; default 300, the STS service-token lifetime. */
  expiresIn?: number;
  /** Seconds before now; shifts `iat` with it to keep the 300 s lifetime. */
  expiredSecondsAgo?: number;
};

/** A signed STS service token for the test issuer. */
export async function serviceToken(issuer: TestIssuer, options: TokenOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const clientId = options.clientId ?? options.caller;
  const iat = options.expiredSecondsAgo === undefined ? now : now - options.expiredSecondsAgo - 300;
  const exp =
    options.expiredSecondsAgo === undefined
      ? now + (options.expiresIn ?? 300)
      : now - options.expiredSecondsAgo;
  return await new SignJWT({
    iss: issuer.issuer,
    exp,
    aud: options.audience,
    sub: `service:${clientId}`,
    client_id: clientId,
    iat,
    jti: crypto.randomUUID(),
    scope: options.scope ?? `${options.audience}:${options.caller}`,
    req: clientId,
    env: issuer.environment,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: issuer.kid })
    .sign(issuer.key);
}
