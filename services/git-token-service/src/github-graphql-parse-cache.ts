import { parse, type DocumentNode } from 'graphql';

const MAX_ENTRIES = 256;
const TTL_MS = 5 * 60 * 1000;
const MAX_TOKENS = 4096;

interface CacheEntry {
  document: DocumentNode;
  insertedAt: number;
}

const cache = new Map<string, CacheEntry>();

/**
 * Returns a parsed GitHub GraphQL document for `query`.
 *
 * Documents are parsed without source-location metadata because the
 * authorization filters only inspect AST structure. Successful parses are
 * cached in a bounded LRU map with an insertion-based TTL. Invalid or
 * over-limit queries throw before insertion and are never cached.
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
    cache.delete(query);
  }

  const document = parse(query, { maxTokens: MAX_TOKENS, noLocation: true });
  cache.set(query, { document, insertedAt: now });
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return document;
}

export function invalidateGitHubGraphqlDocument(query: string): void {
  cache.delete(query);
}

export function clearGitHubGraphqlDocumentCache(): void {
  cache.clear();
}

export const githubGraphqlParseCache = {
  parse: parseGitHubGraphqlDocument,
  invalidate: invalidateGitHubGraphqlDocument,
  clear: clearGitHubGraphqlDocumentCache,
  get size(): number {
    return cache.size;
  },
};
