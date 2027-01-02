import {
  CLAUDE_BILLING_OWNER_CACHE_MAX_ENTRIES,
  CLAUDE_BILLING_OWNER_CACHE_TTL_MS,
  createBoundedOwnerCache,
} from './bounded-owner-cache';

export { claudeBillingOwnerKey as claudeBillingByokEligibilityOwnerKey } from './owner';

/**
 * Bounded, short-lived cache of the derived Claude billing BYOK catalog
 * eligibility (whether an owner's connected link can serve catalog traffic).
 * Only the boolean result is stored: no credential or connection row is kept in
 * memory.
 *
 * The module is a dependency-free leaf so `byok-models.ts`, `store.ts`, and the
 * OAuth callback route can import it without creating a cycle. Mutations
 * invalidate the owner's entry and bump a monotonic generation, so a read that
 * started before the mutation cannot write its stale result back after it.
 */

/** How long one eligibility result stays fresh. */
export const CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS = CLAUDE_BILLING_OWNER_CACHE_TTL_MS;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES =
  CLAUDE_BILLING_OWNER_CACHE_MAX_ENTRIES;

const cache = createBoundedOwnerCache<boolean>({
  ttlMs: CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS,
  maxEntries: CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES,
  discardInflightOnAnyInvalidation: true,
});

/**
 * The current invalidation generation. Callers capture it before an async read
 * and pass it to {@link writeClaudeBillingByokEligibilityCache} so an
 * invalidation during the read discards the stale write.
 */
export function claudeBillingByokEligibilityCacheGeneration(): number {
  return cache.generation();
}

/**
 * Returns the cached `active` boolean for the owner, or null on a miss or an
 * expired entry. A hit refreshes the entry's LRU position.
 */
export function readClaudeBillingByokEligibilityCache(
  ownerKey: string,
  now: number = Date.now()
): boolean | null {
  const result = cache.read(ownerKey, now);
  return result.hit ? result.value : null;
}

/**
 * Stores the owner's derived eligibility unless the generation changed since
 * the read started. Evicts the least-recently-used entry when over the bound.
 */
export function writeClaudeBillingByokEligibilityCache(
  ownerKey: string,
  active: boolean,
  generation: number,
  now: number = Date.now()
): void {
  cache.write(ownerKey, active, generation, now);
}

/**
 * Returns the cached eligibility or runs `load` once for concurrent misses of
 * the same owner. A rejected load is never cached, and its in-flight entry is
 * removed so the next call retries.
 */
export async function getOrLoadClaudeBillingByokEligibility(
  ownerKey: string,
  load: () => Promise<boolean>
): Promise<boolean> {
  return cache.getOrLoad(ownerKey, async () => ({ value: await load() }));
}

/**
 * Drops the owner's cached eligibility and bumps the generation so any
 * in-flight read for any owner cannot write a stale result.
 */
export function invalidateClaudeBillingByokEligibility(ownerKey: string): void {
  cache.invalidate(ownerKey);
}

/**
 * Drops every cached eligibility and bumps the generation. Used by mutations
 * that change a payer's status without knowing its owning scopes.
 */
export function invalidateAllClaudeBillingByokEligibility(): void {
  cache.invalidateAll();
}

/** Clears all cache state between tests. */
export function resetClaudeBillingByokEligibilityCacheForTest(): void {
  cache.resetForTest();
}
