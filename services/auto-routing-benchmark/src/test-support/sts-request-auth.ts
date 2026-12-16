// Test-only STS request credentials for route-behavior suites. Admission itself is covered by
// auth.test.ts; these helpers let a suite reach a governed route as the production sender does.

import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { Hono } from 'hono';
import {
  AUTO_ROUTING_BENCHMARK_STS_AUDIENCE,
  ROUTE_CONTRACTS,
  authMiddleware,
  routeFamily,
} from '../auth';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

export const STS_ISSUER = STS_ISSUERS.production;
export const STS_JWKS_URL = `${STS_ISSUER}/.well-known/jwks.json`;

let signerPromise: Promise<TestSigner> | undefined;

function signer(): Promise<TestSigner> {
  return (signerPromise ??= testSigner());
}

/** A deployment setting that pins the production STS, as production configures it. */
export const STS_ENV = {
  STS_ENVIRONMENT: 'production',
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
} as const;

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

/**
 * Warm this module's auth verifier with the test key set, so a suite's own fetch stubs never
 * have to answer the issuer. Call from `beforeEach` after `vi.stubGlobal('fetch', stsOnlyFetch)`.
 */
export async function warmStsVerifier(): Promise<void> {
  const hono = new Hono<{ Bindings: Env }>();
  hono.use('*', authMiddleware);
  hono.get('/admin/runs', c => c.json({ ok: true }));
  await hono.request(
    'https://bench.example.com/admin/runs',
    { headers: { authorization: `Bearer ${await stsBearer('GET', '/admin/runs')}` } },
    STS_ENV,
    {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
    }
  );
}

/** A valid service token for the governed `method path`, or undefined when it is ungoverned. */
export async function stsBearer(method: string, path: string): Promise<string | undefined> {
  const family = routeFamily(method, path);
  if (family === null) return undefined;
  const contract = ROUTE_CONTRACTS[family];
  return await signToken(
    await signer(),
    serviceClaims({
      issuer: STS_ISSUER,
      workload: contract.workloads[0],
      audience: AUTO_ROUTING_BENCHMARK_STS_AUDIENCE,
      scope: contract.scope,
    })
  );
}
