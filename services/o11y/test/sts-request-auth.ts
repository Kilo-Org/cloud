// Test-only STS request credentials for route-behavior suites. Admission itself is covered by
// admin-auth.spec.ts; these helpers let a suite reach an admin route as the production sender.

import { ADMIN_ROUTES, O11Y_STS_AUDIENCE, type AdminRoute } from '../src/admin-middleware';
import { stsRouteToken } from '@kilocode/sts-contracts/testing';

/** A valid service token for the admin route `route`, from its first allowed workload. */
export async function o11yBearer(route: AdminRoute): Promise<string> {
  return await stsRouteToken(O11Y_STS_AUDIENCE, ADMIN_ROUTES[route]);
}
