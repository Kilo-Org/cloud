// Test-only STS request credentials for route-behavior suites. Admission itself is covered by
// admin-auth.spec.ts; these helpers let a suite reach an admin route as the production sender.

import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { ADMIN_ROUTES, O11Y_STS_AUDIENCE, type AdminRoute } from '../src/admin-middleware';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

export const STS_ISSUER = STS_ISSUERS.production;
export const STS_JWKS_URL = `${STS_ISSUER}/.well-known/jwks.json`;

/** A deployment setting that pins the production STS, as production configures it. */
export const STS_ENV = {
  STS_ENVIRONMENT: 'production',
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
} as const;

let signerPromise: Promise<TestSigner> | undefined;

function signer(): Promise<TestSigner> {
  return (signerPromise ??= testSigner());
}

/** The test key set for the STS issuer, or undefined when `input` is another URL. */
export async function stsJwks(input: RequestInfo | URL): Promise<Response | undefined> {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== STS_JWKS_URL) return undefined;
  return Response.json((await signer()).jwks);
}

/** A fetch stub that serves the test key set and refuses everything else. */
export async function stsOnlyFetch(input: RequestInfo | URL): Promise<Response> {
  return (await stsJwks(input)) ?? new Response('unexpected', { status: 599 });
}

/** A valid service token for the admin route `route`, from its first allowed workload. */
export async function o11yBearer(route: AdminRoute): Promise<string> {
  const contract = ADMIN_ROUTES[route];
  return await signToken(
    await signer(),
    serviceClaims({
      issuer: STS_ISSUER,
      workload: contract.workloads[0],
      audience: O11Y_STS_AUDIENCE,
      scope: contract.scope,
    })
  );
}
