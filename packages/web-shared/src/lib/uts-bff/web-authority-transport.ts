import 'server-only';
import { UTS_ENDPOINTS, UTS_INTERNAL_AUDIENCE } from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsBrowserSessionServingEnvironment } from './browser-session-config';

export function webAuthorityEnvironment() {
  const environment = utsBrowserSessionServingEnvironment();
  return environment === 'production' || environment === 'staging' ? environment : null;
}

export function webAuthorityTransportConfig() {
  const environment = webAuthorityEnvironment();
  if (environment === null) return null;
  return {
    issuer: UTS_ENDPOINTS[environment].issuer,
    mint: (scope: string) =>
      stsServiceToken(environment, { audience: UTS_INTERNAL_AUDIENCE, scope }),
  };
}
