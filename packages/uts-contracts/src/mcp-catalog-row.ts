/**
 * Dependency-free catalog row contract.
 *
 * Kept free of runtime imports so bare-checkout Node scripts (which run with
 * native type stripping and no installed node_modules) can import the row
 * parser directly. The Zod `CatalogRowSchema` in `mcp-catalog.ts` encodes the
 * same shape for workspaces that have `zod` installed.
 */
export type CatalogRow = {
  path: string;
  kind: 'query' | 'mutation';
  summary: string;
  inputSchema: Record<string, unknown>;
  tags: string[];
  searchBlob: string;
  admin?: true;
  debug?: true;
};

export type Catalog = Record<string, CatalogRow>;

/**
 * Validate and normalize one catalog row in a single pass. Returns null when
 * the value does not match the row shape; on success only schema-owned keys
 * are kept, with guard markers present only when literally `true`.
 */
export function parseCatalogRow(value: unknown): CatalogRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const { path, kind, summary, inputSchema, tags, searchBlob } = row;
  if (typeof path !== 'string' || typeof summary !== 'string' || typeof searchBlob !== 'string') {
    return null;
  }
  // Closed set: mutations index alongside queries, anything else is drift.
  if (kind !== 'query' && kind !== 'mutation') return null;
  if (typeof inputSchema !== 'object' || inputSchema === null || Array.isArray(inputSchema)) {
    return null;
  }
  if (!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string')) return null;
  // Guard markers are literal `true` only; absent means unguarded.
  if (row['admin'] !== undefined && row['admin'] !== true) return null;
  if (row['debug'] !== undefined && row['debug'] !== true) return null;

  return {
    path,
    kind,
    summary,
    inputSchema: inputSchema as Record<string, unknown>,
    tags,
    searchBlob,
    ...(row['admin'] === true ? { admin: true as const } : {}),
    ...(row['debug'] === true ? { debug: true as const } : {}),
  };
}
