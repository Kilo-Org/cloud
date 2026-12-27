/**
 * Bounded, short-lived cache of the shared-services connector check (whether
 * the person recorded on a connection is gone). Only the boolean result is
 * stored: no user row, email or connection credential is kept in memory.
 *
 * The module is a dependency-free leaf so `connector.ts`, `store.ts` and the
 * account deletion paths can all import it without creating a cycle.
 * Mutations invalidate the person's bare and organization-scoped entries and
 * bump a monotonic generation, so a read that started before the mutation
 * cannot write its stale result back after it.
 */

/** How long one connector check stays fresh. */
export const OPENAI_CHATGPT_CONNECTOR_CACHE_TTL_MS = 30_000;

/** Upper bound on cached connectors; the oldest entry is evicted first (LRU). */
export const OPENAI_CHATGPT_CONNECTOR_CACHE_MAX_ENTRIES = 1024;

type CacheEntry = {
  gone: boolean;
  expiresAt: number;
};

const entries = new Map<string, CacheEntry>();
let invalidationGeneration = 0;

/**
 * The current invalidation generation. Callers capture it before an async
 * read and pass it to {@link writeOpenAiChatGptConnectorCache} so an
 * invalidation during the read discards the stale write.
 */
export function openAiChatGptConnectorCacheGeneration(): number {
  return invalidationGeneration;
}

/**
 * The cache key of one connector check. Organization-scoped checks are kept
 * apart so authorization in one organization cannot answer for another; a
 * check without an organization keeps the bare connector id.
 */
export function openAiChatGptConnectorCacheKey(
  connectorId: string,
  organizationId?: string
): string {
  return organizationId === undefined ? connectorId : `${connectorId}:${organizationId}`;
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
 * Drops the person's cached connector checks (bare and every
 * organization-scoped key) and bumps the generation so any in-flight read for
 * any connector cannot write a stale result.
 */
export function invalidateOpenAiChatGptConnectorCache(connectorId: string): void {
  invalidationGeneration += 1;
  const prefix = `${connectorId}:`;
  for (const key of entries.keys()) {
    if (key === connectorId || key.startsWith(prefix)) entries.delete(key);
  }
}

/** Clears all cache state between tests. */
export function resetOpenAiChatGptConnectorCacheForTest(): void {
  invalidationGeneration += 1;
  entries.clear();
}
