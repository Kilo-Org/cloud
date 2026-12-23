import { parse, type DocumentNode } from 'graphql';

const MAX_ENTRIES = 256;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CACHEABLE_QUERY_LENGTH = 16_384;
const APPROX_AST_NODE_BYTES = 128;
const TTL_MS = 5 * 60 * 1000;
const MAX_TOKENS = 4096;

interface CacheEntry {
  document: DocumentNode;
  insertedAt: number;
  bytes: number;
}

const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;

function estimateEntryBytes(query: string, document: DocumentNode): number {
  let nodes = 0;
  const stack: unknown[] = [document];
  while (stack.length > 0) {
    const value = stack.pop();
    if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
    } else if (value !== null && typeof value === 'object') {
      nodes++;
      for (const child of Object.values(value)) stack.push(child);
    }
  }
  return query.length * 2 + nodes * APPROX_AST_NODE_BYTES;
}

function deleteEntry(key: string): void {
  const entry = cache.get(key);
  if (!entry) return;
  cache.delete(key);
  cacheBytes -= entry.bytes;
}

/**
 * Returns a parsed GitHub GraphQL document for `query`.
 *
 * Documents are parsed without source-location metadata because the
 * authorization filters only inspect AST structure. Successful parses are
 * cached in a bounded LRU map with an insertion-based TTL, entry-count cap,
 * and approximate byte budget. Over-length queries are parsed but not cached.
 * Invalid or over-token-limit queries throw before insertion.
 */
export function parseGitHubGraphqlDocument(query: string): DocumentNode {
  const now = Date.now();
  const cached = cache.get(query);
  if (cached) {
    if (now - cached.insertedAt < TTL_MS) {
      // Refresh recency for LRU eviction without extending the TTL.
      cache.delete(query);
      cache.set(query, cached);
      return cached.document;
    }
    deleteEntry(query);
  }

  const document = parse(query, { maxTokens: MAX_TOKENS, noLocation: true });
  if (query.length <= MAX_CACHEABLE_QUERY_LENGTH) {
    const bytes = estimateEntryBytes(query, document);
    if (bytes <= MAX_CACHE_BYTES) {
      cache.set(query, { document, insertedAt: now, bytes });
      cacheBytes += bytes;
      while (cache.size > MAX_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        deleteEntry(oldest);
      }
    }
  }
  return document;
}

export function invalidateGitHubGraphqlDocument(query: string): void {
  deleteEntry(query);
}

export function clearGitHubGraphqlDocumentCache(): void {
  cache.clear();
  cacheBytes = 0;
}

export const githubGraphqlParseCache = {
  parse: parseGitHubGraphqlDocument,
  invalidate: invalidateGitHubGraphqlDocument,
  clear: clearGitHubGraphqlDocumentCache,
  get size(): number {
    return cache.size;
  },
  get bytes(): number {
    return cacheBytes;
  },
};
