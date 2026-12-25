// Bounded in-memory cache of confirmed UGC Terms acceptance, keyed by
// (userId, termsVersion). A confirmed acceptance avoids a serial
// `moderation.getTermsStatus` round trip before every PR write while remaining
// short-lived and explicitly invalidated at account boundaries, server
// terms-required rejections, and in-flight request fencing.

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

/** Maximum accepted entries retained before expired-first, then oldest, eviction. */
const MAX_ENTRIES = 64;

/** How long a confirmed acceptance stays usable before re-querying the server. */
const TTL_MS = 5 * 60 * 1000;

const entries = new Map<string, number>();
let generation = 0;

function keyFor(userId: string, termsVersion: string): string {
  return `${userId}\u0000${termsVersion}`;
}

/**
 * True when a confirmed acceptance for `(userId, termsVersion)` is still fresh.
 * Expired entries are dropped on read.
 */
export function hasAcceptedTermsCached(
  userId: string | null | undefined,
  termsVersion: string,
  now: number = Date.now()
): boolean {
  if (!userId) {
    return false;
  }
  const key = keyFor(userId, termsVersion);
  const expiresAt = entries.get(key);
  if (expiresAt === undefined) {
    return false;
  }
  if (expiresAt <= now) {
    entries.delete(key);
    return false;
  }
  return true;
}

/**
 * Record a confirmed acceptance, refreshing its recency and evicting expired
 * entries first, then the oldest, to stay within the capacity bound.
 */
export function cacheAcceptedTerms(
  userId: string | null | undefined,
  termsVersion: string,
  now: number = Date.now()
): void {
  if (!userId) {
    return;
  }
  const key = keyFor(userId, termsVersion);
  entries.delete(key);
  entries.set(key, now + TTL_MS);
  if (entries.size <= MAX_ENTRIES) {
    return;
  }
  for (const [candidate, expiresAt] of entries) {
    if (expiresAt <= now) {
      entries.delete(candidate);
    }
  }
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    entries.delete(oldest);
  }
}

/** Options for the UGC Terms gate; omitted fields fall back to the live account. */
export type TermsGateOptions = Readonly<{
  userId?: string | null;
  termsVersion?: string;
  forceRefresh?: boolean;
}>;

/** Fence captured before a Terms status read or accept mutation starts. */
export type TermsAcceptanceFence = Readonly<{
  authEpoch: number;
  cacheGeneration: number;
}>;

/** Current cache generation; advances on every clear to fence in-flight reads. */
export function termsAcceptanceCacheGeneration(): number {
  return generation;
}

/** Capture the current auth epoch and cache generation for in-flight fencing. */
export function captureTermsAcceptanceFence(): TermsAcceptanceFence {
  return { authEpoch: currentAuthEpoch(), cacheGeneration: generation };
}

/**
 * Record a confirmed acceptance only if sign-out is inactive, the auth epoch
 * did not advance, and no clear invalidated the cache while the request ran.
 */
export function rememberAcceptedTermsIfFenced(
  userId: string | null,
  termsVersion: string,
  fence: TermsAcceptanceFence
): void {
  if (!userId) {
    return;
  }
  if (isSignOutActive() || !isCurrentAuthEpoch(fence.authEpoch)) {
    return;
  }
  if (termsAcceptanceCacheGeneration() !== fence.cacheGeneration) {
    return;
  }
  cacheAcceptedTerms(userId, termsVersion);
}

/**
 * Drop every cached acceptance and advance the generation so in-flight reads
 * captured under the previous generation cannot repopulate it.
 */
export function clearTermsAcceptanceCache(): void {
  entries.clear();
  generation += 1;
}
