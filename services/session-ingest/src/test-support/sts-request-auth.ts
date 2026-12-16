// Test-only STS request credentials for route-behavior suites. Admission itself is covered by
// session-access-invalidate-auth.test.ts; these helpers let a suite reach the route as the
// production sender does.

import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  SESSION_ACCESS_INVALIDATE_SCOPE,
  SESSION_INGEST_STS_AUDIENCE,
} from '../session-access-invalidate-auth';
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

/** A valid `web` service token for `POST /internal/session-access/invalidate`. */
export async function invalidateBearer(): Promise<string> {
  return await signToken(
    await signer(),
    serviceClaims({
      issuer: STS_ISSUER,
      workload: 'web',
      audience: SESSION_INGEST_STS_AUDIENCE,
      scope: SESSION_ACCESS_INVALIDATE_SCOPE,
    })
  );
}
