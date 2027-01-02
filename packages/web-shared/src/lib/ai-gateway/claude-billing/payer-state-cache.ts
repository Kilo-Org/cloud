import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import type { ConnectionConnector } from '../connector';
import {
  CLAUDE_BILLING_OWNER_CACHE_MAX_ENTRIES,
  CLAUDE_BILLING_OWNER_CACHE_TTL_MS,
  createBoundedOwnerCache,
} from './bounded-owner-cache';

export { claudeBillingOwnerKey as claudeBillingPayerStateOwnerKey } from './owner';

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
export const CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS = CLAUDE_BILLING_OWNER_CACHE_TTL_MS;

/** Upper bound on cached owners; the oldest entry is evicted first (LRU). */
export const CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES = CLAUDE_BILLING_OWNER_CACHE_MAX_ENTRIES;

export type ClaudeBillingPayerStateCacheRead =
  | { hit: true; state: ClaudeBillingPayerState | null; tag?: string }
  | { hit: false };

export type ClaudeBillingPayerStateLoadResult = {
  state: ClaudeBillingPayerState | null;
  tag: string;
  /** Whether the result may be stored in the process-local cache. */
  cache?: boolean;
};

export type ClaudeBillingPayerStateLoadOptions = {
  /** Only reuse cached or in-flight work at least as fresh as this tag. */
  expectedTag?: string;
  /** Whether a tag was observed at least as recently as another. */
  isTagAtLeastAsFresh?: (candidate: string, required: string) => boolean;
};

const cache = createBoundedOwnerCache<ClaudeBillingPayerState | null>({
  ttlMs: CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS,
  maxEntries: CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES,
  discardInflightOnAnyInvalidation: false,
});

/**
 * The current invalidation generation. Callers capture it before an async read
 * and pass it to {@link writeClaudeBillingPayerStateCache} so a stale result
 * started before an invalidation is discarded.
 */
export function claudeBillingPayerStateCacheGeneration(): number {
  return cache.generation();
}

/**
 * Returns the cached payer state for the owner, including a cached `null`, or a
 * miss when absent or expired. A hit refreshes the entry's LRU position.
 */
export function readClaudeBillingPayerStateCache(
  ownerKey: string,
  now: number = Date.now()
): ClaudeBillingPayerStateCacheRead {
  const result = cache.read(ownerKey, now);
  if (!result.hit) return { hit: false };
  return result.tag === undefined
    ? { hit: true, state: result.value }
    : { hit: true, state: result.value, tag: result.tag };
}

/**
 * Stores the owner's payer state unless the generation changed since the read
 * started. Evicts the least-recently-used entry when over the bound.
 */
export function writeClaudeBillingPayerStateCache(
  ownerKey: string,
  state: ClaudeBillingPayerState | null,
  generation: number,
  now: number = Date.now(),
  tag?: string
): void {
  cache.write(ownerKey, state, generation, now, tag);
}

/**
 * Returns the cached payer state or runs `load` once for concurrent misses (or
 * concurrent stale entries) of the same owner. A rejected load is never cached,
 * and its in-flight entry is removed so the next call retries. Loads can report
 * the tag observed before their state read through the callback passed to
 * `load`, or `null` when their result must not be joined by a stale reload.
 */
export async function getOrLoadClaudeBillingPayerState(
  ownerKey: string,
  load: (setStartTag: (tag: string | null) => void) => Promise<ClaudeBillingPayerStateLoadResult>,
  options: ClaudeBillingPayerStateLoadOptions = {}
): Promise<ClaudeBillingPayerState | null> {
  return cache.getOrLoad(
    ownerKey,
    async setStartTag => {
      const { state, tag, cache: cacheResult = true } = await load(setStartTag);
      return { value: state, tag, cache: cacheResult };
    },
    options
  );
}

/**
 * Aligns a locally preserved cache entry with a marker this instance published
 * for it. Only an entry that still carries the tag and refusal state observed
 * before publication is updated, so a concurrent reload is never re-tagged.
 */
export function refreshClaudeBillingPayerStateCacheTag(
  ownerKey: string,
  previousTag: string | undefined,
  nextTag: string,
  expectedHasRefusal: boolean
): void {
  cache.updateTag(
    ownerKey,
    previousTag,
    nextTag,
    state => state?.has_refusal === expectedHasRefusal
  );
}

/**
 * Drops the owner's cached payer state and discards an in-flight read for that
 * owner so it cannot write a stale result. Other owners keep their cached and
 * in-flight entries.
 */
export function invalidateClaudeBillingPayerState(ownerKey: string): void {
  cache.invalidate(ownerKey);
}

/**
 * Drops every cached payer state and bumps the generation. Used by mutations
 * that change a payer's status without knowing its owning scopes.
 */
export function invalidateAllClaudeBillingPayerState(): void {
  cache.invalidateAll();
}

/** Clears all cache state between tests. */
export function resetClaudeBillingPayerStateCacheForTest(): void {
  cache.resetForTest();
}
