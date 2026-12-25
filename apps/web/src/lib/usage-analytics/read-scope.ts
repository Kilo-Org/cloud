import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';

/** The most cached lookups one usage read scope keeps before evicting the oldest. */
export const USAGE_READ_SCOPE_MAX_ENTRIES = 64;

/** How long a cached lookup stays valid if a scope somehow outlives its request. */
export const USAGE_READ_SCOPE_TTL_MS = 10_000;

type CacheEntry = {
  promise: Promise<unknown>;
  expiresAt: number;
};

export type UsageReadScopeOptions = {
  maxSize?: number;
  ttlMs?: number;
  now?: () => number;
  /** Epoch millis by which work under this scope must finish. */
  deadlineAt?: number;
};

/**
 * Deduplicates the shared lookups of concurrent usage reads in one request.
 *
 * Entries are promises, so callers that ask for the same key while the first
 * lookup is still running wait for it instead of starting another query. A
 * rejected lookup is evicted so a later read can try again.
 */
export class UsageReadScope {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxSize: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly deadlineAt: number | undefined;

  constructor({
    maxSize = USAGE_READ_SCOPE_MAX_ENTRIES,
    ttlMs = USAGE_READ_SCOPE_TTL_MS,
    now = Date.now,
    deadlineAt,
  }: UsageReadScopeOptions = {}) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new RangeError('UsageReadScope maxSize must be a positive integer');
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError('UsageReadScope ttlMs must be a positive finite number');
    }
    if (deadlineAt !== undefined && !Number.isFinite(deadlineAt)) {
      throw new RangeError('UsageReadScope deadlineAt must be a finite number');
    }
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.now = now;
    this.deadlineAt = deadlineAt;
  }

  /**
   * Milliseconds left before the scope's deadline, rounded down and never less
   * than 1 while time remains, or 0 once the deadline has elapsed. Undefined
   * when the scope has no deadline.
   */
  remainingTimeoutMs(): number | undefined {
    if (this.deadlineAt === undefined) return undefined;
    const remaining = this.deadlineAt - this.now();
    if (remaining <= 0) return 0;
    return Math.max(1, Math.trunc(remaining));
  }

  /** The number of unexpired lookups currently cached. */
  get size(): number {
    this.evictExpired();
    return this.entries.size;
  }

  /** Returns the cached lookup for `key`, running `load` only when absent or expired. */
  get<T>(key: string, load: () => Promise<T> | T): Promise<T> {
    this.evictExpired();
    const existing = this.entries.get(key);
    if (existing !== undefined) return existing.promise as Promise<T>;

    while (this.entries.size >= this.maxSize) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }

    let promise: Promise<T>;
    try {
      promise = Promise.resolve(load());
    } catch (error) {
      promise = Promise.reject(error);
    }
    const entry: CacheEntry = { promise, expiresAt: this.now() + this.ttlMs };
    this.entries.set(key, entry);
    void promise.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return promise;
  }

  /** Drops every cached lookup. */
  clear(): void {
    this.entries.clear();
  }

  private evictExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}

const storage = new AsyncLocalStorage<UsageReadScope>();

/** The active usage read scope of this async context, if any. */
export function currentUsageReadScope(): UsageReadScope | undefined {
  return storage.getStore();
}

/**
 * Runs `work` under a usage read scope. Nested calls reuse the active scope so
 * work keeps its parent's deadline and shared lookup cache; otherwise a fresh
 * scope is created and always cleared when `work` settles, so no cached lookup
 * outlives the request.
 */
export async function withUsageReadScope<T>(
  work: () => Promise<T>,
  options?: UsageReadScopeOptions
): Promise<T> {
  if (currentUsageReadScope()) {
    return await work();
  }
  const scope = new UsageReadScope(options);
  try {
    return await storage.run(scope, work);
  } finally {
    scope.clear();
  }
}
