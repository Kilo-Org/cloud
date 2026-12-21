// Test-only STS request credentials for route-behavior suites. Admission itself is covered by
// auth.test.ts; these helpers let a suite reach a governed route as the production sender does.

import { Hono } from 'hono';
import {
  AUTO_ROUTING_BENCHMARK_STS_AUDIENCE,
  ROUTE_CONTRACTS,
  authMiddleware,
  routeFamily,
} from '../auth';
import { STS_ENV, stsServiceToken } from '@kilocode/sts-contracts/testing';

export {
  STS_ENV,
  STS_ISSUER,
  STS_JWKS_URL,
  stsJwks,
  stsOnlyFetch,
} from '@kilocode/sts-contracts/testing';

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
  return await stsServiceToken({
    workload: contract.workloads[0],
    audience: AUTO_ROUTING_BENCHMARK_STS_AUDIENCE,
    scope: contract.scope,
  });
}
