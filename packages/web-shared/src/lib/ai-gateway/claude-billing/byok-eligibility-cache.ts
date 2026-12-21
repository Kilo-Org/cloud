/**
 * Bounded, short-lived cache of the derived Claude billing BYOK catalog
 * eligibility (whether an owner's granted connection is connected). Only the
 * boolean result is stored: no connection row, profile id, or credential is
 * kept in memory.
 *
 * The module is a dependency-free leaf so `byok-models.ts`, `store.ts`, and the
 * web route handlers can import it without creating a cycle. Mutations
 * invalidate affected owners and bump a monotonic generation, so a read that
 * started before the mutation cannot write its stale result back after it.
 */

/** How long one eligibility result stays fresh. */
export const CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS = 30_000;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES = 1024;

type CacheEntry = {
  active: boolean;
  expiresAt: number;
  lastUsed: number;
};

type EligibilityOwner =
  | { kind: 'personal'; kiloUserId: string }
  | { kind: 'organization'; organizationId: string };

const entries = new Map<string, CacheEntry>();
let invalidationGeneration = 0;
let accessSequence = 0;

/**
 * The normalized cache key for an owner. Organization identifiers compare
 * without case, matching the owner predicate the database reads use.
 */
export function claudeBillingByokEligibilityOwnerKey(owner: EligibilityOwner): string {
  return owner.kind === 'personal'
    ? `user:${owner.kiloUserId}`
    : `org:${owner.organizationId.toLowerCase()}`;
}

/**
 * The current invalidation generation. Callers capture it before an async
 * read and pass it to {@link writeClaudeBillingByokEligibilityCache} so an
 * invalidation during the read discards the stale write.
 */
export function claudeBillingByokEligibilityCacheGeneration(): number {
  return invalidationGeneration;
}

/**
 * Returns the cached `active` boolean for the owner, or null on a miss or an
 * expired entry. A hit refreshes the entry's LRU position.
 */
export function readClaudeBillingByokEligibilityCache(
  ownerKey: string,
  now: number = Date.now()
): boolean | null {
  const entry = entries.get(ownerKey);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    entries.delete(ownerKey);
    return null;
  }
  entry.lastUsed = ++accessSequence;
  return entry.active;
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
  if (generation !== invalidationGeneration) return;
  entries.set(ownerKey, {
    active,
    expiresAt: now + CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS,
    lastUsed: ++accessSequence,
  });
  while (entries.size > CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestUsed = Infinity;
    for (const [key, entry] of entries) {
      if (entry.lastUsed < oldestUsed) {
        oldestUsed = entry.lastUsed;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) break;
    entries.delete(oldestKey);
  }
}

/**
 * Drops the owner's cached eligibility and bumps the generation so any
 * in-flight read for any owner cannot write a stale result.
 */
export function invalidateClaudeBillingByokEligibility(ownerKey: string): void {
  invalidationGeneration += 1;
  entries.delete(ownerKey);
}

/**
 * Drops every cached eligibility result. A payer may be shared across owners,
 * so a mutation keyed only by profile cannot know which owners it affects.
 */
export function invalidateAllClaudeBillingByokEligibility(): void {
  invalidationGeneration += 1;
  entries.clear();
}

/** Clears all cache state between tests. */
export function resetClaudeBillingByokEligibilityCacheForTest(): void {
  invalidationGeneration += 1;
  entries.clear();
}
