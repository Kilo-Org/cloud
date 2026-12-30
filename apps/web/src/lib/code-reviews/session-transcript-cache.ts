import {
  CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS,
  isTerminalReviewStatus,
} from '@kilocode/app-shared/code-review';

export const SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES = 200;
export const SESSION_TRANSCRIPT_CACHE_MAX_ENTRY_BYTES = 1_000_000;
export const SESSION_TRANSCRIPT_CACHE_MAX_TOTAL_BYTES = 8_000_000;
export const SESSION_TRANSCRIPT_ACTIVE_TTL_MS = CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS + 1000;
// Terminal transcripts are reconciled every base poll interval after completion, so their cache
// must expire between polls to let late ingest be observed.
export const SESSION_TRANSCRIPT_TERMINAL_TTL_MS =
  CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS - 500;

export type SessionTranscriptCacheKey = {
  reviewId: string;
  sessionId: string;
  status: string;
  variant?: string;
  ownerScope?: string;
};

type CacheEntry = {
  key: string;
  value: unknown;
  expiresAt: number;
  reviewId: string;
  sessionId: string;
  ownerScope?: string;
  sizeBytes: number;
};

type InFlightEntry = {
  key: string;
  promise: Promise<unknown>;
  reviewId: string;
  sessionId: string;
  ownerScope?: string;
  invalidated: boolean;
};

const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
let totalEntryBytes = 0;

export function getSessionTranscriptCacheKey(key: SessionTranscriptCacheKey): string {
  return [
    key.reviewId,
    key.ownerScope ?? 'unscoped',
    key.sessionId,
    key.status,
    key.variant ?? 'default',
  ].join(':');
}

export function getSessionTranscriptCacheTtlMs(status: string): number {
  return isTerminalReviewStatus(status)
    ? SESSION_TRANSCRIPT_TERMINAL_TTL_MS
    : SESSION_TRANSCRIPT_ACTIVE_TTL_MS;
}

function estimateSerializedSizeBytes(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function deleteCacheEntry(key: string) {
  const entry = entries.get(key);
  if (!entry) return;
  totalEntryBytes -= entry.sizeBytes;
  entries.delete(key);
}

function pruneExpiredEntries(now: number) {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) {
      deleteCacheEntry(key);
    }
  }
}

function setCacheEntry(entry: CacheEntry) {
  if (entry.sizeBytes > SESSION_TRANSCRIPT_CACHE_MAX_ENTRY_BYTES) return;
  pruneExpiredEntries(Date.now());
  deleteCacheEntry(entry.key);
  entries.set(entry.key, entry);
  totalEntryBytes += entry.sizeBytes;
  while (
    entries.size > SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES ||
    totalEntryBytes > SESSION_TRANSCRIPT_CACHE_MAX_TOTAL_BYTES
  ) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) break;
    deleteCacheEntry(oldestKey);
  }
}

export async function getCachedSessionTranscript<T>(
  key: SessionTranscriptCacheKey,
  load: () => Promise<T>,
  options: { shouldCache?: (value: T) => boolean } = {}
): Promise<T> {
  const cacheKey = getSessionTranscriptCacheKey(key);
  const now = Date.now();
  pruneExpiredEntries(now);
  const cached = entries.get(cacheKey);
  if (cached) {
    entries.delete(cacheKey);
    entries.set(cacheKey, cached);
    return cached.value as T;
  }

  const pending = inFlight.get(cacheKey);
  if (pending) {
    return pending.promise as Promise<T>;
  }

  const shouldCache = options.shouldCache ?? (() => true);
  const canStoreValue = (value: T) => {
    if (!shouldCache(value)) return false;
    // Empty terminal transcripts can be filled in by a late ingest; never cache them.
    if (Array.isArray(value) && value.length === 0 && isTerminalReviewStatus(key.status)) {
      return false;
    }
    return true;
  };
  const promiseEntry: InFlightEntry = {
    key: cacheKey,
    promise: Promise.resolve(),
    reviewId: key.reviewId,
    sessionId: key.sessionId,
    ownerScope: key.ownerScope,
    invalidated: false,
  };
  const promise = load().then(value => {
    if (!promiseEntry.invalidated && canStoreValue(value)) {
      const sizeBytes = estimateSerializedSizeBytes(value);
      if (sizeBytes <= SESSION_TRANSCRIPT_CACHE_MAX_ENTRY_BYTES) {
        setCacheEntry({
          key: cacheKey,
          value,
          expiresAt: Date.now() + getSessionTranscriptCacheTtlMs(key.status),
          reviewId: key.reviewId,
          sessionId: key.sessionId,
          ownerScope: key.ownerScope,
          sizeBytes,
        });
      }
    }
    return value;
  });
  promiseEntry.promise = promise;
  if (inFlight.size >= SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES) {
    const oldestKey = inFlight.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = inFlight.get(oldestKey);
      if (oldest) oldest.invalidated = true;
      inFlight.delete(oldestKey);
    }
  }
  inFlight.set(cacheKey, promiseEntry);
  try {
    return await promise;
  } finally {
    if (inFlight.get(cacheKey) === promiseEntry) {
      inFlight.delete(cacheKey);
    }
  }
}

function matchesInvalidation(
  entry: { reviewId: string; sessionId: string; ownerScope?: string },
  filter: {
    reviewId?: string;
    ownerScope?: string;
    sessionIds?: readonly (string | null | undefined)[];
  }
): boolean {
  if (filter.reviewId && entry.reviewId === filter.reviewId) return true;
  if (filter.ownerScope && entry.ownerScope === filter.ownerScope) return true;
  if (filter.sessionIds?.some(sessionId => sessionId && entry.sessionId === sessionId)) return true;
  return false;
}

export function invalidateSessionTranscriptCache(filter?: {
  reviewId?: string;
  ownerScope?: string;
  sessionIds?: readonly (string | null | undefined)[];
}): number {
  let removed = 0;
  if (!filter || (!filter.reviewId && !filter.ownerScope && !filter.sessionIds?.some(Boolean))) {
    removed += entries.size;
    entries.clear();
    totalEntryBytes = 0;
    for (const pending of inFlight.values()) {
      pending.invalidated = true;
      removed += 1;
    }
    inFlight.clear();
    return removed;
  }
  for (const [key, entry] of entries) {
    if (matchesInvalidation(entry, filter)) {
      deleteCacheEntry(key);
      removed += 1;
    }
  }
  for (const [key, pending] of inFlight) {
    if (matchesInvalidation(pending, filter)) {
      pending.invalidated = true;
      inFlight.delete(key);
      removed += 1;
    }
  }
  return removed;
}

export function clearSessionTranscriptCache(): void {
  invalidateSessionTranscriptCache();
}

export function getSessionTranscriptCacheSize(): number {
  pruneExpiredEntries(Date.now());
  return entries.size;
}
