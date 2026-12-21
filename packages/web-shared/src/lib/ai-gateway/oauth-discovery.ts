import 'server-only';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  UTS_THIRD_PARTY_OAUTH_DOCS_URL,
  gatewayEndpointResource,
  gatewayProtectedResourceScopes,
} from '@kilocode/uts-contracts';
import { gatewayUtsDeployment } from '@kilocode/web-shared/lib/ai-gateway/gateway-uts-deployment';

const ENDPOINT_METADATA_PREFIX = `${UTS_PROTECTED_RESOURCE_METADATA_PATH}/`;

function gatewayOAuthResource() {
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
  let resource: string | null = null;
  let scopesSupported: readonly string[] | null = null;
  if (pathname === UTS_PROTECTED_RESOURCE_METADATA_PATH) {
    resource = discovery.resource;
    scopesSupported = [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_PROFILE_READ_SCOPE];
  } else if (pathname.startsWith(ENDPOINT_METADATA_PREFIX)) {
    const endpointPath = pathname.slice(UTS_PROTECTED_RESOURCE_METADATA_PATH.length);
    resource = gatewayEndpointResource(discovery.transport.environment, endpointPath);
    scopesSupported = gatewayProtectedResourceScopes(endpointPath);
  }
  if (resource === null || scopesSupported === null) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  return Response.json({
    resource,
    authorization_servers: [discovery.transport.issuer],
    scopes_supported: [...scopesSupported],
    bearer_methods_supported: ['header'],
    resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
  });
}

/**
 * The RFC 9728 metadata URL for a refusal on `request`, or null when the request is not the
 * canonical resource itself.
 *
 * RFC 9728 section 3.3: the client may use the document only when its `resource` is identical to
 * the URL the client used. So the challenge is only advertised for the exact registered endpoint
 * on the configured origin, with no query (UTS names no query-bearing resource either), and never
 * for a request relayed from another host: a rewrite keeps the client's host in `x-forwarded-host`
 * (or `host`), and a conflicting signal means the client's URL was not this resource. The URL
 * itself is built from the configured origin and the registered path, never from a header.
 */
function gatewayOAuthMetadataUrl(request: Request): string | null {
  const discovery = gatewayOAuthResource();
  if (discovery === null) return null;
  const url = new URL(request.url);
  // `URL.search` is empty for an explicit trailing `?` too, so check the raw URL for the delimiter
  // and compare the whole URL with the canonical target: a query, an empty query delimiter and a
  // fragment all keep the refusal, and the comparison pins the origin as well.
  if (request.url.includes('?') || url.href !== `${discovery.resource}${url.pathname}`) return null;
  if (gatewayEndpointResource(discovery.transport.environment, url.pathname) === null) return null;
  const canonicalHost = new URL(discovery.resource).host.toLowerCase();
  for (const name of ['x-forwarded-host', 'host']) {
    const host = request.headers.get(name);
    if (host !== null && host.toLowerCase() !== canonicalHost) return null;
  }
  return `${discovery.resource}${UTS_PROTECTED_RESOURCE_METADATA_PATH}${url.pathname}`;
}

export function withGatewayOAuthChallenge<T extends Response>(request: Request, refusal: T): T {
  if (refusal.status !== 401 || request.headers.has('authorization')) return refusal;
  const metadataUrl = gatewayOAuthMetadataUrl(request);
  if (metadataUrl === null) return refusal;
  refusal.headers.set('www-authenticate', `Bearer resource_metadata="${metadataUrl}"`);
  refusal.headers.set('cache-control', 'no-store');
  return refusal;
}
