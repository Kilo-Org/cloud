import type { RouteExecutionOutput } from '../routes';

export const BILLING_RESULT_CACHE_TTL_MS = 5 * 60 * 1000;
export const BILLING_RESULT_CACHE_MAX_ENTRIES = 16;
export const BILLING_RESULT_CACHE_MAX_BYTES = 4 * 1024 * 1024;

export type BillingResultCacheOptions = {
  ttlMs: number;
  maxEntries: number;
  maxBytes: number;
};

type BillingResultCacheEntry = {
  expiresAtMs: number;
  byteLength: number;
  output: RouteExecutionOutput;
};

/**
 * Bounded in-memory cache for successful billing route outputs.
 * Entries expire after a short TTL and are evicted LRU when entry or byte caps are reached.
 */
export class BillingResultCache {
  private readonly entries = new Map<string, BillingResultCacheEntry>();
  private totalBytes = 0;

  constructor(private readonly options: BillingResultCacheOptions) {}

  get(key: string, nowMs: number = Date.now()): RouteExecutionOutput | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAtMs <= nowMs) {
      this.deleteEntry(key, entry);
      return undefined;
    }
    // Refresh recency so eviction removes the least recently used entry.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.output;
  }

  set(key: string, output: RouteExecutionOutput, nowMs: number = Date.now()): void {
    if (this.options.maxEntries <= 0) return;
    const byteLength = output.encodedBody.byteLength;
    if (byteLength > this.options.maxBytes) return;
    this.pruneExpired(nowMs);
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.deleteEntry(key, existing);
    }
    while (
      this.entries.size >= this.options.maxEntries ||
      this.totalBytes + byteLength > this.options.maxBytes
    ) {
      const oldest = this.entries.entries().next().value;
      if (oldest === undefined) break;
      this.deleteEntry(oldest[0], oldest[1]);
    }
    this.entries.set(key, {
      expiresAtMs: nowMs + this.options.ttlMs,
      byteLength,
      output,
    });
    this.totalBytes += byteLength;
  }

  invalidate(key?: string): void {
    if (key === undefined) {
      this.entries.clear();
      this.totalBytes = 0;
      return;
    }
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.deleteEntry(key, existing);
    }
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) {
        this.deleteEntry(key, entry);
      }
    }
  }

  private deleteEntry(key: string, entry: BillingResultCacheEntry): void {
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.byteLength);
  }
}
