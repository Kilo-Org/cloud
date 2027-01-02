import { EMBEDDING_MODEL } from './embedding';
import type { SemanticCandidates } from './types';

/** Minimum kNN candidates fetched regardless of the caller's limit. */
const MIN_TOP_K = 20;

/** Vectorize caps a single query at 100 results. */
const MAX_TOP_K = 100;

const CANDIDATE_CACHE_MAX_ENTRIES = 256;
const CANDIDATE_CACHE_TTL_MS = 5 * 60 * 1000;

type Candidate = { path: string; score: number };

type CachedCandidates = {
  candidates: Candidate[];
  expiresAt: number;
};

type InFlightCandidates = {
  promise: Promise<Candidate[]>;
};

const semanticCandidatesCache = new Map<string, CachedCandidates>();
const semanticCandidatesInFlight = new Map<string, InFlightCandidates>();

function semanticCandidatesCacheKey(query: string, topK: number): string {
  return JSON.stringify([query, topK]);
}

export function invalidateSemanticCandidatesCache(query: string, limit: number): void {
  const topK = Math.min(Math.max(limit, MIN_TOP_K), MAX_TOP_K);
  const cacheKey = semanticCandidatesCacheKey(query, topK);
  semanticCandidatesCache.delete(cacheKey);
  semanticCandidatesInFlight.delete(cacheKey);
}

export function clearSemanticCandidatesCache(): void {
  semanticCandidatesCache.clear();
  semanticCandidatesInFlight.clear();
}

/**
 * The slice of the worker Env that semantic search needs: Workers AI for the
 * query embedding, Vectorize for the kNN lookup. Structural so tests can
 * inject fakes; the worker passes the real `Env`.
 */
export type SearchKnnEnv = {
  AI: {
    run(model: string, input: { text: string }): Promise<{ data: number[][]; shape?: number[] }>;
  };
  VECTORIZE: {
    query(
      vector: number[],
      options: { topK: number; returnMetadata: 'none' }
    ): Promise<{ matches: Array<{ id: string; score: number }>; count?: number }>;
  };
};

/**
 * Vectorize-backed semantic candidates for hybrid search. The search QUERY is
 * the only text embedded per request; the index itself was embedded offline by
 * scripts/embed-catalog.ts, whose vector ids are the procedure paths, so each
 * match id is the catalog path (requirement 9).
 *
 * Raises on any failure (binding missing, embedding error, index error): the
 * caller — searchCatalog — degrades to token-only results with a logged note
 * instead of failing the search.
 */
export function createSemanticCandidates(env: SearchKnnEnv): SemanticCandidates {
  return async (query: string, limit: number) => {
    const topK = Math.min(Math.max(limit, MIN_TOP_K), MAX_TOP_K);
    const cacheKey = semanticCandidatesCacheKey(query, topK);
    const now = Date.now();
    const cached = semanticCandidatesCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        semanticCandidatesCache.delete(cacheKey);
        semanticCandidatesCache.set(cacheKey, cached);
        return cached.candidates.map(candidate => ({ ...candidate }));
      }
      semanticCandidatesCache.delete(cacheKey);
    }
    let inFlight = semanticCandidatesInFlight.get(cacheKey);
    if (!inFlight) {
      if (semanticCandidatesInFlight.size >= CANDIDATE_CACHE_MAX_ENTRIES) {
        const oldestKey = semanticCandidatesInFlight.keys().next().value;
        if (oldestKey !== undefined) semanticCandidatesInFlight.delete(oldestKey);
      }
      const entry: InFlightCandidates = { promise: Promise.resolve([]) };
      semanticCandidatesInFlight.set(cacheKey, entry);
      entry.promise = Promise.resolve()
        .then(async () => {
          const embedding = await env.AI.run(EMBEDDING_MODEL, { text: query });
          const vector = embedding.data[0];
          if (!vector || vector.length === 0) {
            throw new Error(`embedding model ${EMBEDDING_MODEL} returned an empty vector`);
          }
          const result = await env.VECTORIZE.query(vector, { topK, returnMetadata: 'none' });
          if (result.matches.length === 0) {
            // Empty index (embed job not yet run) or no similar rows: not an error,
            // but say so — the results the caller sees are token-only.
            console.warn(
              '[kilo-mcp] semantic index returned no candidates (index may be empty or unpopulated); continuing with token-only results'
            );
            return [];
          }
          const candidates = result.matches.map(match => ({ path: match.id, score: match.score }));
          if (semanticCandidatesInFlight.get(cacheKey) === entry) {
            if (
              !semanticCandidatesCache.has(cacheKey) &&
              semanticCandidatesCache.size >= CANDIDATE_CACHE_MAX_ENTRIES
            ) {
              const oldestKey = semanticCandidatesCache.keys().next().value;
              if (oldestKey !== undefined) semanticCandidatesCache.delete(oldestKey);
            }
            semanticCandidatesCache.delete(cacheKey);
            semanticCandidatesCache.set(cacheKey, {
              candidates,
              expiresAt: now + CANDIDATE_CACHE_TTL_MS,
            });
          }
          return candidates;
        })
        .finally(() => {
          if (semanticCandidatesInFlight.get(cacheKey) === entry) {
            semanticCandidatesInFlight.delete(cacheKey);
          }
        });
      inFlight = entry;
    }
    const candidates = await inFlight.promise;
    return candidates.map(candidate => ({ ...candidate }));
  };
}
