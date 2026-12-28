// Bounded, short-lived in-memory cache for an accepted UGC Terms status. The
// server still enforces acceptance on every write; the cache only skips the
// serial `getTermsStatus` round trip before PR comment and review writes.
//
// Writes are fenced by both the auth epoch and a monotonic generation counter
// so an in-flight status read started before sign-out, an account switch, or
// an explicit invalidation cannot repopulate a stale entry.

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';

export const UGC_TERMS_ACCEPTANCE_TTL_MS = 5 * 60 * 1000;
export const UGC_TERMS_ACCEPTANCE_MAX_ENTRIES = 64;

type CacheEntry = {
  readonly userId: string;
  readonly expiresAt: number;
};

export type UgcTermsAcceptanceFence = {
  readonly authEpoch: number;
  readonly generation: number;
};

const entries = new Map<string, CacheEntry>();
let cacheGeneration = 0;

function termsCacheKey(
  userId: string | undefined,
  termsVersion: string | undefined
): string | null {
  if (!userId || !termsVersion) {
    return null;
  }
  return JSON.stringify([userId, termsVersion]);
}

/** Captures the fence an async status read must match to populate the cache. */
export function captureUgcTermsAcceptanceFence(): UgcTermsAcceptanceFence {
  return { authEpoch: currentAuthEpoch(), generation: cacheGeneration };
}

export function hasAcceptedUgcTermsCached(
  userId: string | undefined,
  termsVersion: string | undefined,
  now = Date.now()
): boolean {
  const key = termsCacheKey(userId, termsVersion);
  if (key === null) {
    return false;
  }
  const entry = entries.get(key);
  if (!entry) {
    return false;
  }
  if (entry.expiresAt <= now) {
    entries.delete(key);
    return false;
  }
  // Refresh recency so frequently used accounts survive eviction.
  entries.delete(key);
  entries.set(key, entry);
  return true;
}

export type UgcTermsAcceptanceWrite = {
  readonly userId: string | undefined;
  readonly termsVersion: string | undefined;
  readonly fence: UgcTermsAcceptanceFence;
  readonly now?: number;
};

export function markUgcTermsAcceptanceCached({
  userId,
  termsVersion,
  fence,
  now = Date.now(),
}: UgcTermsAcceptanceWrite): void {
  const key = termsCacheKey(userId, termsVersion);
  if (key === null || userId === undefined) {
    return;
  }
  if (fence.authEpoch !== currentAuthEpoch() || fence.generation !== cacheGeneration) {
    return;
  }
  for (const [existingKey, existing] of entries) {
    if (existing.expiresAt <= now) {
      entries.delete(existingKey);
    }
  }
  entries.delete(key);
  entries.set(key, { userId, expiresAt: now + UGC_TERMS_ACCEPTANCE_TTL_MS });
  while (entries.size > UGC_TERMS_ACCEPTANCE_MAX_ENTRIES) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    entries.delete(oldestKey);
  }
}

/** Drops every cached entry for one account and fences its in-flight reads. */
export function invalidateUgcTermsAcceptanceCacheForUser(userId: string | undefined): void {
  cacheGeneration += 1;
  for (const [key, entry] of entries) {
    if (!userId || entry.userId === userId) {
      entries.delete(key);
    }
  }
}

/** Drops every cached entry and fences all in-flight reads. */
export function clearUgcTermsAcceptanceCache(): void {
  cacheGeneration += 1;
  entries.clear();
}
