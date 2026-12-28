import type { McpTarget } from '../mcp-identity';

export type McpCatalogSource = 'kilo_marketplace' | 'mcp_registry';

export type McpCatalogVariant =
  | {
      eligible: true;
      label: string;
      identityKey: string;
      target: McpTarget;
      versionSpecHint: string | null;
    }
  | { eligible: false; label: string; reason: string };

export type McpCatalogItem = {
  source: McpCatalogSource;
  sourceId: string;
  name: string;
  description: string;
  author: string | null;
  homepageUrl: string | null;
  variants: McpCatalogVariant[];
};

export type McpCatalogPage = {
  items: McpCatalogItem[];
  nextCursor: string | null;
};

export const MCP_CATALOG_PAGE_SIZE = 20;

export function normalizeHomepageUrl(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  return url.href;
}
