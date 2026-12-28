import type { CatalogRow } from '../../../packages/uts-contracts/src/mcp-catalog.ts';

/**
 * The ONE pinned embedding model for the Kilo catalog semantic index, shared
 * by the worker (query embedding, src/search-knn.ts) and the embed script
 * (scripts/embed-catalog.ts). Pinning here keeps the index and query
 * embeddings from ever drifting: the Vectorize index is created with exactly
 * these dimensions and metric, and every embedding call uses exactly this
 * model.
 *
 * Embedding happens only at dump/embed time. Nothing embeds catalog content
 * per `call`; per request the ONLY text embedded is the search QUERY inside
 * `search` (via the AI binding below).
 */

/** Workers AI embedding model id (Cloudflare catalog: BAAI bge-base-en-v1.5). */
export const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';

/** Output dimensionality of EMBEDDING_MODEL; the Vectorize index is created with it. */
export const EMBEDDING_DIMENSIONS = 768;

/** Similarity metric of the Vectorize index. */
export const EMBEDDING_METRIC = 'cosine' as const;

/**
 * Validate and normalize one catalog row in a single pass. Kept dependency-free
 * and in this module because the bare-checkout embed script imports it here,
 * which keeps its only repo-local runtime import inside the Vectorize index
 * gate's watched inputs. Returns null when the value does not match the row
 * shape; on success only schema-owned keys are kept, with guard markers present
 * only when literally `true`.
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
