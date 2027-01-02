import { containedKiloSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { EXA_ALLOWED_PATHS, type ExaAllowedPath } from '@kilocode/usage-contracts';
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

type ResolveRuntimeCredentialProxyScopedV2Input = Omit<
  ResolveRuntimeCredentialProxyRouteInput,
  'kiloSessionId'
>;

const ID = /^[A-Za-z0-9_-]{1,256}$/;
const ORGANIZATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BACKEND_READ_PATHS: readonly string[] = [
  '/api/user',
  '/api/profile',
  '/api/profile/balance',
  '/api/defaults',
  '/api/users/notifications',
];
const BACKEND_ORGANIZATION_READ_PATH =
  /^\/api\/organizations\/([A-Za-z0-9._-]+)\/(models|defaults|modes|browser-policy)$/;
const SESSION_INGEST_ROUTE_PATH = /^\/api\/session\/([A-Za-z0-9_-]+)\/(export|ingest|title)$/;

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
    if (BACKEND_READ_PATHS.includes(path)) {
      return true;
    }
    const match = BACKEND_ORGANIZATION_READ_PATH.exec(path);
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

/** Egress routes that the isolated repository runtime may reach through the credential proxy. */
export function isRuntimeProxyEgressPath(method: string, path: string): boolean {
  if (method === 'GET') {
    const modelCatalogRoot = path === '/api/openrouter/models' || path === '/api/gateway/models';
    return (
      BACKEND_READ_PATHS.includes(path) ||
      BACKEND_ORGANIZATION_READ_PATH.test(path) ||
      modelCatalogRoot ||
      ORGANIZATION_MODEL_CATALOG_PATH.test(path)
    );
  }
  if (method === 'POST') {
    if (path === '/api/session') return true;
    const match = SESSION_INGEST_ROUTE_PATH.exec(path);
    return match !== null && (match[2] === 'ingest' || match[2] === 'title');
  }
  return false;
}

/**
 * The attestation plane that authenticates the upstream endpoint, which is not
 * always the plane of the upstream host. The gateway app serves the
 * organization model catalog with the shared web (kilo-api) tRPC context for
 * ordinary sessions, so a provider-facade request to it carries a kilo-api
 * attestation — except for bot-runtime sessions, which only hold a
 * kilo-gateway:inference lease and authenticate through the gateway's
 * bot-runtime catalog path with a kilo-gateway attestation.
 */
function attestationAudience(
  route: RuntimeCredentialProxyRoute,
  path: string,
  options?: { botRuntime?: boolean }
): RuntimeProxyAttestationAudience {
  if (route === 'backend') return 'kilo-api';
  if (route === 'ingest') return 'session-ingest';
  if (route === 'provider' && ORGANIZATION_MODEL_CATALOG_PATH.test(path)) {
    return options?.botRuntime ? 'kilo-gateway' : 'kilo-api';
  }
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
  pathname: string,
  options?: { botRuntime?: boolean }
): RuntimeCredentialProxyPath | null {
  const path = safePathname(pathname);
  return path === null ? null : { path, audience: attestationAudience(route, path, options) };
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

export const EXA_PROXY_PATHS: readonly `/api/exa${ExaAllowedPath}`[] = EXA_ALLOWED_PATHS.map(
  path => `/api/exa${path}` as const
);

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
  if (pathname === '/api/session' || SESSION_INGEST_ROUTE_PATH.test(pathname)) {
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

function hasAuthorizedSessionBody(input: ResolveRuntimeCredentialProxyRouteInput): boolean {
  if (input.contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json')
    return false;
  if (input.bodyText === undefined || input.bodyText.length > 8192) return false;
  try {
    const body: unknown = JSON.parse(input.bodyText);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
    const sessionId = (body as Record<string, unknown>).sessionId;
    return (
      Object.keys(body).length === 1 &&
      typeof sessionId === 'string' &&
      ID.test(sessionId) &&
      sessionId === input.kiloSessionId
    );
  } catch {
    return false;
  }
}

function isAllowedIngestRoute(
  input: ResolveRuntimeCredentialProxyRouteInput,
  path: string
): boolean {
  if (path === '/api/session') return input.method === 'POST' && hasAuthorizedSessionBody(input);
  const match = SESSION_INGEST_ROUTE_PATH.exec(path);
  if (!match || match[1] !== input.kiloSessionId) return false;
  return (
    (match[2] === 'export' && input.method === 'GET') ||
    (match[2] !== 'export' && input.method === 'POST')
  );
}

function parseScopeCreateBody(input: {
  contentType?: string | null;
  bodyText?: string;
}): Record<string, unknown> | null {
  if (
    input.contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json' ||
    input.bodyText === undefined ||
    input.bodyText.length > 8192
  ) {
    return null;
  }
  try {
    const body: unknown = JSON.parse(input.bodyText);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
    const values = body as Record<string, unknown>;
    if (Object.keys(values).some(key => key !== 'sessionId' && key !== 'parentSessionId'))
      return null;
    return values;
  } catch {
    return null;
  }
}

export function resolveRuntimeCredentialProxyScopedIngestRoute(
  input: ResolveRuntimeCredentialProxyRouteInput
): URL | null {
  if (
    input.route !== 'ingest' ||
    input.method !== 'POST' ||
    !containedKiloSessionIdSchema.safeParse(input.kiloSessionId).success ||
    (input.organizationId !== undefined && !ORGANIZATION_ID.test(input.organizationId))
  ) {
    return null;
  }
  const path = safePathname(input.pathname);
  if (!path) return null;
  let sessionId: unknown;
  if (path === '/api/session') {
    const values = parseScopeCreateBody(input);
    if (values === null) return null;
    if (
      values.parentSessionId !== undefined &&
      !containedKiloSessionIdSchema.safeParse(values.parentSessionId).success
    ) {
      return null;
    }
    sessionId = values.sessionId;
  } else {
    sessionId = /^\/api\/session\/([A-Za-z0-9_-]+)\/ingest$/.exec(path)?.[1];
  }
  if (
    sessionId === input.kiloSessionId ||
    !containedKiloSessionIdSchema.safeParse(sessionId).success
  ) {
    return null;
  }
  return targetUrl(input.targets.sessionIngestBaseUrl, path, input.search);
}

/**
 * Resolves the v2 forwarding target for a child session-scope request on an
 * adopted scope handle. This function only selects the forwarding path: it
 * checks the shape of the path id and the allowed method, and it makes no
 * membership decision. session-ingest authorizes every v2 create, ingest,
 * export and title request and answers 404 or 409 for an id outside the
 * asserted scope; see `resolveRuntimeCredentialProxyScopeIngestRoute` for the
 * enforcing functions.
 */
export function resolveRuntimeCredentialProxyScopedV2IngestRoute(
  input: ResolveRuntimeCredentialProxyScopedV2Input
): URL | null {
  if (input.route !== 'ingest') return null;
  const path = safePathname(input.pathname);
  if (!path) return null;

  if (path === '/api/session') {
    if (input.method !== 'POST') return null;
    const values = parseScopeCreateBody(input);
    if (values === null) return null;
    if (
      !containedKiloSessionIdSchema.safeParse(values.sessionId).success ||
      !containedKiloSessionIdSchema.safeParse(values.parentSessionId).success
    ) {
      return null;
    }
    return targetUrl(input.targets.sessionIngestBaseUrl, path, input.search);
  }

  const match = SESSION_INGEST_ROUTE_PATH.exec(path);
  if (!match?.[1] || !match[2]) return null;
  if (!containedKiloSessionIdSchema.safeParse(match[1]).success) return null;
  const methodAllowed =
    (match[2] === 'ingest' && input.method === 'POST') ||
    (match[2] === 'export' && input.method === 'GET') ||
    (match[2] === 'title' && input.method === 'POST');
  if (!methodAllowed) return null;
  return targetUrl(input.targets.sessionIngestBaseUrl, path, input.search);
}

/**
 * Decides, for one adopted scope handle, whether an ingest-plane request is a
 * member-root request served on the public path or a child candidate forwarded
 * as a v2 assertion. This is the single owner of the forwarding-path decision:
 * the caller passes the current member roots and receives either the public
 * URL or the scoped URL. A `{sessionId}`-only create whose id is a current
 * member root stays public; every other create needs a `parentSessionId` and
 * goes scoped.
 *
 * The forwarding path is not an authorization decision. session-ingest owns
 * scope membership for every v2 create, ingest, export and title request:
 *
 * - ingest, export and title: `resolveScopedChildSession` authorizes the path
 *   id, and the routes answer 404 `session_not_found` when it refuses.
 * - create: `resolveScopedCreateParent` authorizes the body's
 *   `parentSessionId`, and the route answers 409 `session_scope_conflict` when
 *   it refuses.
 *
 * Both functions live in
 * `services/session-ingest/src/services/cloud-agent-worktree-scope.ts` and
 * accept an id only with the same owner, organization and worktree. A non-root
 * id must also have an ancestry that reaches an asserted member root, and a
 * root id must itself be an asserted member root. The routes in
 * `services/session-ingest/src/routes/cloud-agent-session-scope.ts` use both.
 */
export function resolveRuntimeCredentialProxyScopeIngestRoute(input: {
  targets: RuntimeCredentialProxyTargets;
  route: RuntimeCredentialProxyRoute;
  method: string;
  pathname: string;
  search: string;
  memberRootKiloSessionIds: readonly string[];
  organizationId?: string;
  contentType?: string | null;
  bodyText?: string;
}): { kind: 'public'; upstream: URL } | { kind: 'scoped'; upstream: URL } | null {
  if (input.route !== 'ingest') return null;
  const path = safePathname(input.pathname);
  if (!path) return null;
  const memberRoots = new Set(input.memberRootKiloSessionIds);
  const shared = {
    targets: input.targets,
    route: 'ingest' as const,
    method: input.method,
    pathname: path,
    search: input.search,
    ...(input.organizationId === undefined ? {} : { organizationId: input.organizationId }),
    ...(input.contentType === undefined ? {} : { contentType: input.contentType }),
    ...(input.bodyText === undefined ? {} : { bodyText: input.bodyText }),
  };
  const publicUrl = (kiloSessionId: string): URL | null =>
    resolveRuntimeCredentialProxyRoute({ ...shared, kiloSessionId });
  const scopedUrl = (): URL | null => resolveRuntimeCredentialProxyScopedV2IngestRoute(shared);

  if (path === '/api/session') {
    if (input.method !== 'POST') return null;
    const values = parseScopeCreateBody(input);
    if (values === null) return null;
    const sessionId = values.sessionId;
    if (
      Object.keys(values).length === 1 &&
      typeof sessionId === 'string' &&
      memberRoots.has(sessionId)
    ) {
      const upstream = publicUrl(sessionId);
      return upstream === null ? null : { kind: 'public', upstream };
    }
    const upstream = scopedUrl();
    return upstream === null ? null : { kind: 'scoped', upstream };
  }

  const match = SESSION_INGEST_ROUTE_PATH.exec(path);
  if (!match?.[1]) return null;
  if (memberRoots.has(match[1])) {
    const upstream = publicUrl(match[1]);
    return upstream === null ? null : { kind: 'public', upstream };
  }
  const upstream = scopedUrl();
  return upstream === null ? null : { kind: 'scoped', upstream };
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
  if (input.route === 'ingest' && isAllowedIngestRoute(input, path)) {
    return targetUrl(input.targets.sessionIngestBaseUrl, path, input.search);
  }
  return null;
}
