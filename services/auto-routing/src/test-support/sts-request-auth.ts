// Test-only STS request credentials for route-behavior suites. Admission itself is covered by
// auth.test.ts; these helpers let a suite reach a governed route as the production sender does.

import { AUTO_ROUTING_STS_AUDIENCE, ROUTE_CONTRACTS, routeFamily } from '../auth';
import { stsServiceToken } from '@kilocode/sts-contracts/testing';

export { STS_ENV, STS_ISSUER, STS_JWKS_URL, stsJwks } from '@kilocode/sts-contracts/testing';

/** A valid service token for the governed `method path`, or undefined when it is ungoverned. */
export async function stsBearer(method: string, path: string): Promise<string | undefined> {
  const family = routeFamily(method, path);
  if (family === null) return undefined;
  const contract = ROUTE_CONTRACTS[family];
  return await stsServiceToken({
    workload: contract.workloads[0],
    audience: AUTO_ROUTING_STS_AUDIENCE,
    scope: contract.scope,
  });
}
