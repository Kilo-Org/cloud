/**
 * Bounded, short-lived cache of valid ChatGPT delegated access tokens. Only
 * the token itself, the credential key id and the connector id are stored so a
 * repeated resolution avoids a replica read and a KMS envelope decryption.
 *
 * The module is a dependency-free leaf so `refresh.ts`, `routing.ts` and
 * `store.ts` can all import it without creating a cycle. Mutations invalidate
 * the owner's entry and bump a monotonic generation, so a read that started
 * before the mutation cannot write its stale result back after it.
 */

/** How long one access token stays fresh in the cache. */
export const OPENAI_CHATGPT_ACCESS_TOKEN_CACHE_TTL_MS = 30_000;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const OPENAI_CHATGPT_ACCESS_TOKEN_CACHE_MAX_ENTRIES = 1024;

/** The cached fields of one valid access token. */
export type OpenAiChatGptCachedAccessToken = {
  accessToken: string;
  credentialKeyId: string;
  /** The person whose delegated account the stored connection holds, when known. */
  createdBy?: string;
};

type AccessTokenCacheInput = OpenAiChatGptCachedAccessToken & {
  /**
   * Epoch seconds at which the stored token stops being usable without a
   * refresh. The cache entry never outlives this deadline.
   */
  usableUntilSeconds: number;
};

type CacheEntry = OpenAiChatGptCachedAccessToken & {
  expiresAt: number;
};

const entries = new Map<string, CacheEntry>();
let invalidationGeneration = 0;

/**
 * The current invalidation generation. Callers capture it before an async
 * read and pass it to {@link writeOpenAiChatGptAccessTokenCache} so an
 * invalidation during the read discards the stale write.
 */
export function openAiChatGptAccessTokenCacheGeneration(): number {
  return invalidationGeneration;
}

/**
 * Returns the cached access token for the owner, or null on a miss or an
 * expired entry. A hit refreshes the entry's LRU position.
 */
export function readOpenAiChatGptAccessTokenCache(
  ownerKey: string,
  now: number = Date.now()
): OpenAiChatGptCachedAccessToken | null {
  const entry = entries.get(ownerKey);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    entries.delete(ownerKey);
    return null;
  }
  entries.delete(ownerKey);
  entries.set(ownerKey, entry);
  return {
    accessToken: entry.accessToken,
    credentialKeyId: entry.credentialKeyId,
    ...(entry.createdBy === undefined ? {} : { createdBy: entry.createdBy }),
  };
}

/**
 * Stores the owner's valid access token unless the generation changed since
 * the read started. The entry expires at the earlier of the cache TTL and the
 * token's own refresh-free usability deadline, and an already-unusable token
 * is not stored at all.
 */
export function writeOpenAiChatGptAccessTokenCache(
  ownerKey: string,
  token: AccessTokenCacheInput,
  generation: number,
  now: number = Date.now()
): void {
  if (generation !== invalidationGeneration) return;
  const expiresAt = Math.min(
    now + OPENAI_CHATGPT_ACCESS_TOKEN_CACHE_TTL_MS,
    token.usableUntilSeconds * 1000
  );
  if (expiresAt <= now) return;
  entries.delete(ownerKey);
  entries.set(ownerKey, {
    accessToken: token.accessToken,
    credentialKeyId: token.credentialKeyId,
    ...(token.createdBy === undefined ? {} : { createdBy: token.createdBy }),
    expiresAt,
  });
  while (entries.size > OPENAI_CHATGPT_ACCESS_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * Drops the owner's cached access token and bumps the generation so any
 * in-flight resolution for any owner cannot write a stale result.
 */
export function invalidateOpenAiChatGptAccessTokenCache(ownerKey: string): void {
  invalidationGeneration += 1;
  entries.delete(ownerKey);
}

/** Clears all cache state between tests. */
export function resetOpenAiChatGptAccessTokenCacheForTest(): void {
  invalidationGeneration += 1;
  entries.clear();
}
