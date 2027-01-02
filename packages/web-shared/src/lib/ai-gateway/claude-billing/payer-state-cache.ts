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
  tag?: string;
};

type InflightEntry = {
  promise: Promise<ClaudeBillingPayerState | null>;
  tag?: string | null;
  tagReady: Promise<string | null>;
  resolveTag: (tag: string | null) => void;
};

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
  return entry.tag === undefined
    ? { hit: true, state: entry.state }
    : { hit: true, state: entry.state, tag: entry.tag };
}

function storeClaudeBillingPayerState(
  ownerKey: string,
  state: ClaudeBillingPayerState | null,
  now: number,
  tag?: string
): void {
  entries.delete(ownerKey);
  entries.set(ownerKey, {
    state,
    promise: Promise.resolve(state),
    expiresAt: now + CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS,
    lastAccess: ++accessSequence,
    ...(tag === undefined ? {} : { tag }),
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
  now: number = Date.now(),
  tag?: string
): void {
  if (generation !== invalidationGeneration) return;
  storeClaudeBillingPayerState(ownerKey, state, now, tag);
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
  const expectedTag = options.expectedTag;
  const isAtLeastAsFresh = (candidate: string | null | undefined, required: string): boolean =>
    candidate !== undefined &&
    candidate !== null &&
    (candidate === required || options.isTagAtLeastAsFresh?.(candidate, required) === true);

  for (;;) {
    const entry = entries.get(ownerKey);
    if (entry !== undefined) {
      if (entry.expiresAt > Date.now()) {
        // Reuse a cached entry the caller's marker read has not caught up to,
        // as well as an exact match.
        if (expectedTag === undefined || isAtLeastAsFresh(entry.tag, expectedTag)) {
          entry.lastAccess = ++accessSequence;
          return entry.promise;
        }
      } else {
        entries.delete(ownerKey);
      }
    }

    const pending = inflight.get(ownerKey);
    if (pending) {
      let pendingTag = pending.tag;
      if (pendingTag === undefined) {
        if (expectedTag === undefined) return pending.promise;
        pendingTag = await pending.tagReady;
        if (inflight.get(ownerKey) !== pending) continue;
      }
      if (expectedTag === undefined || isAtLeastAsFresh(pendingTag, expectedTag)) {
        return pending.promise;
      }
    }

    let resolveTag!: (tag: string | null) => void;
    const tagReady = new Promise<string | null>(resolve => {
      resolveTag = resolve;
    });
    const inflightEntry: InflightEntry = {
      promise: Promise.resolve(null),
      tagReady,
      resolveTag,
      ...(expectedTag === undefined ? {} : { tag: expectedTag }),
    };
    if (expectedTag !== undefined) resolveTag(expectedTag);
    inflight.set(ownerKey, inflightEntry);
    inflightEntry.promise = Promise.resolve()
      .then(() =>
        load(tag => {
          if (inflightEntry.tag === undefined) {
            inflightEntry.tag = tag;
            inflightEntry.resolveTag(tag);
          }
        })
      )
      .then(({ state, tag, cache = true }) => {
        // A per-owner invalidation removes this entry from `inflight`; an
        // all-owner invalidation clears the map. A newer tag replaces it. Either
        // way, only the read that is still current and cacheable may store its
        // result.
        if (inflight.get(ownerKey) === inflightEntry && cache) {
          storeClaudeBillingPayerState(ownerKey, state, Date.now(), tag);
        }
        return state;
      })
      .catch(error => {
        if (inflightEntry.tag === undefined) inflightEntry.resolveTag(null);
        throw error;
      })
      .finally(() => {
        inflightEntry.resolveTag(inflightEntry.tag ?? null);
        if (inflight.get(ownerKey) === inflightEntry) inflight.delete(ownerKey);
      });
    return inflightEntry.promise;
  }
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
  const entry = entries.get(ownerKey);
  if (!entry || entry.tag !== previousTag) return;
  if (entry.state?.has_refusal !== expectedHasRefusal) return;
  entry.tag = nextTag;
}

/**
 * Drops the owner's cached payer state and discards an in-flight read for that
 * owner so it cannot write a stale result. Other owners keep their cached and
 * in-flight entries.
 */
export function invalidateClaudeBillingPayerState(ownerKey: string): void {
  invalidationGeneration += 1;
  entries.delete(ownerKey);
  const pending = inflight.get(ownerKey);
  if (pending) {
    pending.resolveTag(null);
    inflight.delete(ownerKey);
  }
}

/**
 * Drops every cached payer state and bumps the generation. Used by mutations
 * that change a payer's status without knowing its owning scopes.
 */
export function invalidateAllClaudeBillingPayerState(): void {
  invalidationGeneration += 1;
  entries.clear();
  for (const pending of inflight.values()) pending.resolveTag(null);
  inflight.clear();
}

/** Clears all cache state between tests. */
export function resetClaudeBillingPayerStateCacheForTest(): void {
  invalidationGeneration += 1;
  entries.clear();
  for (const pending of inflight.values()) pending.resolveTag(null);
  inflight.clear();
}
