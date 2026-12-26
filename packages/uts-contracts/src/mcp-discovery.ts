/**
 * Shared SEP-2127 MCP discovery contract for the hosted Kilo MCP server.
 *
 * Owned here so `apps/web`'s well-known AI Catalog route and the hosted
 * `services/kilo-mcp` discovery endpoints cannot drift apart.
 */

export const AI_CATALOG_MEDIA_TYPE = 'application/ai-catalog+json';
export const AI_CATALOG_SPEC_VERSION = '1.0';
export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
export const KILO_MCP_AI_CATALOG_ID = 'urn:air:kilo.ai:mcp:kilo-mcp';
export const KILO_MCP_PUBLIC_ORIGIN = 'https://mcp.kiloapps.io';
export const KILO_MCP_SERVER_CARD_PATH = '/mcp/server-card';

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
        url: `${origin}${KILO_MCP_SERVER_CARD_PATH}`,
      },
    ],
  };
}
