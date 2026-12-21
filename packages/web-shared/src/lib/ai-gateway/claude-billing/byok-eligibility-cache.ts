import type { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';

/**
 * Bounded, short-lived cache of the derived Claude billing connection status
 * (whether an owner's link can serve or fail Claude requests). Only the status
 * enum or null is stored: no credential, token, profile id, or connection row
 * is kept in memory.
 *
 * The module is a dependency-free leaf so `routing.ts`, `byok-models.ts`, and
 * `store.ts` can all import it without creating a cycle. Mutations invalidate
 * the owner's entry and bump a monotonic generation, so a read that started
 * before the mutation cannot write its stale result back after it.
 */

/** How long one eligibility result stays fresh. */
export const CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS = 30_000;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES = 1024;

type CacheEntry = {
  connectionStatus: ClaudeBillingConnectionStatus | null;
  expiresAt: number;
};

export type ClaudeBillingByokEligibilityCacheHit = {
  connectionStatus: ClaudeBillingConnectionStatus | null;
};

const entries = new Map<string, CacheEntry>();
let invalidationGeneration = 0;

/**
 * The current invalidation generation. Callers capture it before an async read
 * and pass it to {@link writeClaudeBillingByokEligibilityCache} so an
 * invalidation during the read discards the stale write.
 */
export function claudeBillingByokEligibilityCacheGeneration(): number {
  return invalidationGeneration;
}

/**
 * Returns the cached connection status for the owner, or null on a miss or an
 * expired entry. A hit refreshes the entry's LRU position.
 */
export function readClaudeBillingByokEligibilityCache(
  ownerKey: string,
  now: number = Date.now()
): ClaudeBillingByokEligibilityCacheHit | null {
  const entry = entries.get(ownerKey);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    entries.delete(ownerKey);
    return null;
  }
  entries.delete(ownerKey);
  entries.set(ownerKey, entry);
  return { connectionStatus: entry.connectionStatus };
}

/**
 * Stores the owner's derived connection status unless the generation changed
 * since the read started. Evicts the least-recently-used entry when over the
 * bound.
 */
export function writeClaudeBillingByokEligibilityCache(
  ownerKey: string,
  connectionStatus: ClaudeBillingConnectionStatus | null,
  generation: number,
  now: number = Date.now()
): void {
  if (generation !== invalidationGeneration) return;
  entries.delete(ownerKey);
  entries.set(ownerKey, {
    connectionStatus,
    expiresAt: now + CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS,
  });
  while (entries.size > CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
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
 * Drops every cached eligibility and bumps the generation for mutations whose
 * affected owners are not known individually, such as a deletion.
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
