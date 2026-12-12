import 'server-only';
import { UTS_ENDPOINTS, type UtsEnvironment } from '@kilocode/uts-contracts';
import {
  localStsIssuer,
  stsCallerToken,
  stsServiceToken,
} from '@kilocode/web-shared/lib/sts-service-tokens';

/**
 * The issuer of `environment` and an STS mint for its `/internal/*` routes. Development mints from
 * the loopback STS a local run names in `STS_URL`, and has no connection without one.
 */
export function utsInternalConnection(environment: UtsEnvironment) {
  const issuer = UTS_ENDPOINTS[environment].issuer;
  if (environment !== 'development') {
    return {
      issuer,
      mint: (request: { audience: 'uts'; scope: string }) => stsServiceToken(environment, request),
    };
  }
  if (localStsIssuer() === null) return null;
  return {
    issuer,
    mint: (request: { audience: 'uts'; scope: string }) => stsCallerToken('development', request),
  };
}
