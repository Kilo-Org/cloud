/**
 * Public, unauthenticated HTTP discovery endpoints for Kilo MCP:
 * - `GET /mcp/server-card` — MCP Server Card (SEP-2127, `application/mcp-server-card+json`)
 * - `GET /.well-known/ai-catalog.json` — AI Catalog (`application/ai-catalog+json`)
 *
 * Both documents carry public, read-only connection metadata only: never credentials,
 * internal topology, user state, or dynamic primitives (tools remain runtime-listed).
 */

export const SERVER_CARD_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
export const AI_CATALOG_MEDIA_TYPE = 'application/ai-catalog+json';
export const KILO_MCP_REGISTRY_NAME = 'ai.kilo/kilo-mcp';
export const KILO_MCP_AI_CATALOG_ID = 'urn:air:kilo.ai:mcp:kilo-mcp';

export type ServerIdentityMetadata = {
  readonly name: string;
  readonly title: string;
  readonly version: string;
  readonly description: string;
  readonly websiteUrl: string;
  readonly icons: ReadonlyArray<{
    readonly src: string;
    readonly mimeType: string;
    readonly sizes?: readonly string[];
  }>;
};

export type ServerCardDocument = {
  $schema: typeof SERVER_CARD_SCHEMA_URL;
  name: typeof KILO_MCP_REGISTRY_NAME;
  version: string;
  title: string;
  description: string;
  websiteUrl: string;
  repository: {
    url: string;
    source: string;
    subfolder: string;
  };
  icons: Array<{
    src: string;
    mimeType: string;
    sizes?: string[];
  }>;
  remotes: Array<{
    type: 'streamable-http';
    url: string;
    supportedProtocolVersions: string[];
    headers?: Array<{
      name: string;
      description: string;
      isRequired: boolean;
      isSecret: boolean;
    }>;
  }>;
};

export type AiCatalogDocument = {
  specVersion: '1.0';
  entries: Array<{
    identifier: typeof KILO_MCP_AI_CATALOG_ID;
    type: typeof SERVER_CARD_MEDIA_TYPE;
    url: string;
  }>;
};

const DISCOVERY_CORS_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
};

const DISCOVERY_CACHE_CONTROL = 'public, max-age=3600';

/** Build the SEP-2127 Server Card for the serving origin. */
export function buildServerCard(
  origin: string,
  serverInfo: ServerIdentityMetadata,
  supportedProtocolVersions: readonly string[]
): ServerCardDocument {
  return {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: KILO_MCP_REGISTRY_NAME,
    version: serverInfo.version,
    title: serverInfo.title,
    description: serverInfo.description,
    websiteUrl: serverInfo.websiteUrl,
    repository: {
      url: 'https://github.com/Kilo-Org/cloud',
      source: 'github',
      subfolder: 'services/kilo-mcp',
    },
    icons: serverInfo.icons.map(icon => ({
      src: icon.src,
      mimeType: icon.mimeType,
      ...(icon.sizes ? { sizes: [...icon.sizes] } : {}),
    })),
    remotes: [
      {
        type: 'streamable-http',
        url: `${origin}/mcp`,
        supportedProtocolVersions: [...supportedProtocolVersions],
        headers: [
          {
            name: 'x-kilocode-organizationid',
            description: 'Optional Kilo organization UUID to scope requests to an organization.',
            isRequired: false,
            isSecret: false,
          },
        ],
      },
    ],
  };
}

/** Build the domain-level AI Catalog pointing to the hosted Server Card. */
export function buildAiCatalog(origin: string): AiCatalogDocument {
  return {
    specVersion: '1.0',
    entries: [
      {
        identifier: KILO_MCP_AI_CATALOG_ID,
        type: SERVER_CARD_MEDIA_TYPE,
        url: `${origin}/mcp/server-card`,
      },
    ],
  };
}

async function computeEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(
    ''
  );
  return `"${hex.slice(0, 32)}"`;
}

/** RFC 9110 weak comparison for `If-None-Match` against a quoted strong ETag. */
function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  for (const part of trimmed.split(',')) {
    const candidate = part.trim().replace(/^W\//, '');
    if (candidate === etag) return true;
  }
  return false;
}

async function serveDiscoveryDocument(
  request: Request,
  contentType: string,
  payload: unknown
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: DISCOVERY_CORS_HEADERS });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', {
      status: 405,
      headers: { ...DISCOVERY_CORS_HEADERS, Allow: 'GET, HEAD, OPTIONS' },
    });
  }
  const body = JSON.stringify(payload);
  const etag = await computeEtag(body);
  const headers: Record<string, string> = {
    ...DISCOVERY_CORS_HEADERS,
    'Cache-Control': DISCOVERY_CACHE_CONTROL,
    ETag: etag,
  };
  if (ifNoneMatchMatches(request.headers.get('If-None-Match'), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 200,
    headers: { ...headers, 'Content-Type': contentType },
  });
}

/**
 * Dispatch public MCP discovery routes (`GET /mcp/server-card` and
 * `GET /.well-known/ai-catalog.json`). Returns `null` for any other path.
 */
export async function discoveryRoute(
  request: Request,
  serverInfo: ServerIdentityMetadata,
  supportedProtocolVersions: readonly string[]
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === '/mcp/server-card') {
    return serveDiscoveryDocument(
      request,
      SERVER_CARD_MEDIA_TYPE,
      buildServerCard(url.origin, serverInfo, supportedProtocolVersions)
    );
  }
  if (url.pathname === '/.well-known/ai-catalog.json') {
    return serveDiscoveryDocument(request, AI_CATALOG_MEDIA_TYPE, buildAiCatalog(url.origin));
  }
  return null;
}
