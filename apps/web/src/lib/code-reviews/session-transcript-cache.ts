import { isTerminalReviewStatus } from '@kilocode/app-shared/code-review';

export const SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES = 200;
export const SESSION_TRANSCRIPT_ACTIVE_TTL_MS = 1000;
export const SESSION_TRANSCRIPT_TERMINAL_TTL_MS = 1500;

export type SessionTranscriptCacheKey = {
  reviewId: string;
  sessionId: string;
  status: string;
  variant?: string;
};

type CacheEntry = {
  key: string;
  value: unknown;
  expiresAt: number;
  reviewId: string;
  sessionId: string;
};

type InFlightEntry = {
  key: string;
  promise: Promise<unknown>;
  reviewId: string;
  sessionId: string;
  invalidated: boolean;
};

const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();

export function getSessionTranscriptCacheKey(key: SessionTranscriptCacheKey): string {
  return `${key.sessionId}:${key.status}:${key.variant ?? 'default'}`;
}

export function getSessionTranscriptCacheTtlMs(status: string): number {
  return isTerminalReviewStatus(status)
    ? SESSION_TRANSCRIPT_TERMINAL_TTL_MS
    : SESSION_TRANSCRIPT_ACTIVE_TTL_MS;
}

function setCacheEntry(entry: CacheEntry) {
  entries.delete(entry.key);
  entries.set(entry.key, entry);
  while (entries.size > SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) break;
    entries.delete(oldestKey);
  }
}

export async function getCachedSessionTranscript<T>(
  key: SessionTranscriptCacheKey,
  load: () => Promise<T>,
  options: { shouldCache?: (value: T) => boolean } = {}
): Promise<T> {
  const cacheKey = getSessionTranscriptCacheKey(key);
  const now = Date.now();
  const cached = entries.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > now) {
      entries.delete(cacheKey);
      entries.set(cacheKey, cached);
      return cached.value as T;
    }
    entries.delete(cacheKey);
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
    invalidated: false,
  };
  const promise = load().then(value => {
    if (!promiseEntry.invalidated && canStoreValue(value)) {
      setCacheEntry({
        key: cacheKey,
        value,
        expiresAt: Date.now() + getSessionTranscriptCacheTtlMs(key.status),
        reviewId: key.reviewId,
        sessionId: key.sessionId,
      });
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
  entry: { reviewId: string; sessionId: string },
  filter: { reviewId?: string; sessionIds?: readonly (string | null | undefined)[] }
): boolean {
  if (filter.reviewId && entry.reviewId === filter.reviewId) return true;
  if (filter.sessionIds?.some(sessionId => sessionId && entry.sessionId === sessionId)) return true;
  return false;
}

export function invalidateSessionTranscriptCache(filter?: {
  reviewId?: string;
  sessionIds?: readonly (string | null | undefined)[];
}): number {
  let removed = 0;
  if (!filter || (!filter.reviewId && !filter.sessionIds?.some(Boolean))) {
    removed += entries.size;
    entries.clear();
    for (const pending of inFlight.values()) {
      pending.invalidated = true;
      removed += 1;
    }
    inFlight.clear();
    return removed;
  }
  for (const [key, entry] of entries) {
    if (matchesInvalidation(entry, filter)) {
      entries.delete(key);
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
  return entries.size;
}
