import type { RuntimeProxyAttestationAudience } from '@kilocode/worker-utils/runtime-proxy-attestation';

export type RuntimeCredentialProxyTargets = {
  backendBaseUrl: string;
  providerBaseUrl: string;
  sessionIngestBaseUrl: string;
};

export type RuntimeCredentialProxyRoute = 'backend' | 'provider' | 'ingest' | 'exa';

type ResolveRuntimeCredentialProxyRouteInput = {
  targets: RuntimeCredentialProxyTargets;
  route: RuntimeCredentialProxyRoute;
  method: string;
  pathname: string;
  search: string;
  kiloSessionId: string;
  organizationId?: string;
  contentType?: string | null;
  bodyText?: string;
};

const ID = /^[A-Za-z0-9_-]{1,256}$/;
const ORGANIZATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Decodes a facade pathname once. An accepted result never contains `%`, so
 * checking it again returns the same value without decoding it a second time.
 */
function safePathname(value: string): string | null {
  if (!value.startsWith('/') || value.includes('\\') || /%(?:2f|5c)/i.test(value)) return null;
  let decoded = value;
  if (value.includes('%')) {
    try {
      decoded = decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  if (
    decoded.includes('%') ||
    decoded.includes('\\') ||
    decoded.includes('//') ||
    decoded.split('/').some(segment => segment === '.' || segment === '..')
  ) {
    return null;
  }
  return decoded;
}

function targetUrl(base: string, pathname: string, search: string): URL | null {
  try {
    const url = new URL(base);
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${pathname}`;
    url.search = search;
    return url;
  } catch {
    return null;
  }
}

function isAllowedBackendRoute(
  method: string,
  path: string,
  organizationId: string | undefined
): boolean {
  if (method === 'GET') {
    if (
      [
        '/api/user',
        '/api/profile',
        '/api/profile/balance',
        '/api/defaults',
        '/api/users/notifications',
      ].includes(path)
    ) {
      return true;
    }
    const match =
      /^\/api\/organizations\/([A-Za-z0-9._-]+)\/(models|defaults|modes|browser-policy)$/.exec(
        path
      );
    return match !== null && match[1] === organizationId;
  }
  return (
    method === 'POST' &&
    organizationId !== undefined &&
    path === `/api/organizations/${organizationId}/models/validate`
  );
}

function isAllowedProviderRoute(
  method: string,
  path: string,
  organizationId: string | undefined
): boolean {
  if (path === '/models') return method === 'GET';
  if (path === '/models/validate') return method === 'POST';
  if (method === 'GET') {
    const match = /^\/organizations\/([A-Za-z0-9._-]+)\/models$/.exec(path);
    return match !== null && organizationId !== undefined && match[1] === organizationId;
  }
  return (
    method === 'POST' &&
    [
      '/chat/completions',
      '/messages',
      '/responses',
      '/embeddings',
      '/v1/chat/completions',
      '/v1/responses',
    ].includes(path)
  );
}

const gatewayInferencePath =
  /^\/api\/(?:openrouter|gateway)\/(?:v1\/)?(chat\/completions|messages|responses|embeddings)$/;

export function runtimeProxyGatewayInferencePath(
  route: RuntimeCredentialProxyRoute,
  method: string,
  path: string
): string | null {
  if (route !== 'provider' || method !== 'POST') return null;
  const match = gatewayInferencePath.exec(path);
  return match ? `/api/v1/${match[1]}` : null;
}

const ORGANIZATION_MODEL_CATALOG_PATH =
  /^\/api\/(?:openrouter|gateway)\/(?:api\/)?organizations\/[A-Za-z0-9._-]+\/models$/;

/**
 * The attestation plane that authenticates the upstream endpoint, which is not
 * always the plane of the upstream host. The gateway app serves the
 * organization model catalog with the shared web (kilo-api) tRPC context, so a
 * provider-facade request to it must carry a kilo-api attestation.
 */
function attestationAudience(
  route: RuntimeCredentialProxyRoute,
  path: string
): RuntimeProxyAttestationAudience {
  if (route === 'backend') return 'kilo-api';
  if (route === 'ingest') return 'session-ingest';
  if (route === 'provider' && ORGANIZATION_MODEL_CATALOG_PATH.test(path)) return 'kilo-api';
  return 'kilo-gateway';
}

export type RuntimeCredentialProxyPath = {
  /** The decoded pathname; pass it to the route resolvers. */
  path: string;
  /** The service that verifies the forwarded bearer and attestation for `path`. */
  audience: RuntimeProxyAttestationAudience;
};

/**
 * Decodes and checks a facade pathname once, then selects its attestation
 * audience from that decoded path. The route resolvers apply their allowlists
 * to the same `path`, so the destination token and the upstream always agree.
 * Returns null for a pathname that no resolver can accept.
 */
export function classifyRuntimeCredentialProxyPath(
  route: RuntimeCredentialProxyRoute,
  pathname: string
): RuntimeCredentialProxyPath | null {
  const path = safePathname(pathname);
  return path === null ? null : { path, audience: attestationAudience(route, path) };
}

function logicalProviderPath(pathname: string, organizationId: string | undefined): string | null {
  const prefix = ['/api/openrouter', '/api/gateway'].find(value =>
    pathname.startsWith(`${value}/`)
  );
  if (!prefix) return null;
  // Kilo v1 appends /api/organizations/<org> to its configured provider base.
  // Normalize that catalog alias before applying the same session-org allowlist.
  const path = pathname.slice(prefix.length).replace(/^\/api\/organizations\//, '/organizations/');
  if (path.startsWith('/v1/') && prefix !== '/api/gateway') return null;
  return isAllowedProviderRoute('GET', path, organizationId) ||
    isAllowedProviderRoute('POST', path, organizationId)
    ? path
    : null;
}

export const EXA_PROXY_PATHS = [
  '/api/exa/search',
  '/api/exa/contents',
  '/api/exa/findSimilar',
  '/api/exa/answer',
  '/api/exa/context',
] as const;

const exaProxyPathSet: ReadonlySet<string> = new Set(EXA_PROXY_PATHS);

function isAllowedExaRoute(method: string, path: string): boolean {
  return method === 'POST' && exaProxyPathSet.has(path);
}

/** Identifies the facade plane only; the route resolver still enforces its allowlist. */
export function inferRuntimeCredentialProxyRoute(
  pathname: string
): RuntimeCredentialProxyRoute | null {
  if (pathname.startsWith('/api/openrouter/') || pathname.startsWith('/api/gateway/')) {
    return 'provider';
  }
  if (pathname.startsWith('/api/exa/')) {
    return 'exa';
  }
  if (
    pathname === '/api/session' ||
    /^\/api\/session\/[A-Za-z0-9_-]+\/(?:export|ingest|title)$/.test(pathname)
  ) {
    return 'ingest';
  }
  return pathname.startsWith('/api/') ? 'backend' : null;
}

function providerTargetUrl(base: string, path: string, search: string): URL | null {
  let provider: URL;
  try {
    provider = new URL(base);
  } catch {
    return null;
  }
  if (
    (provider.protocol !== 'https:' && provider.protocol !== 'http:') ||
    provider.username ||
    provider.password ||
    provider.search ||
    provider.hash
  ) {
    return null;
  }

  if (provider.origin === 'https://api.kilo.ai' && provider.pathname === '/') {
    provider.pathname = `/api/gateway${path}`;
    provider.search = search;
    return provider;
  }
  // Local stacks and CLI configuration use the API root as the provider base.
  // Resolve its model routes to the same OpenRouter endpoint as the CLI.
  if (provider.pathname.replace(/\/+$/, '').endsWith('/api')) {
    provider.pathname = `${provider.pathname.replace(/\/+$/, '')}/openrouter${path}`;
    provider.search = search;
    return provider;
  }
  return targetUrl(base, path, search);
}

/** Resolves only exact credential-bearing routes; unrecognized input fails closed. */
export function resolveRuntimeCredentialProxyRoute(
  input: ResolveRuntimeCredentialProxyRouteInput
): URL | null {
  if (
    !ID.test(input.kiloSessionId) ||
    (input.organizationId !== undefined && !ORGANIZATION_ID.test(input.organizationId))
  ) {
    return null;
  }
  const path = safePathname(input.pathname);
  if (!path) return null;

  if (
    input.route === 'backend' &&
    isAllowedBackendRoute(input.method, path, input.organizationId)
  ) {
    return targetUrl(input.targets.backendBaseUrl, path, input.search);
  }
  if (input.route === 'exa' && isAllowedExaRoute(input.method, path)) {
    return targetUrl(input.targets.backendBaseUrl, path, input.search);
  }
  if (input.route === 'provider') {
    const logicalPath = logicalProviderPath(path, input.organizationId);
    if (logicalPath && isAllowedProviderRoute(input.method, logicalPath, input.organizationId)) {
      return providerTargetUrl(input.targets.providerBaseUrl, logicalPath, input.search);
    }
  }
  // The v1 harness restore downloads its transcript through this one read. Every write and every
  // other read of the retired ingest plane stays refused.
  if (
    input.route === 'ingest' &&
    input.method === 'GET' &&
    path === `/api/session/${input.kiloSessionId}/export`
  ) {
    return targetUrl(input.targets.sessionIngestBaseUrl, path, input.search);
  }
  return null;
}
