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
 * Bounded, short-lived cache of an owner's projected Claude payer state
 * (including `null` for no link). Mutations invalidate affected owners, and a
 * read that started before the mutation cannot write its stale result back
 * after it.
 *
 * The module is a dependency-free leaf (type-only imports) so `payer-state.ts`,
 * `store.ts`, and the web app's deletion code can import it without creating a
 * cycle.
 */

/** How long one payer state stays fresh. */
export const CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS = 30_000;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES = 1024;

type CacheEntry = {
  state: ClaudeBillingPayerState | null;
  promise: Promise<ClaudeBillingPayerState | null>;
  expiresAt: number;
  lastAccess: number;
};

type InflightEntry = {
  promise: Promise<ClaudeBillingPayerState | null>;
};

export type ClaudeBillingPayerStateCacheRead =
  | { hit: true; state: ClaudeBillingPayerState | null }
  | { hit: false };

const entries = new Map<string, CacheEntry>();
const inflight = new Map<string, InflightEntry>();
let invalidationGeneration = 0;
let accessSequence = 0;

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
 * and pass it to {@link writeClaudeBillingPayerStateCache} so a stale result
 * started before an invalidation is discarded.
 */
export function claudeBillingPayerStateCacheGeneration(): number {
  return invalidationGeneration;
}

/**
 * Returns the cached payer state for the owner, including a cached `null`, or a
 * miss when absent or expired. A hit refreshes the entry's LRU position.
 */
export function readClaudeBillingPayerStateCache(
  ownerKey: string,
  now: number = Date.now()
): ClaudeBillingPayerStateCacheRead {
  const entry = entries.get(ownerKey);
  if (!entry) return { hit: false };
  if (entry.expiresAt <= now) {
    entries.delete(ownerKey);
    return { hit: false };
  }
  entry.lastAccess = ++accessSequence;
  return { hit: true, state: entry.state };
}

function storeClaudeBillingPayerState(
  ownerKey: string,
  state: ClaudeBillingPayerState | null,
  now: number
): void {
  entries.delete(ownerKey);
  entries.set(ownerKey, {
    state,
    promise: Promise.resolve(state),
    expiresAt: now + CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS,
    lastAccess: ++accessSequence,
  });
  while (entries.size > CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestAccess = Infinity;
    for (const [key, entry] of entries) {
      if (entry.lastAccess < oldestAccess) {
        oldestAccess = entry.lastAccess;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) break;
    entries.delete(oldestKey);
  }
}

/**
 * Stores the owner's payer state unless the generation changed since the read
 * started. Evicts the least-recently-used entry when over the bound.
 */
export function writeClaudeBillingPayerStateCache(
  ownerKey: string,
  state: ClaudeBillingPayerState | null,
  generation: number,
  now: number = Date.now()
): void {
  if (generation !== invalidationGeneration) return;
  storeClaudeBillingPayerState(ownerKey, state, now);
}

/**
 * Returns the cached payer state or runs `load` once for concurrent misses of
 * the same owner. A rejected load is never cached, and its in-flight entry is
 * removed so the next call retries.
 */
export function getOrLoadClaudeBillingPayerState(
  ownerKey: string,
  load: () => Promise<ClaudeBillingPayerState | null>,
  shouldCache?: (state: ClaudeBillingPayerState | null) => boolean
): Promise<ClaudeBillingPayerState | null> {
  const entry = entries.get(ownerKey);
  if (entry !== undefined) {
    if (entry.expiresAt > Date.now()) {
      entry.lastAccess = ++accessSequence;
      return entry.promise;
    }
    entries.delete(ownerKey);
  }

  const pending = inflight.get(ownerKey);
  if (pending) return pending.promise;

  const inflightEntry: InflightEntry = {
    promise: Promise.resolve(null),
  };
  inflightEntry.promise = Promise.resolve()
    .then(load)
    .then(state => {
      // A per-owner invalidation removes this entry from `inflight`; an
      // all-owner invalidation clears the map. Either way, only the read that
      // is still current may cache its result, so invalidating one owner does
      // not discard another owner's in-flight write.
      if (
        inflight.get(ownerKey) === inflightEntry &&
        (shouldCache === undefined || shouldCache(state))
      ) {
        storeClaudeBillingPayerState(ownerKey, state, Date.now());
      }
      return state;
    })
    .finally(() => {
      if (inflight.get(ownerKey) === inflightEntry) inflight.delete(ownerKey);
    });
  inflight.set(ownerKey, inflightEntry);
  return inflightEntry.promise;
}

/**
 * Drops the owner's cached payer state and discards an in-flight read for that
 * owner so it cannot write a stale result. Other owners keep their cached and
 * in-flight entries.
 */
export function invalidateClaudeBillingPayerState(ownerKey: string): void {
  invalidationGeneration += 1;
  entries.delete(ownerKey);
  inflight.delete(ownerKey);
}

/**
 * Drops every cached payer state and bumps the generation. Used by mutations
 * that change a payer's status without knowing its owning scopes.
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
