// Test-only STS stand-in: an Ed25519 key, its key set at the production issuer, and service tokens
// shaped as STS signs them (services/sts/src/dos/TokenSignerDO.ts). Tokens are verified against
// the real `STS_SCOPE_REGISTRY`.
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner as createTestSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { vi } from 'vitest';

export type { TestSigner };

export function testSigner(kid = 'test-kid'): Promise<TestSigner> {
  return createTestSigner(kid);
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
  const claims = serviceClaims({
    issuer: overrides.iss ?? STS_ISSUERS.production,
    workload,
    audience: overrides.aud ?? 'cloud-agent-next',
    scope: overrides.scope ?? 'cloud-agent-next:streams.close',
    environment: overrides.env ?? 'production',
    issuedAt: Math.floor(Date.now() / 1000) - (overrides.expired ? 3600 : 0),
  });
  return `Bearer ${await signToken(signer, claims)}`;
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
