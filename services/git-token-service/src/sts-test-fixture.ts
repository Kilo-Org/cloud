import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import { STS_ISSUERS, type BundleResult } from '@kilocode/sts-contracts';
import type { GitTokenServiceSecretName } from './secrets';

export type Ed25519TestKeyPair = {
  pair: CryptoKeyPair;
  publicJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  privateJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string; d: string };
};

/** Generates an Ed25519 key pair with JOSE-only OKP JWK members. */
export async function createEd25519KeyPair(): Promise<Ed25519TestKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('no key pair');
  const exported = await crypto.subtle.exportKey('jwk', pair.privateKey);
  if (
    exported instanceof ArrayBuffer ||
    typeof exported.x !== 'string' ||
    typeof exported.d !== 'string'
  ) {
    throw new Error('no JWK');
  }
  const { x, d } = exported;
  return {
    pair,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x },
    privateJwk: { kty: 'OKP', crv: 'Ed25519', x, d },
  };
}

/** Builds the JWKS document served for the STS signing key set. */
export function stsTestJwks(
  publicJwk: Ed25519TestKeyPair['publicJwk'],
  kid: string,
  metadata: Record<string, unknown> = { alg: 'EdDSA', use: 'sig' }
): { keys: Record<string, unknown>[] } {
  return { keys: [{ ...publicJwk, kid, ...metadata }] };
}

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

export type StsTestTokenOptions = {
  privateKey: CryptoKey;
  kid: string;
  audience: string;
  scope: string;
  environment?: keyof typeof STS_ISSUERS;
  now?: number;
  ttlSeconds?: number;
};

/** Signs an EdDSA `at+jwt` service token as the STS workload issuer would. */
export async function signStsTestToken({
  privateKey,
  kid,
  audience,
  scope,
  environment = 'development',
  now = Math.floor(Date.now() / 1000),
  ttlSeconds = 300,
}: StsTestTokenOptions): Promise<string> {
  const encode = (part: object) => base64Url(new TextEncoder().encode(JSON.stringify(part)));
  const input = `${encode({ typ: 'at+jwt', kid, alg: 'EdDSA' })}.${encode({
    iss: STS_ISSUERS[environment],
    exp: now + ttlSeconds,
    aud: audience,
    sub: 'service:web',
    client_id: 'web',
    iat: now,
    jti: crypto.randomUUID(),
    scope,
    req: 'web',
    env: environment,
  })}`;
  const signature = await crypto.subtle.sign(
    'Ed25519',
    privateKey,
    new TextEncoder().encode(input)
  );
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

function testBundle(workload: string, values: Record<string, string | undefined>) {
  const secrets: Record<string, { value: string; version: number }> = {};
  const missing: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) missing.push(name);
    else secrets[name] = { value, version: 1 };
  }
  return {
    status: 'ok',
    workload,
    environment: 'production',
    etag: '"test-bundle-fixture"',
    stale: false,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    secrets,
    missing,
  } satisfies BundleResult;
}

/**
 * The STS SecretsBroker fixture: the bundle the service reads and a mint that answers
 * `unavailable` unless a test supplies its own.
 */
export function testSts(
  values: Partial<Record<GitTokenServiceSecretName, string>>
): BundleBinding & MintBinding {
  return {
    getBundle: async () => testBundle('git-token-service', values),
    mintTokens: async () => ({ status: 'unavailable', retryAfterSeconds: 30 }),
  };
}
