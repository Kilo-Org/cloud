import 'server-only';
import { UTS_ENDPOINTS, type UtsEnvironment } from '@kilocode/uts-contracts';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';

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
  const localSts = process.env.STS_URL;
  const localUrl = localSts === undefined ? null : URL.parse(localSts);
  if (
    !localUrl ||
    localUrl.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(localUrl.hostname)
  )
    return null;
  return {
    issuer,
    mint: (request: { audience: 'uts'; scope: string }) =>
      stsServiceTokenFrom(localUrl.origin, request),
  };
}
