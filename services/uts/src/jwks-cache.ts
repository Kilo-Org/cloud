/**
 * Single-source-of-truth in-isolate JWKS cache for the UTS Worker.
 *
 * Sign-in provider ID-token verification, OpenAI backchannel-logout verification, and Workload OIDC
 * issuer discovery/JWKS all share these entries, so a key rotation, failure, cooldown, or
 * invalidation observed by one path immediately applies to the others configured with the same URL.
 *
 * Plain data only in module-level state (never Promises, which wedge in workerd if a request
 * cancels). Every fetch attempt is sequenced so a fetch started before an invalidation cannot
 * re-cache stale keys.
 */

export const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
export const JWKS_COOLDOWN_MS = 30 * 1000;
export const JWKS_CACHE_MAX_ENTRIES = 256;
export const MAX_RETRY_AFTER_SECONDS = 300;

export type CachedJwk = Record<string, unknown>;

export type JwksCacheEntry = {
  readonly key: string;
  keys: readonly CachedJwk[] | null;
  /** Derived provider verifier for the current keys, when a provider path built one. */
  keySet: unknown;
  /** Declared issuer for discovery-keyed entries (Workload OIDC). */
  issuer: string | null;
  fetchedAt: number;
  expiresAt: number;
  /** Attempt generation: a concurrent failure from an older generation charges no backoff. */
  epoch: number;
  /**
   * Monotonic sequence assigned when a fetch starts, and the newest-started attempt whose outcome
   * has been applied (or an invalidation barrier). A later-started success must win regardless of
   * which fetch settles first.
   */
  attemptSeq: number;
  latestAppliedSeq: number;
  backoffUntil: number;
  consecutiveFailures: number;
  lastFailureReason: string | null;
  refusedUntil: number;
  lastRefusalReason: string | null;
  /** When the last forced refresh started; initial/TTL fetches never arm this. */
  lastForceRefreshAt: number | null;
};

export type JwksAttempt = {
  entry: JwksCacheEntry;
  epoch: number;
  seq: number;
};

export type JwksCacheFailure = {
  kind: 'refused' | 'retryable';
  reason: string;
  retryAfterSeconds?: number;
};

export type JwksFailureOutcome =
  | { outcome: 'refused'; reason: string }
  | { outcome: 'retryable'; reason: string; retryAfterSeconds: number }
  | { outcome: 'cached'; keys: readonly CachedJwk[] };

const entries = new Map<string, JwksCacheEntry>();

function emptyEntry(key: string): JwksCacheEntry {
  return {
    key,
    keys: null,
    keySet: null,
    issuer: null,
    fetchedAt: 0,
    expiresAt: 0,
    epoch: 0,
    attemptSeq: 0,
    latestAppliedSeq: 0,
    backoffUntil: 0,
    consecutiveFailures: 0,
    lastFailureReason: null,
    refusedUntil: 0,
    lastRefusalReason: null,
    lastForceRefreshAt: null,
  };
}

/** Returns the canonical entry for a URL, creating it with oldest-entry eviction when full. */
export function getJwksCacheEntry(key: string): JwksCacheEntry {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  if (entries.size >= JWKS_CACHE_MAX_ENTRIES) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey !== undefined) entries.delete(oldestKey);
  }
  const entry = emptyEntry(key);
  entries.set(key, entry);
  return entry;
}

/** Clears the shared in-isolate cache; all existing clear* helpers delegate here. */
export function clearJwksCache(): void {
  entries.clear();
}

export function hasFreshJwksKeys(entry: JwksCacheEntry, now: number): boolean {
  return entry.keys !== null && entry.expiresAt > now;
}

export function hasActiveJwksFailure(entry: JwksCacheEntry, now: number): boolean {
  return now < entry.refusedUntil || now < entry.backoffUntil;
}

export function forcedRefreshAllowed(entry: JwksCacheEntry, now: number): boolean {
  return entry.lastForceRefreshAt === null || now - entry.lastForceRefreshAt >= JWKS_COOLDOWN_MS;
}

export function remainingRetryAfterSeconds(until: number, now: number): number {
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil((until - now) / 1000)));
}

export function beginJwksFetch(
  entry: JwksCacheEntry,
  forceRefresh: boolean,
  now: number
): JwksAttempt {
  if (forceRefresh) entry.lastForceRefreshAt = now;
  entry.attemptSeq += 1;
  return { entry, epoch: entry.epoch, seq: entry.attemptSeq };
}

