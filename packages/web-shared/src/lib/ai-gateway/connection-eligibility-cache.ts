/**
 * Short-lived, bounded caches for per-owner connection eligibility on the auto-routing
 * decision path. This leaf module has no imports so store and routing modules can
 * invalidate their entries without creating dependency cycles.
 */

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_MAX_OWNERS = 256;
const DEFAULT_MAX_CANDIDATE_SETS_PER_OWNER = 16;

export type ConnectionEligibilityCacheOptions = {
  ttlMs?: number;
  maxOwners?: number;
  maxCandidateSetsPerOwner?: number;
  now?: () => number;
};

export type ConnectionEligibilityCache<T> = {
  get(ownerKey: string, candidateIds: readonly string[], load: () => Promise<T>): Promise<T>;
  clear(): void;
};

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

function candidateSetKey(candidateIds: readonly string[]): string {
  return JSON.stringify([...new Set(candidateIds)].sort());
}

export function createConnectionEligibilityCache<T>(
  options: ConnectionEligibilityCacheOptions = {}
): ConnectionEligibilityCache<T> {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxOwners = options.maxOwners ?? DEFAULT_MAX_OWNERS;
  const maxCandidateSetsPerOwner =
    options.maxCandidateSetsPerOwner ?? DEFAULT_MAX_CANDIDATE_SETS_PER_OWNER;
  const now = options.now ?? Date.now;

  const owners = new Map<string, Map<string, CacheEntry<T>>>();
  const inflight = new Map<string, Promise<T>>();
  let generation = 0;

  const entryKey = (ownerKey: string, candidateKey: string) => `${ownerKey}\u0000${candidateKey}`;

  const store = (ownerKey: string, candidateKey: string, value: T): void => {
    const existing = owners.get(ownerKey);
    if (existing) {
      owners.delete(ownerKey);
      existing.delete(candidateKey);
    }
    const bucket = existing ?? new Map<string, CacheEntry<T>>();
    bucket.set(candidateKey, { value, expiresAt: now() + ttlMs });
    while (bucket.size > maxCandidateSetsPerOwner) {
      const oldest = bucket.keys().next().value;
      if (oldest === undefined) break;
      bucket.delete(oldest);
    }
    owners.set(ownerKey, bucket);
    while (owners.size > maxOwners) {
      const oldest = owners.keys().next().value;
      if (oldest === undefined) break;
      owners.delete(oldest);
    }
  };

  const get = (
    ownerKey: string,
    candidateIds: readonly string[],
    load: () => Promise<T>
  ): Promise<T> => {
    const candidateKey = candidateSetKey(candidateIds);
    const current = now();
    const bucket = owners.get(ownerKey);
    if (bucket) {
      const entry = bucket.get(candidateKey);
      if (entry) {
        if (entry.expiresAt > current) {
          owners.delete(ownerKey);
          bucket.delete(candidateKey);
          bucket.set(candidateKey, entry);
          owners.set(ownerKey, bucket);
          return Promise.resolve(entry.value);
        }
        bucket.delete(candidateKey);
        if (bucket.size === 0) owners.delete(ownerKey);
      }
    }

    const key = entryKey(ownerKey, candidateKey);
    const pending = inflight.get(key);
    if (pending) return pending;

    const startedGeneration = generation;
    let loaded: Promise<T>;
    try {
      loaded = Promise.resolve(load());
    } catch (error) {
      loaded = Promise.reject(error);
    }
    const promise: Promise<T> = loaded
      .then(value => {
        if (generation === startedGeneration) store(ownerKey, candidateKey, value);
        return value;
      })
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
    inflight.set(key, promise);
    return promise;
  };

  const clear = (): void => {
    generation += 1;
    owners.clear();
    inflight.clear();
  };

  return { get, clear };
}

const chatGptEligibilityCache = createConnectionEligibilityCache<Set<string> | null>();
const claudeBillingEligibilityCache = createConnectionEligibilityCache<ReadonlySet<string>>();

export function getCachedOpenAiChatGptByokModelIds(
  ownerKey: string,
  candidateModelIds: readonly string[],
  load: () => Promise<Set<string> | null>
): Promise<Set<string> | null> {
  return chatGptEligibilityCache.get(ownerKey, candidateModelIds, load);
}

export function getCachedClaudeBillingServedModelIds(
  ownerKey: string,
  candidateModelIds: readonly string[],
  load: () => Promise<ReadonlySet<string>>
): Promise<ReadonlySet<string>> {
  return claudeBillingEligibilityCache.get(ownerKey, candidateModelIds, load);
}

export function invalidateOpenAiChatGptEligibilityCache(): void {
  chatGptEligibilityCache.clear();
}

export function invalidateClaudeBillingEligibilityCache(): void {
  claudeBillingEligibilityCache.clear();
}
