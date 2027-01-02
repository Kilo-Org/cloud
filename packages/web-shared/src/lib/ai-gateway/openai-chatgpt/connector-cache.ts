/**
 * Bounded, short-lived cache of the shared-services connector check (whether
 * the person recorded on a connection is gone). Only the boolean result is
 * stored: no user row, email or connection credential is kept in memory.
 *
 * The module is a dependency-free leaf so `connector.ts`, `store.ts` and the
 * account deletion paths can all import it without creating a cycle.
 * Mutations invalidate the person's entries and bump a monotonic generation, so
 * a read that started before the mutation cannot write its stale result back
 * after it.
 */

import { createBoundedTtlCache } from './bounded-ttl-cache';

/** How long one connector check stays fresh. */
export const OPENAI_CHATGPT_CONNECTOR_CACHE_TTL_MS = 30_000;

/** Upper bound on cached connectors; the oldest entry is evicted first (LRU). */
export const OPENAI_CHATGPT_CONNECTOR_CACHE_MAX_ENTRIES = 1024;

const ORGANIZATION_SCOPE_SEPARATOR = '\u0000';

type CacheEntry = {
  connectorId: string;
  gone: boolean;
};

const cache = createBoundedTtlCache<CacheEntry>({
  ttlMs: OPENAI_CHATGPT_CONNECTOR_CACHE_TTL_MS,
  maxEntries: OPENAI_CHATGPT_CONNECTOR_CACHE_MAX_ENTRIES,
});

/**
 * The cache key for one connector check. When an organization is provided the
 * result is scoped to it, so a management role in one organization cannot
 * answer for another one.
 */
export function openAiChatGptConnectorCacheKey(
  connectorId: string,
  organizationId?: string
): string {
  return organizationId === undefined
    ? connectorId
    : `${connectorId}${ORGANIZATION_SCOPE_SEPARATOR}${organizationId}`;
}

function connectorIdFromCacheKey(cacheKey: string): string {
  const separator = cacheKey.indexOf(ORGANIZATION_SCOPE_SEPARATOR);
  return separator === -1 ? cacheKey : cacheKey.slice(0, separator);
}

/**
 * The current invalidation generation. Callers capture it before an async
 * read and pass it to {@link writeOpenAiChatGptConnectorCache} so an
 * invalidation during the read discards the stale write.
 */
export function openAiChatGptConnectorCacheGeneration(): number {
  return cache.generation();
}

/**
 * Returns whether the connector was cached as gone, or null on a miss or an
 * expired entry. A hit refreshes the entry's LRU position.
 */
export function readOpenAiChatGptConnectorCache(
  connectorId: string,
  now: number = Date.now()
): boolean | null {
  return cache.read(connectorId, now)?.gone ?? null;
}

/**
 * Stores the connector check unless the generation changed since the read
 * started. Evicts the least-recently-used entry when over the bound.
 */
export function writeOpenAiChatGptConnectorCache(
  connectorId: string,
  gone: boolean,
  generation: number,
  now: number = Date.now()
): void {
  cache.write(
    connectorId,
    { connectorId: connectorIdFromCacheKey(connectorId), gone },
    generation,
    now
  );
}

/**
 * Drops all of the person's cached connector checks, across organizations, and
 * bumps the generation so any in-flight read for any connector cannot write a
 * stale result.
 */
export function invalidateOpenAiChatGptConnectorCache(connectorId: string): void {
  cache.invalidateWhere(entry => entry.connectorId === connectorId);
}

/** Clears all cache state between tests. */
export function resetOpenAiChatGptConnectorCacheForTest(): void {
  cache.reset();
}
