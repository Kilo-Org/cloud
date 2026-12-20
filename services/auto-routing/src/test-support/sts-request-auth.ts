// Test-only STS request credentials for route-behavior suites. Admission itself is covered by
// auth.test.ts; these helpers let a suite reach a governed route as the production sender does.

import { AUTO_ROUTING_STS_AUDIENCE, ROUTE_CONTRACTS, routeFamily } from '../auth';
import { stsRouteBearer } from '@kilocode/sts-contracts/testing';

/** A valid service token for the governed `method path`, or undefined when it is ungoverned. */
export async function stsBearer(method: string, path: string): Promise<string | undefined> {
  return await stsRouteBearer({
    method,
    path,
    audience: AUTO_ROUTING_STS_AUDIENCE,
    contracts: ROUTE_CONTRACTS,
    routeFamily,
  });
}
