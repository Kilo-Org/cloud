// Session-sync's erasure fixtures. The signer and token plumbing is shared test support from
// @kilocode/sts-contracts/testing; only the erasure-specific helpers live here.

import { STS_ISSUERS, STS_SESSION_SYNC_INTERNAL_CALL } from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { vi } from 'vitest';

export { testSigner, type TestSigner };

export const eraseStsConfig = {
  STS_ENVIRONMENT: 'production',
  STS_RESOURCE_ORIGIN: 'https://session-sync.test',
};

export function stubEraseKeySet(signer: TestSigner) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${STS_ISSUERS.production}/.well-known/jwks.json`)
        return Response.json(signer.jwks);
      return new Response('unexpected', { status: 599 });
    })
  );
}

export async function serviceAuthorization(
  signer: TestSigner,
  workload: string,
  scope: string,
  environment = 'production'
) {
  const token = await signToken(
    signer,
    serviceClaims({
      issuer: STS_ISSUERS.production,
      workload,
      audience: STS_SESSION_SYNC_INTERNAL_CALL.audience,
      scope,
      environment,
    })
  );
  return { authorization: `Bearer ${token}` };
}

export async function eraseAuthorization(
  signer: TestSigner,
  scope: string = STS_SESSION_SYNC_INTERNAL_CALL.scope
) {
  return serviceAuthorization(signer, 'web', scope);
}
