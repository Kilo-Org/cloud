// Test-only STS stand-in: an Ed25519 key, its key set at the production issuer, and service tokens
// shaped as STS signs them (services/sts/src/dos/TokenSignerDO.ts). Tokens are verified against
// the real `STS_SCOPE_REGISTRY`.
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { vi } from 'vitest';

export type TestSigner = { kid: string; privateKey: CryptoKey; jwks: { keys: JsonWebKey[] } };

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function encodeJson(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

export async function testSigner(kid = 'test-kid'): Promise<TestSigner> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: pair.privateKey,
    jwks: {
      keys: [{ kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid, alg: 'EdDSA', use: 'sig' } as JsonWebKey],
    },
  };
}

export type TokenOverrides = {
  workload?: string;
  scope?: string;
  aud?: string;
  env?: string;
  iss?: string;
  expired?: boolean;
};

/** `Bearer <jwt>` for a service token of `workload` (default `web`). */
export async function serviceToken(signer: TestSigner, overrides: TokenOverrides = {}) {
  const workload = overrides.workload ?? 'web';
  const iat = Math.floor(Date.now() / 1000) - (overrides.expired ? 3600 : 0);
  const claims = {
    iss: overrides.iss ?? STS_ISSUERS.production,
    sub: `service:${workload}`,
    client_id: workload,
    req: workload,
    env: overrides.env ?? 'production',
    aud: overrides.aud ?? 'cloud-agent-next',
    scope: overrides.scope ?? 'cloud-agent-next:streams.close',
    jti: crypto.randomUUID(),
    iat,
    exp: iat + 300,
  };
  const input = `${encodeJson({ alg: 'EdDSA', typ: 'at+jwt', kid: signer.kid })}.${encodeJson(claims)}`;
  const signature = await crypto.subtle.sign(
    'Ed25519',
    signer.privateKey,
    new TextEncoder().encode(input)
  );
  return `Bearer ${input}.${base64url(new Uint8Array(signature))}`;
}

/** Serves `signer`'s key set at the production issuer; `up: false` answers it with 500. */
export function stubKeySet(signer: TestSigner, { up = true }: { up?: boolean } = {}) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (up && url === `${STS_ISSUERS.production}/.well-known/jwks.json`) {
      return Response.json(signer.jwks);
    }
    return new Response('unavailable', { status: 500 });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
