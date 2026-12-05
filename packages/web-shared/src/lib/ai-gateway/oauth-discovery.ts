import 'server-only';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  gatewayEndpointResource,
} from '@kilocode/uts-contracts';
import { kiloApiBearerAcceptance } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { gatewayUtsDeployment } from '@kilocode/web-shared/lib/ai-gateway/gateway-uts-deployment';

const ENDPOINT_METADATA_PREFIX = `${UTS_PROTECTED_RESOURCE_METADATA_PATH}/`;

function gatewayOAuthResource() {
  if (process.env.KILO_GATEWAY_OAUTH_DISCOVERY !== 'true') return null;
  if (!kiloApiBearerAcceptance(process.env.KILO_GATEWAY_BEARER_ACCEPT ?? '')?.uts) return null;
  return gatewayUtsDeployment();
}

/**
 * The RFC 9728 document the request's well-known URL names: the gateway origin itself at
 * `/.well-known/oauth-protected-resource`, and an inference endpoint at the same path with the
 * endpoint's path appended (RFC 9728 section 3.1). The `resource` is that exact URL (section 3.3),
 * taken from the canonical origin and the registered endpoint paths, never from a request header.
 * Any other path is not a resource the gateway serves.
 */
export function handleGatewayProtectedResourceMetadata(request: Request): Response {
  const discovery = gatewayOAuthResource();
  if (discovery === null) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  const { pathname } = new URL(request.url);
  const resource =
    pathname === UTS_PROTECTED_RESOURCE_METADATA_PATH
      ? discovery.resource
      : pathname.startsWith(ENDPOINT_METADATA_PREFIX)
        ? gatewayEndpointResource(
            discovery.transport.environment,
            pathname.slice(UTS_PROTECTED_RESOURCE_METADATA_PATH.length)
          )
        : null;
  if (resource === null) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  return Response.json({
    resource,
    authorization_servers: [discovery.transport.issuer],
    scopes_supported: [KILO_GATEWAY_INFERENCE_SCOPE],
    bearer_methods_supported: ['header'],
  });
}

export function withGatewayOAuthChallenge<T extends Response>(request: Request, refusal: T): T {
  if (refusal.status !== 401 || request.headers.has('authorization')) return refusal;
  const discovery = gatewayOAuthResource();
  if (discovery === null) return refusal;
  const { pathname } = new URL(request.url);
  // RFC 9728 sections 3.1 and 3.3: the metadata URL appends this endpoint's path, and the document
  // it serves names exactly this URL. Only a registered endpoint has such a document; anything
  // else keeps its refusal untouched.
  if (gatewayEndpointResource(discovery.transport.environment, pathname) === null) return refusal;
  refusal.headers.set(
    'www-authenticate',
    `Bearer resource_metadata="${discovery.resource}${UTS_PROTECTED_RESOURCE_METADATA_PATH}${pathname}"`
  );
  refusal.headers.set('cache-control', 'no-store');
  return refusal;
}
