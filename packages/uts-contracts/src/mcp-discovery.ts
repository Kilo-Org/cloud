/**
 * Shared contract for the public MCP discovery documents:
 * - `GET /mcp/server-card` — MCP Server Card (SEP-2127)
 * - `GET /.well-known/ai-catalog.json` — AI Catalog
 */

export const SERVER_CARD_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
export const AI_CATALOG_MEDIA_TYPE = 'application/ai-catalog+json';
export const AI_CATALOG_SPEC_VERSION = '1.0';
export const KILO_MCP_REGISTRY_NAME = 'ai.kilo/kilo-mcp';
export const KILO_MCP_AI_CATALOG_ID = 'urn:air:kilo.ai:mcp:kilo-mcp';
export const MCP_SERVER_CARD_PATH = '/mcp/server-card';

export const DISCOVERY_CORS_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
};

export const DISCOVERY_CACHE_CONTROL = 'public, max-age=3600';

export type AiCatalogDocument = {
  specVersion: typeof AI_CATALOG_SPEC_VERSION;
  entries: Array<{
    identifier: typeof KILO_MCP_AI_CATALOG_ID;
    type: typeof SERVER_CARD_MEDIA_TYPE;
    url: string;
  }>;
};

/** Build the domain-level AI Catalog pointing to the hosted Server Card. */
export function buildAiCatalog(origin: string): AiCatalogDocument {
  return {
    specVersion: AI_CATALOG_SPEC_VERSION,
    entries: [
      {
        identifier: KILO_MCP_AI_CATALOG_ID,
        type: SERVER_CARD_MEDIA_TYPE,
        url: `${origin}${MCP_SERVER_CARD_PATH}`,
      },
    ],
  };
}
