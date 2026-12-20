import type { ClaudeBillingOwner } from './claude-billing/owner';
import type { OpenAiChatGptOwner } from './openai-chatgpt/store';

/** How long a cached catalog BYOK eligibility boolean stays fresh. */
export const CATALOG_BILLING_CACHE_TTL_MS = 30_000;

/** Maximum number of owners kept in each cache before the oldest entry is evicted. */
export const CATALOG_BILLING_CACHE_MAX_ENTRIES = 1_000;

/**
 * The loader result: a boolean is cacheable, while `null` marks a transient
 * outcome that must not be cached so the next request retries the live lookup.
 */
type CatalogBillingAvailabilityLoader = () => Promise<boolean | null>;

type CacheEntry =
  | { kind: 'value'; value: boolean; expiresAt: number }
  | { kind: 'pending'; promise: Promise<boolean | null>; expiresAt: number };

/**
 * A bounded per-key boolean cache with a TTL, LRU eviction, and in-flight
 * request coalescing. Invalidation removes the entry, and a pending lookup
 * only writes back when its entry is still the one in the map, so a mutation
 * that lands while a read is in flight cannot let that read repopulate stale
 * state.
 */
class BoundedBooleanCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries: number) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  async get(key: string, load: CatalogBillingAvailabilityLoader): Promise<boolean | null> {
    const now = Date.now();
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.expiresAt > now) {
        // Refresh the insertion order so eviction drops the least recently used entry.
        this.entries.delete(key);
        this.entries.set(key, existing);
        return existing.kind === 'pending' ? existing.promise : existing.value;
      }
      this.entries.delete(key);
    }

    let resolvePending!: (value: boolean | null) => void;
    let rejectPending!: (reason: unknown) => void;
    const promise = new Promise<boolean | null>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    const entry: CacheEntry = { kind: 'pending', promise, expiresAt: now + this.ttlMs };
    this.entries.set(key, entry);
    this.evictOldest();

    let loaded: Promise<boolean | null>;
    try {
      loaded = Promise.resolve(load());
    } catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      rejectPending(error);
      return promise;
    }

    loaded.then(
      value => {
        if (this.entries.get(key) === entry) {
          this.entries.delete(key);
          if (value !== null) {
            this.entries.set(key, {
              kind: 'value',
              value,
              expiresAt: Date.now() + this.ttlMs,
            });
          }
        }
        resolvePending(value);
      },
      error => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        rejectPending(error);
      }
    );

    return promise;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  private evictOldest(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
    }
  }
}

function openAiChatGptCatalogCacheKey(owner: OpenAiChatGptOwner): string {
  if (owner.scope === 'shared_services') {
    return `shared-services:${owner.organizationId.toLowerCase()}`;
  }
  return `member:${owner.kiloUserId}:${owner.organizationId?.toLowerCase() ?? 'personal'}`;
}

function claudeBillingCatalogCacheKey(owner: ClaudeBillingOwner): string {
  if (owner.kind === 'personal') return `personal:${owner.kiloUserId}`;
  return `organization:${owner.organizationId.toLowerCase()}`;
}

const openAiChatGptCache = new BoundedBooleanCache(
  CATALOG_BILLING_CACHE_TTL_MS,
  CATALOG_BILLING_CACHE_MAX_ENTRIES
);
const claudeBillingCache = new BoundedBooleanCache(
  CATALOG_BILLING_CACHE_TTL_MS,
  CATALOG_BILLING_CACHE_MAX_ENTRIES
);

/** Whether an owner's ChatGPT connection can serve catalog models, cached per owner. */
export function getCachedOpenAiChatGptByokAvailability(
  owner: OpenAiChatGptOwner,
  load: CatalogBillingAvailabilityLoader
): Promise<boolean | null> {
  return openAiChatGptCache.get(openAiChatGptCatalogCacheKey(owner), load);
}

/** Drops one ChatGPT owner's cached catalog eligibility. */
export function invalidateOpenAiChatGptByokAvailability(owner: OpenAiChatGptOwner): void {
  openAiChatGptCache.invalidate(openAiChatGptCatalogCacheKey(owner));
}

/** Drops every ChatGPT owner's cached catalog eligibility. */
export function clearOpenAiChatGptByokAvailabilityCache(): void {
  openAiChatGptCache.clear();
}

/** Whether an owner's Claude billing link is connected, cached per owner. */
export function getCachedClaudeBillingByokAvailability(
  owner: ClaudeBillingOwner,
  load: CatalogBillingAvailabilityLoader
): Promise<boolean | null> {
  return claudeBillingCache.get(claudeBillingCatalogCacheKey(owner), load);
}

/** Drops one Claude billing owner's cached catalog eligibility. */
export function invalidateClaudeBillingByokAvailability(owner: ClaudeBillingOwner): void {
  claudeBillingCache.invalidate(claudeBillingCatalogCacheKey(owner));
}

/** Drops every Claude billing owner's cached catalog eligibility. */
export function clearClaudeBillingByokAvailabilityCache(): void {
  claudeBillingCache.clear();
}
