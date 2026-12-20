/**
 * In-process cache of derived ChatGPT BYOK catalog eligibility. Model-catalog requests only need
 * a boolean: whether the owner has a servable ChatGPT connection. Caching that derived boolean
 * avoids a database read, a KMS decryption, and a shared-connector lookup on every catalog
 * request, and never stores credentials or decrypted payloads.
 *
 * Entries are keyed by `openAiChatGptOwnerKey(owner)` and bounded by both a short TTL and a
 * maximum entry count with LRU eviction. Concurrent loads for one owner share a single in-flight
 * promise. A write invalidates the owner's entry and bumps the generation, so a load that started
 * before the write cannot repopulate stale eligibility.
 */

export const OPENAI_CHATGPT_CATALOG_ELIGIBILITY_CACHE_TTL_MS = 30_000;
export const OPENAI_CHATGPT_CATALOG_ELIGIBILITY_CACHE_MAX_ENTRIES = 256;
export const OPENAI_CHATGPT_CATALOG_ELIGIBILITY_CACHE_MAX_IN_FLIGHT =
  OPENAI_CHATGPT_CATALOG_ELIGIBILITY_CACHE_MAX_ENTRIES;

type CachedEligibility = {
  eligible: boolean;
  expiresAt: number;
};

const eligibilityCache = new Map<string, CachedEligibility>();
const eligibilityInFlight = new Map<string, Promise<boolean | null>>();
let cacheGeneration = 0;

/**
 * Drops cached eligibility for one owner key, or every owner when omitted, and bumps the cache
 * generation so in-flight loads started before this call cannot repopulate the cache.
 */
export function invalidateOpenAiChatGptCatalogEligibility(ownerKey?: string): void {
  cacheGeneration += 1;
  if (ownerKey === undefined) {
    eligibilityCache.clear();
    eligibilityInFlight.clear();
    return;
  }
  eligibilityCache.delete(ownerKey);
  eligibilityInFlight.delete(ownerKey);
}

/**
 * Returns the cached eligibility for `ownerKey`, or loads it through `load`. `load` returns a
 * boolean eligibility, or null for an outcome that must not be cached, such as a transient KMS
 * failure.
 */
export async function getOpenAiChatGptCatalogEligibility(
  ownerKey: string,
  load: () => Promise<boolean | null>
): Promise<boolean | null> {
  const now = Date.now();
  const cached = eligibilityCache.get(ownerKey);
  if (cached) {
    if (cached.expiresAt > now) {
      // Re-inserting marks this entry as the most recently used.
      eligibilityCache.delete(ownerKey);
      eligibilityCache.set(ownerKey, cached);
      return cached.eligible;
    }
    eligibilityCache.delete(ownerKey);
  }

  const inFlight = eligibilityInFlight.get(ownerKey);
  if (inFlight) return inFlight;

  const startGeneration = cacheGeneration;
  const pending = load()
    .then(eligible => {
      if (
        eligible !== null &&
        startGeneration === cacheGeneration &&
        eligibilityInFlight.get(ownerKey) === pending
      ) {
        eligibilityCache.delete(ownerKey);
        eligibilityCache.set(ownerKey, {
          eligible,
          expiresAt: Date.now() + OPENAI_CHATGPT_CATALOG_ELIGIBILITY_CACHE_TTL_MS,
        });
        while (eligibilityCache.size > OPENAI_CHATGPT_CATALOG_ELIGIBILITY_CACHE_MAX_ENTRIES) {
          const oldestKey = eligibilityCache.keys().next().value;
          if (oldestKey === undefined) break;
          eligibilityCache.delete(oldestKey);
        }
      }
      return eligible;
    })
    .finally(() => {
      if (eligibilityInFlight.get(ownerKey) === pending) eligibilityInFlight.delete(ownerKey);
    });
  eligibilityInFlight.set(ownerKey, pending);
  while (eligibilityInFlight.size > OPENAI_CHATGPT_CATALOG_ELIGIBILITY_CACHE_MAX_IN_FLIGHT) {
    const oldestKey = eligibilityInFlight.keys().next().value;
    if (oldestKey === undefined) break;
    eligibilityInFlight.delete(oldestKey);
  }
  return pending;
}
