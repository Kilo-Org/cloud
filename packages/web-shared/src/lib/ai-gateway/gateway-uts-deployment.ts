import 'server-only';
import {
  KILO_GATEWAY_AUDIENCE,
  UTS_FEED_HTTPS_WORKLOADS,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { utsEnvironmentTransport } from '@kilocode/web-shared/lib/user/uts-environment-transport';

export function gatewayUtsDeployment(audience: string = KILO_GATEWAY_AUDIENCE) {
  const config = utsEnvironmentTransport();
  if (config.status === 'unconfigured') return null;
  const { transport } = config;
  const resource = resourceOriginOf(transport.environment, audience);
  if (!resource || !UTS_FEED_HTTPS_WORKLOADS[transport.environment].includes('ai-gateway')) {
    return null;
  }
  return { resource, transport };
}
