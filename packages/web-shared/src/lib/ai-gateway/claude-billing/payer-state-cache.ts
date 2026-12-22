import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import type { ConnectionConnector } from '../connector';
import type { ClaudeBillingOwner } from './owner';

/**
 * The connection fields routing reads, and the reply of the web app's internal
 * payer-state route. `kilo_user_id` and `organization_id` name the owner the
 * connection is granted to, and `created_by` who wrote that grant.
 */
export type ClaudeBillingPayerState = Pick<
  ClaudeBillingConnectionRow,
  'status' | 'user_profile_id' | 'kilo_user_id' | 'organization_id' | 'created_by'
> & { connected_at: string | null; has_refusal: boolean; connector?: ConnectionConnector };

/**
 * Bounded, short-lived cache of the resolved Claude billing payer state for an
 * owner. `null` is a valid cached answer (the owner holds no usable link), so
 * cache reads distinguish a cached negative result from a miss.
 *
 * The module is a dependency-free leaf so `payer-state.ts`, `store.ts`, and the
 * OAuth callback route can import it without creating a cycle. Mutations
 * invalidate affected owners and bump a monotonic generation, so a read that
 * started before the mutation cannot write its stale result back after it.
 */

/** How long one payer state stays fresh. */
export const CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS = 30_000;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES = 1024;

type CacheEntry = {
  value: ClaudeBillingPayerState | null;
  expiresAt: number;
};

type InflightEntry = {
  promise: Promise<ClaudeBillingPayerState | null>;
};

const entries = new Map<string, CacheEntry>();
const inflight = new Map<string, InflightEntry>();
let invalidationGeneration = 0;

/**
 * Stable cache identity for an owner. Organization identifiers compare without
 * case, matching the database read.
 */
export function claudeBillingPayerStateOwnerKey(owner: ClaudeBillingOwner): string {
  switch (owner.kind) {
    case 'personal':
      return `user:${owner.kiloUserId}`;
    case 'organization':
      return `org:${owner.organizationId.toLowerCase()}`;
  }
}

/**
 * The current invalidation generation. Callers capture it before an async read
 * and pass it to {@link writeClaudeBillingPayerStateCache} so an invalidation
 * during the read discards the stale write.
 */
export function claudeBillingPayerStateCacheGeneration(): number {
  return invalidationGeneration;
}

/**
 * Returns the cached payer state for the owner, or `undefined` on a miss or an
 * expired entry. A cached `null` is a hit and refreshes the entry's LRU position.
 */
export function readClaudeBillingPayerStateCache(
  ownerKey: string,
  now: number = Date.now()
): ClaudeBillingPayerState | null | undefined {
  const entry = entries.get(ownerKey);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    entries.delete(ownerKey);
    return undefined;
  }
  entries.delete(ownerKey);
  entries.set(ownerKey, entry);
  return entry.value;
}

/**
 * Stores the owner's payer state unless the generation changed since the read
 * started. Evicts the least-recently-used entry when over the bound.
 */
export function writeClaudeBillingPayerStateCache(
  ownerKey: string,
  value: ClaudeBillingPayerState | null,
  generation: number,
  now: number = Date.now()
): void {
  if (generation !== invalidationGeneration) return;
  entries.delete(ownerKey);
  entries.set(ownerKey, {
    value,
    expiresAt: now + CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS,
  });
  while (entries.size > CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * Returns the cached payer state or runs `load` once for concurrent misses of
 * the same owner. A rejected load is never cached, and its in-flight entry is
 * removed so the next call retries.
 */
export async function getOrLoadClaudeBillingPayerState(
  ownerKey: string,
  load: () => Promise<ClaudeBillingPayerState | null>
): Promise<ClaudeBillingPayerState | null> {
  const cached = readClaudeBillingPayerStateCache(ownerKey);
  if (cached !== undefined) return cached;

  const pending = inflight.get(ownerKey);
  if (pending) return await pending.promise;

  const generation = invalidationGeneration;
  const entry: InflightEntry = {
    promise: Promise.resolve(null),
  };
  entry.promise = Promise.resolve()
    .then(load)
    .then(value => {
      writeClaudeBillingPayerStateCache(ownerKey, value, generation);
      return value;
    })
    .finally(() => {
      if (inflight.get(ownerKey) === entry) inflight.delete(ownerKey);
    });
  inflight.set(ownerKey, entry);
  return await entry.promise;
}

/**
 * Drops the owner's cached payer state and bumps the generation so any
 * in-flight read cannot write a stale result back.
 */
export function invalidateClaudeBillingPayerState(ownerKey: string): void {
  invalidationGeneration += 1;
  entries.delete(ownerKey);
  inflight.delete(ownerKey);
}

/**
 * Drops every cached payer state and bumps the generation. Used by mutations
 * that change a payer without knowing every scope that holds it.
 */
export function invalidateAllClaudeBillingPayerState(): void {
  invalidationGeneration += 1;
  entries.clear();
  inflight.clear();
}

/** Clears all cache state between tests. */
export function resetClaudeBillingPayerStateCacheForTest(): void {
  invalidationGeneration += 1;
  entries.clear();
  inflight.clear();
}
