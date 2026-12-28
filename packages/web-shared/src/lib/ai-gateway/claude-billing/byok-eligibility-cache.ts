import type { ClaudeBillingOwner } from './owner';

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
export const CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS = 30_000;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES = 1024;

type CacheEntry = {
  active: boolean;
  expiresAt: number;
};

type InflightEntry = {
  promise: Promise<boolean>;
};

const entries = new Map<string, CacheEntry>();
const inflight = new Map<string, InflightEntry>();
let invalidationGeneration = 0;

/**
 * Stable cache identity for an owner. Organization identifiers compare without
 * case, matching the database read.
 */
export function claudeBillingByokEligibilityOwnerKey(owner: ClaudeBillingOwner): string {
  switch (owner.kind) {
    case 'personal':
      return `user:${owner.kiloUserId}`;
    case 'organization':
      return `org:${owner.organizationId.toLowerCase()}`;
  }
}

/**
 * The current invalidation generation. Callers capture it before an async read
 * and pass it to {@link writeClaudeBillingByokEligibilityCache} so an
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
  entries.delete(ownerKey);
  entries.set(ownerKey, entry);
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
  entries.delete(ownerKey);
  entries.set(ownerKey, {
    active,
    expiresAt: now + CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS,
  });
  while (entries.size > CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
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
  const cached = readClaudeBillingByokEligibilityCache(ownerKey);
  if (cached !== null) return cached;

  const pending = inflight.get(ownerKey);
  if (pending) return await pending.promise;

  const generation = invalidationGeneration;
  const entry: InflightEntry = {
    promise: Promise.resolve(false),
  };
  entry.promise = Promise.resolve()
    .then(load)
    .then(active => {
      writeClaudeBillingByokEligibilityCache(ownerKey, active, generation);
      return active;
    })
    .finally(() => {
      if (inflight.get(ownerKey) === entry) inflight.delete(ownerKey);
    });
  inflight.set(ownerKey, entry);
  return await entry.promise;
}

/**
 * Drops the owner's cached eligibility and bumps the generation so any
 * in-flight read for any owner cannot write a stale result.
 */
export function invalidateClaudeBillingByokEligibility(ownerKey: string): void {
  invalidationGeneration += 1;
  entries.delete(ownerKey);
  inflight.delete(ownerKey);
}

/**
 * Drops every cached eligibility and bumps the generation. Used by mutations
 * that change a payer's status without knowing its owning scopes.
 */
export function invalidateAllClaudeBillingByokEligibility(): void {
  invalidationGeneration += 1;
  entries.clear();
  inflight.clear();
}

/** Clears all cache state between tests. */
export function resetClaudeBillingByokEligibilityCacheForTest(): void {
  invalidationGeneration += 1;
  entries.clear();
  inflight.clear();
}
