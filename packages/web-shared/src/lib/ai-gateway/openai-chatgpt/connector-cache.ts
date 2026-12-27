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

/** How long one connector check stays fresh. */
export const OPENAI_CHATGPT_CONNECTOR_CACHE_TTL_MS = 30_000;

/** Upper bound on cached connectors; the oldest entry is evicted first (LRU). */
export const OPENAI_CHATGPT_CONNECTOR_CACHE_MAX_ENTRIES = 1024;

const ORGANIZATION_SCOPE_SEPARATOR = '\u0000';

type CacheEntry = {
  connectorId: string;
  gone: boolean;
  expiresAt: number;
};

const entries = new Map<string, CacheEntry>();
let invalidationGeneration = 0;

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
  return invalidationGeneration;
}

/**
 * Returns whether the connector was cached as gone, or null on a miss or an
 * expired entry. A hit refreshes the entry's LRU position.
 */
export function readOpenAiChatGptConnectorCache(
  connectorId: string,
  now: number = Date.now()
): boolean | null {
  const entry = entries.get(connectorId);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    entries.delete(connectorId);
    return null;
  }
  entries.delete(connectorId);
  entries.set(connectorId, entry);
  return entry.gone;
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
  if (generation !== invalidationGeneration) return;
  entries.delete(connectorId);
  entries.set(connectorId, {
    connectorId: connectorIdFromCacheKey(connectorId),
    gone,
    expiresAt: now + OPENAI_CHATGPT_CONNECTOR_CACHE_TTL_MS,
  });
  while (entries.size > OPENAI_CHATGPT_CONNECTOR_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * Drops all of the person's cached connector checks, across organizations, and
 * bumps the generation so any in-flight read for any connector cannot write a
 * stale result.
 */
export function invalidateOpenAiChatGptConnectorCache(connectorId: string): void {
  invalidationGeneration += 1;
  for (const [cacheKey, entry] of entries) {
    if (entry.connectorId === connectorId) entries.delete(cacheKey);
  }
}

/** Clears all cache state between tests. */
export function resetOpenAiChatGptConnectorCacheForTest(): void {
  invalidationGeneration += 1;
  entries.clear();
}
