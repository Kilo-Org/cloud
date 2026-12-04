import 'server-only';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
} from '@kilocode/uts-contracts';
import { kiloApiBearerAcceptance } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { gatewayUtsDeployment } from '@kilocode/web-shared/lib/ai-gateway/gateway-uts-deployment';

function gatewayOAuthResource() {
  if (process.env.KILO_GATEWAY_OAUTH_DISCOVERY !== 'true') return null;
  if (!kiloApiBearerAcceptance(process.env.KILO_GATEWAY_BEARER_ACCEPT ?? '')?.uts) return null;
  return gatewayUtsDeployment();
}

export function handleGatewayProtectedResourceMetadata(): Response {
  const discovery = gatewayOAuthResource();
  if (discovery === null) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  return Response.json({
    resource: discovery.resource,
    authorization_servers: [discovery.transport.issuer],
    scopes_supported: [KILO_GATEWAY_INFERENCE_SCOPE],
    bearer_methods_supported: ['header'],
  });
}

export function withGatewayOAuthChallenge<T extends Response>(request: Request, refusal: T): T {
  if (refusal.status !== 401 || request.headers.has('authorization')) return refusal;
  const discovery = gatewayOAuthResource();
  if (discovery === null) return refusal;
  refusal.headers.set(
    'www-authenticate',
    `Bearer resource_metadata="${discovery.resource}${UTS_PROTECTED_RESOURCE_METADATA_PATH}"`
  );
  refusal.headers.set('cache-control', 'no-store');
  return refusal;
}
