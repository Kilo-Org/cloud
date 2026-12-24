/**
 * Bounded, short-lived cache of the derived ChatGPT live-connection check
 * (whether an owner has an enabled row whose payload says `connected`). Only
 * the boolean result is stored: no decrypted credential, token, or connection
 * row is kept in memory.
 *
 * The module is a dependency-free leaf so `store.ts` and the account deletion
 * paths can both import it without creating a cycle. Mutations invalidate the
 * owner's entry and bump a monotonic generation, so a read that started before
 * the mutation cannot write its stale result back after it.
 */

/** How long one live-connection check stays fresh. */
export const OPENAI_CHATGPT_LIVE_CONNECTION_CACHE_TTL_MS = 30_000;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const OPENAI_CHATGPT_LIVE_CONNECTION_CACHE_MAX_ENTRIES = 1024;

type CacheEntry = {
  live: boolean;
  expiresAt: number;
};

const entries = new Map<string, CacheEntry>();
let invalidationGeneration = 0;

/**
 * The current invalidation generation. Callers capture it before an async
 * read and pass it to {@link writeOpenAiChatGptLiveConnectionCache} so an
 * invalidation during the read discards the stale write.
 */
export function openAiChatGptLiveConnectionCacheGeneration(): number {
  return invalidationGeneration;
}

/**
 * Returns the cached live boolean for the owner, or null on a miss or an
 * expired entry. A hit refreshes the entry's LRU position.
 */
export function readOpenAiChatGptLiveConnectionCache(
  ownerKey: string,
  now: number = Date.now()
): boolean | null {
  const entry = entries.get(ownerKey);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    entries.delete(ownerKey);
    return null;
  }
  entries.delete(ownerKey);
  entries.set(ownerKey, entry);
  return entry.live;
}

/**
 * Stores the owner's live status unless the generation changed since the read
 * started. Evicts the least-recently-used entry when over the bound.
 */
export function writeOpenAiChatGptLiveConnectionCache(
  ownerKey: string,
  live: boolean,
  generation: number,
  now: number = Date.now()
): void {
  if (generation !== invalidationGeneration) return;
  entries.delete(ownerKey);
  entries.set(ownerKey, {
    live,
    expiresAt: now + OPENAI_CHATGPT_LIVE_CONNECTION_CACHE_TTL_MS,
  });
  while (entries.size > OPENAI_CHATGPT_LIVE_CONNECTION_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * Drops the owner's cached live status and bumps the generation so any
 * in-flight read for any owner cannot write a stale result.
 */
export function invalidateOpenAiChatGptLiveConnectionCache(ownerKey: string): void {
  invalidationGeneration += 1;
  entries.delete(ownerKey);
}

/** Clears all cache state between tests. */
export function resetOpenAiChatGptLiveConnectionCacheForTest(): void {
  invalidationGeneration += 1;
  entries.clear();
}
