import 'server-only';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  UTS_THIRD_PARTY_OAUTH_DOCS_URL,
  gatewayEndpointResource,
  gatewayProtectedResourceScopes,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { gatewayUtsDeployment } from '@kilocode/web-shared/lib/ai-gateway/gateway-uts-deployment';

const productionAiGatewayOrigin = resourceOriginOf('production', KILO_GATEWAY_AUDIENCE);
if (productionAiGatewayOrigin === null) {
  throw new Error('UTS_RESOURCE_ORIGINS names no production AI gateway origin');
}

/** The production AI gateway origin registered in `@kilocode/uts-contracts`. */
export const PRODUCTION_AI_GATEWAY_ORIGIN = productionAiGatewayOrigin;

function gatewayOAuthResource() {
  return gatewayUtsDeployment();
}

/** The RFC 9728 protected-resource metadata URL for `path` on `origin`. */
export function gatewayProtectedResourceMetadataUrl(origin: string, path = ''): string {
  return `${origin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}${path}`;
}

/** The RFC 9728 protected-resource metadata document served for `resource`. */
export function gatewayProtectedResourceMetadataResponse(
  resource: string,
  authorizationServers: readonly string[],
  scopesSupported: readonly string[],
  init?: ResponseInit
): Response {
  return Response.json(
    {
      resource,
      authorization_servers: [...authorizationServers],
      scopes_supported: [...scopesSupported],
      bearer_methods_supported: ['header'],
      resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
    },
    init
  );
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
  const metadataPath = new URL(gatewayProtectedResourceMetadataUrl(discovery.resource)).pathname;
  let resource: string | null = null;
  let scopesSupported: readonly string[] | null = null;
  if (pathname === metadataPath) {
    resource = discovery.resource;
    scopesSupported = [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_PROFILE_READ_SCOPE];
  } else if (pathname.startsWith(`${metadataPath}/`)) {
    const endpointPath = pathname.slice(metadataPath.length);
    resource = gatewayEndpointResource(discovery.transport.environment, endpointPath);
    scopesSupported = gatewayProtectedResourceScopes(endpointPath);
  }
  if (resource === null || scopesSupported === null) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  return gatewayProtectedResourceMetadataResponse(
    resource,
    [discovery.transport.issuer],
    scopesSupported
  );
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
  return gatewayProtectedResourceMetadataUrl(discovery.resource, url.pathname);
}

export function withGatewayOAuthChallenge<T extends Response>(request: Request, refusal: T): T {
  if (refusal.status !== 401 || request.headers.has('authorization')) return refusal;
  const metadataUrl = gatewayOAuthMetadataUrl(request);
  if (metadataUrl === null) return refusal;
  refusal.headers.set('www-authenticate', `Bearer resource_metadata="${metadataUrl}"`);
  refusal.headers.set('cache-control', 'no-store');
  return refusal;
}
