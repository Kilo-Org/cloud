// Test-only STS request credentials for route-behavior suites. Admission itself is covered by
// session-access-invalidate-auth.test.ts; these helpers let a suite reach the route as the
// production sender does.

import {
  SESSION_ACCESS_INVALIDATE_SCOPE,
  SESSION_INGEST_STS_AUDIENCE,
} from '../session-access-invalidate-auth';
import { stsServiceToken } from '@kilocode/sts-contracts/testing';

export {
  STS_ENV,
  STS_ISSUER,
  STS_JWKS_URL,
  stsJwks,
  stsOnlyFetch,
} from '@kilocode/sts-contracts/testing';

/** A valid `web` service token for `POST /internal/session-access/invalidate`. */
export async function invalidateBearer(): Promise<string> {
  return await stsServiceToken({
    workload: 'web',
    audience: SESSION_INGEST_STS_AUDIENCE,
    scope: SESSION_ACCESS_INVALIDATE_SCOPE,
  });
}
