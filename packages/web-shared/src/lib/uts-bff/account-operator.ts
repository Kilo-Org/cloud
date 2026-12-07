import 'server-only';
import {
  createUtsAccountOperator,
  UTS_ENDPOINTS,
  type WebAuthorityHeartbeatRequest,
} from '@kilocode/uts-contracts';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { stsIssuerOfDeployment } from '@kilocode/web-shared/lib/sts-secret-transport';
import { utsBrowserSessionServingEnvironment } from './browser-session-config';
import { createUtsAuthorityHeartbeat, createUtsImportReadiness } from './account-import-readiness';
import { webAuthorityTransportConfig } from './web-authority-transport';

export const utsAccountOperator = createUtsAccountOperator({
  mint: request => stsServiceToken('production', request),
});

export function webMirrorAccountOperator() {
  const environment = utsBrowserSessionServingEnvironment();
  if (environment === 'production') return utsAccountOperator;
  const stsIssuer = stsIssuerOfDeployment(process.env, STS_URL);
  if (environment === null || stsIssuer === null) return null;
  return createUtsAccountOperator({
    issuer: UTS_ENDPOINTS[environment].issuer,
    mint: request => stsServiceTokenFrom(stsIssuer, request),
  });
}

export const utsImportAuthorityReady = createUtsImportReadiness(
  UTS_ENDPOINTS.production.issuer,
  request => stsServiceToken('production', request)
);

export async function sendUtsAuthorityHeartbeat(
  signal: AbortSignal,
  request: WebAuthorityHeartbeatRequest
) {
  const config = webAuthorityTransportConfig();
  if (!config) return 'refused' as const;
  return createUtsAuthorityHeartbeat(config.issuer, ({ scope }) => config.mint(scope))(
    signal,
    request
  );
}