export function applyJwksSuccess(
  attempt: JwksAttempt,
  keys: readonly CachedJwk[],
  options: {
    at: number;
    issuer?: string | null;
    keySet?: unknown;
    ttlMs?: number;
  }
): { applied: boolean; entry: JwksCacheEntry } {
  const { entry } = attempt;
  if (attempt.seq <= entry.latestAppliedSeq) {
    return { applied: false, entry };
  }
  entry.epoch += 1;
  entry.latestAppliedSeq = attempt.seq;
  entry.keys = keys;
  entry.keySet = options.keySet ?? null;
  entry.issuer = options.issuer ?? null;
  entry.fetchedAt = options.at;
  entry.expiresAt = options.at + (options.ttlMs ?? JWKS_CACHE_TTL_MS);
  entry.backoffUntil = 0;
  entry.consecutiveFailures = 0;
  entry.lastFailureReason = null;
  entry.refusedUntil = 0;
  entry.lastRefusalReason = null;
  return { applied: true, entry };
}

export function applyJwksFailure(
  attempt: JwksAttempt,
  failure: JwksCacheFailure,
  at: number
): JwksFailureOutcome {
  const { entry } = attempt;
  if (failure.kind === 'refused') {
    // Deterministic refusals always classify as refused, even when another attempt advanced the
    // epoch while this fetch was in flight; they only change cache state when no newer state won.
    if (entry.epoch === attempt.epoch) {
      entry.epoch += 1;
      entry.latestAppliedSeq = Math.max(entry.latestAppliedSeq, attempt.seq);
      // Deterministic refusals are negative-cached for the cooldown window so a cold or
      // unknown-kid request cannot refetch on every attempt during an upstream misconfiguration.
      entry.refusedUntil = at + JWKS_COOLDOWN_MS;
      entry.lastRefusalReason = failure.reason;
      entry.backoffUntil = 0;
      entry.consecutiveFailures = 0;
      entry.lastFailureReason = null;
    }
    return { outcome: 'refused', reason: failure.reason };
  }
  if (entry.epoch === attempt.epoch) {
    entry.epoch += 1;
    entry.latestAppliedSeq = Math.max(entry.latestAppliedSeq, attempt.seq);
    // Charge at most one failure per backoff wave: concurrent requests in this isolate may each
    // fetch (no promise is shared), but only the first settled failure advances the counter and
    // opens the backoff window.
    entry.consecutiveFailures += 1;
    const exponentialSeconds = Math.min(
      MAX_RETRY_AFTER_SECONDS,
      2 ** Math.min(entry.consecutiveFailures - 1, 9)
    );
    const delaySeconds = Math.min(
      MAX_RETRY_AFTER_SECONDS,
      Math.max(1, exponentialSeconds, failure.retryAfterSeconds ?? 0)
    );
    entry.backoffUntil = at + delaySeconds * 1000;
    entry.lastFailureReason = failure.reason;
    entry.refusedUntil = 0;
    entry.lastRefusalReason = null;
    return { outcome: 'retryable', reason: failure.reason, retryAfterSeconds: delaySeconds };
  }
  if (at < entry.backoffUntil) {
    return {
      outcome: 'retryable',
      reason: entry.lastFailureReason ?? failure.reason,
      retryAfterSeconds: remainingRetryAfterSeconds(entry.backoffUntil, at),
    };
  }
  if (at < entry.refusedUntil) {
    return { outcome: 'refused', reason: entry.lastRefusalReason ?? 'jwks_invalid' };
  }
  if (hasFreshJwksKeys(entry, at)) {
    return { outcome: 'cached', keys: entry.keys as readonly CachedJwk[] };
  }
  return {
    outcome: 'retryable',
    reason: failure.reason,
    retryAfterSeconds: Math.min(
      MAX_RETRY_AFTER_SECONDS,
      Math.max(1, failure.retryAfterSeconds ?? 1)
    ),
  };
}

/** Drops cached keys and arms a refusal window; fetches in flight before this cannot re-cache. */
export function invalidateJwksCacheEntry(key: string, reason: string, now: number): void {
  const entry = getJwksCacheEntry(key);
  entry.epoch += 1;
  entry.latestAppliedSeq = Math.max(entry.latestAppliedSeq, entry.attemptSeq);
  entry.keys = null;
  entry.keySet = null;
  entry.issuer = null;
  entry.fetchedAt = 0;
  entry.expiresAt = 0;
  entry.backoffUntil = 0;
  entry.consecutiveFailures = 0;
  entry.lastFailureReason = null;
  entry.refusedUntil = now + JWKS_COOLDOWN_MS;
  entry.lastRefusalReason = reason;
}
