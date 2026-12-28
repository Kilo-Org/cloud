/**
 * Canonical isolate-wide JWKS cache shared by Workload OIDC/SSF, OpenAI back-channel logout, and
 * sign-in provider ID-token verification.
 *
 * Plain data only in module-level state (never Promises, which wedge in workerd if a request
 * cancels). Every consumer reads and writes the same entry per normalized upstream JWKS URL, so a
 * refresh or invalidation observed by one is immediately visible to the others.
 */

import { Buffer } from 'node:buffer';
import { isPublicJwk } from '@kilocode/sts-contracts';

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_NEGATIVE_CACHE_TTL_MS = 30 * 1000;
export const JWKS_FORCE_REFRESH_COOLDOWN_MS = 30 * 1000;
const JWKS_CACHE_MAX_ENTRIES = 256;
export const MAX_RETRY_AFTER_SECONDS = 300;

/** One delay clamped to the 1..300 seconds a sign-in page may ask for. */
export function clampRetryAfterSeconds(seconds: number): number {
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(seconds)));
}

export type JwkKey = {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  /** The public key of an `AKP` (ML-DSA) key. */
  pub?: string;
};

const MIN_RSA_MODULUS_BITS = 2048;
const BASE64URL_PARAM = /^[A-Za-z0-9_-]+$/;

function decodeKeyParameter(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || value.length === 0 || !BASE64URL_PARAM.test(value)) return null;
  return new Uint8Array(Buffer.from(value, 'base64url'));
}

function rsaModulusBitLength(modulus: Uint8Array): number {
  let offset = 0;
  while (offset < modulus.length && modulus[offset] === 0) offset++;
  if (offset === modulus.length) return 0;
  const leadingByte = modulus[offset];
  if (leadingByte === undefined) return 0;
  return (modulus.length - offset - 1) * 8 + (32 - Math.clz32(leadingByte));
}

function validRsaExponent(exponent: Uint8Array): boolean {
  let offset = 0;
  while (offset < exponent.length && exponent[offset] === 0) offset++;
  const significant = exponent.subarray(offset);
  if (significant.length === 0 || significant.length > 4) return false;
  let value = 0;
  for (const byte of significant) value = value * 256 + byte;
  return value >= 3 && value <= 2_147_483_647 && value % 2 === 1;
}

/**
 * Whether a JWK is a public RSA signing key: no private or symmetric members, strict unpadded
 * base64url modulus/exponent, a modulus of at least 2048 bits, and an odd exponent in [3, 2^31-1].
 */
export function isValidRsaPublicSigningKey(key: { kty?: string; n?: string; e?: string }): boolean {
  if (key.kty !== 'RSA' || !isPublicJwk(key)) return false;
  const modulus = decodeKeyParameter(key.n);
  const exponent = decodeKeyParameter(key.e);
  if (modulus === null || exponent === null) return false;
  return rsaModulusBitLength(modulus) >= MIN_RSA_MODULUS_BITS && validRsaExponent(exponent);
}

export type JwksFetchOutcome =
  | { ok: true; keys: readonly JwkKey[] }
  | { ok: false; kind: 'retryable' | 'refused'; reason: string; retryAfterSeconds?: number };

type CacheEntry = {
  keys: readonly JwkKey[] | null;
  fetchedAt: number;
  expiresAt: number;
  /** Monotonic generation of the canonical keys; derived views key off it. */
  generation: number;
  /** Commit sequence of the most recent successful key commit for this URL. */
  keyCommitSeq: number;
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
  lastForceRefreshAt: number | null;
};

const entries = new Map<string, CacheEntry>();
let generationSeq = 0;
let keyCommitSeq = 0;

export function normalizeJwksUrl(raw: string): string {
  try {
    return new URL(raw).toString();
  } catch {
    return raw;
  }
}

function getEntry(url: string): CacheEntry {
  const key = normalizeJwksUrl(url);
  let entry = entries.get(key);
  if (entry !== undefined) {
    // Promote to most-recently-used without extending expiresAt or fetchedAt.
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }
  if (entries.size >= JWKS_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entry = {
    keys: null,
    fetchedAt: 0,
    expiresAt: 0,
    generation: 0,
    keyCommitSeq: 0,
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
  entries.set(key, entry);
  return entry;
}

function peekEntry(url: string): CacheEntry | undefined {
  return entries.get(normalizeJwksUrl(url));
}

/** Clears every canonical entry; both existing clear helpers delegate here. */
export function clearCanonicalJwksCache(): void {
  entries.clear();
  generationSeq += 1;
}

type AttemptToken = { seq: number; epoch: number };

function startAttempt(entry: CacheEntry): AttemptToken {
  entry.attemptSeq += 1;
  return { seq: entry.attemptSeq, epoch: entry.epoch };
}

type ActiveFailure =
  | { kind: 'refused'; reason: string }
  | { kind: 'retryable'; reason: string; retryAfterSeconds: number };

function activeFailure(entry: CacheEntry, now: number): ActiveFailure | null {
  if (now < entry.refusedUntil) {
    return { kind: 'refused', reason: entry.lastRefusalReason ?? 'jwks_invalid' };
  }
  if (now < entry.backoffUntil) {
    const retryAfterSeconds = clampRetryAfterSeconds((entry.backoffUntil - now) / 1000);
    return {
      kind: 'retryable',
      reason: entry.lastFailureReason ?? 'jwks_unreachable',
      retryAfterSeconds,
    };
  }
  return null;
}

function forceRefreshAllowed(
  entry: CacheEntry,
  now: number,
  cooldownMs = JWKS_FORCE_REFRESH_COOLDOWN_MS
): boolean {
  return entry.lastForceRefreshAt === null || now - entry.lastForceRefreshAt >= cooldownMs;
}

function cooldownRetryAfterSeconds(entry: CacheEntry, now: number): number {
  const remainingMs = (entry.lastForceRefreshAt ?? now) + JWKS_FORCE_REFRESH_COOLDOWN_MS - now;
  return clampRetryAfterSeconds(remainingMs / 1000);
}

/** Read-only check of the shared forced-refresh cooldown for a JWKS URL. */
export function canForceRefreshJwks(
  url: string,
  now: number,
  cooldownMs = JWKS_FORCE_REFRESH_COOLDOWN_MS
): boolean {
  const entry = peekEntry(url);
  return entry === undefined || forceRefreshAllowed(entry, now, cooldownMs);
}

type SuccessSettlement =
  | { status: 'committed'; keys: readonly JwkKey[]; generation: number; fetchedAt: number }
  | { status: 'newer-keys'; keys: readonly JwkKey[]; generation: number; fetchedAt: number }
  | (ActiveFailure & { status: 'failure' });

function storeKeys(
  entry: CacheEntry,
  keys: readonly JwkKey[],
  now: number
): { status: 'committed'; keys: readonly JwkKey[]; generation: number; fetchedAt: number } {
  entry.epoch += 1;
  entry.keys = keys;
  entry.fetchedAt = now;
  entry.expiresAt = now + JWKS_CACHE_TTL_MS;
  entry.generation = ++generationSeq;
  entry.keyCommitSeq = ++keyCommitSeq;
  entry.backoffUntil = 0;
  entry.consecutiveFailures = 0;
  entry.lastFailureReason = null;
  entry.refusedUntil = 0;
  entry.lastRefusalReason = null;
  return { status: 'committed', keys, generation: entry.generation, fetchedAt: now };
}

function settleSuccess(
  entry: CacheEntry,
  token: AttemptToken,
  keys: readonly JwkKey[],
  now: number,
  ttlMs = JWKS_CACHE_TTL_MS
): SuccessSettlement {
  if (token.seq > entry.latestAppliedSeq) {
    entry.latestAppliedSeq = token.seq;
    return storeKeys(entry, keys, now);
  }
  // A newer-started attempt or an invalidation settled first. Honor its failure barrier before
  // serving any keys, and never repopulate an entry that was invalidated.
  const failure = activeFailure(entry, now);
  if (failure !== null) {
    return { ...failure, status: 'failure' };
  }
  if (entry.keys !== null) {
    if (now < entry.fetchedAt + ttlMs) {
      return {
        status: 'newer-keys',
        keys: entry.keys,
        generation: entry.generation,
        fetchedAt: entry.fetchedAt,
      };
    }
    // The cached keys are stale for this consumer (canonical TTL expired or a shorter consumer
    // TTL such as the issuer's five minutes): commit this attempt's fresh keys instead of
    // reporting expired keys as a newer successful result.
    return storeKeys(entry, keys, now);
  }
  if (entry.lastRefusalReason !== null) {
    return { status: 'failure', kind: 'refused', reason: entry.lastRefusalReason };
  }
  return {
    status: 'failure',
    kind: 'retryable',
    reason: entry.lastFailureReason ?? 'jwks_unreachable',
    retryAfterSeconds: 1,
  };
}

/**
 * Applies a failure if this attempt still owns the current epoch. Returns the delay of a newly
 * opened retryable backoff (exponential for provider sign-in, flat 30s for the other consumers).
 */
function commitFailure(
  entry: CacheEntry,
  token: AttemptToken,
  failure: Extract<JwksFetchOutcome, { ok: false }>,
  now: number,
  mode: 'exponential' | 'flat'
): number | null {
  if (entry.epoch !== token.epoch) return null;
  entry.epoch += 1;
  entry.latestAppliedSeq = Math.max(entry.latestAppliedSeq, token.seq);
  if (failure.kind === 'refused') {
    entry.generation = ++generationSeq;
    entry.keys = null;
    entry.expiresAt = 0;
    entry.fetchedAt = 0;
    entry.refusedUntil = now + JWKS_NEGATIVE_CACHE_TTL_MS;
    entry.lastRefusalReason = failure.reason;
    entry.backoffUntil = 0;
    entry.consecutiveFailures = 0;
    entry.lastFailureReason = null;
    return null;
  }
  entry.consecutiveFailures += 1;
  const exponentialSeconds = Math.min(
    MAX_RETRY_AFTER_SECONDS,
    2 ** Math.min(entry.consecutiveFailures - 1, 9)
  );
  const delaySeconds =
    mode === 'flat'
      ? JWKS_NEGATIVE_CACHE_TTL_MS / 1000
      : Math.min(
          MAX_RETRY_AFTER_SECONDS,
          Math.max(1, exponentialSeconds, failure.retryAfterSeconds ?? 0)
        );
  entry.backoffUntil = now + delaySeconds * 1000;
  entry.lastFailureReason = failure.reason;
  entry.refusedUntil = 0;
  entry.lastRefusalReason = null;
  return delaySeconds;
}

export function invalidateJwks(jwksUri: string, reason: string, now = Date.now()): void {
  const entry = getEntry(jwksUri);
  entry.epoch += 1;
  entry.generation = ++generationSeq;
  // Every fetch already in flight started before this invalidation and must not re-cache keys.
  entry.latestAppliedSeq = Math.max(entry.latestAppliedSeq, entry.attemptSeq);
  entry.keys = null;
  entry.expiresAt = 0;
  entry.fetchedAt = 0;
  entry.backoffUntil = 0;
  entry.consecutiveFailures = 0;
  entry.lastFailureReason = null;
  entry.refusedUntil = now + JWKS_NEGATIVE_CACHE_TTL_MS;
  entry.lastRefusalReason = reason;
}

export type JwksSnapshot = {
  keys: readonly JwkKey[] | null;
  generation: number;
  fetchedAt: number;
  expiresAt: number;
};

export function peekJwks(url: string): JwksSnapshot {
  const entry = peekEntry(url);
  if (entry === undefined) {
    return { keys: null, generation: 0, fetchedAt: 0, expiresAt: 0 };
  }
  return {
    keys: entry.keys,
    generation: entry.generation,
    fetchedAt: entry.fetchedAt,
    expiresAt: entry.expiresAt,
  };
}

/** Monotonic sequence of successful key commits across the canonical cache. */
export function currentJwksCommitSeq(): number {
  return keyCommitSeq;
}

/** Commit sequence of the most recent successful key commit for `url`, or 0 if never committed. */
export function peekJwksCommitSeq(url: string): number {
  return peekEntry(url)?.keyCommitSeq ?? 0;
}

export function activeJwksFailure(url: string, now: number): ActiveFailure | null {
  const entry = peekEntry(url);
  return entry === undefined ? null : activeFailure(entry, now);
}

export type ProviderJwksValidateMeta = {
  generation: number;
  fetchedAt: number;
};

export type ProviderJwksLoadResult<V = readonly JwkKey[]> =
  | {
      ok: true;
      keys: readonly JwkKey[];
      generation: number;
      fetchedAt: number;
      /** Consumer-specific view derived from the canonical raw keys for this call. */
      view: V;
    }
  | {
      ok: false;
      kind: 'retryable' | 'refused';
      reason: string;
      retryAfterSeconds?: number;
    };

/**
 * Provider sign-in JWKS state machine: TTL cache, refusal negative cache, exponential retryable
 * backoff, shared force-refresh cooldown, validation of cached keys, and attempt/invalidation
 * ordering. `validate` runs once on fresh fetches (meta is null) and on cache hits (meta names
 * the canonical generation/fetchedAt so derived views can be reused safely).
 */
export async function loadProviderJwks<V = readonly JwkKey[]>(
  jwksUri: string,
  options: {
    forceRefresh?: boolean;
    fetch: (url: string) => Promise<JwksFetchOutcome>;
    validate?: (
      keys: readonly JwkKey[],
      meta: ProviderJwksValidateMeta | null
    ) => V | null | Promise<V | null>;
  }
): Promise<ProviderJwksLoadResult<V>> {
  const key = normalizeJwksUrl(jwksUri);
  const entry = getEntry(key);
  const validate = options.validate;

  const serveCached = async (
    keys: readonly JwkKey[],
    generation: number,
    fetchedAt: number,
    remainingRetries = 2
  ): Promise<ProviderJwksLoadResult<V>> => {
    if (validate === undefined) {
      return { ok: true, keys, generation, fetchedAt, view: keys as unknown as V };
    }
    const view = await validate(keys, { generation, fetchedAt });
    if (entry.generation !== generation || entry.fetchedAt !== fetchedAt) {
      // Another attempt committed or invalidated the entry while validation was yielding. Discard
      // this stale result: never invalidate newer keys or return a superseded snapshot.
      if (remainingRetries > 0) {
        const currentNow = Date.now();
        const failure = activeFailure(entry, currentNow);
        if (failure !== null) {
          return failure.kind === 'refused'
            ? { ok: false, kind: 'refused', reason: failure.reason }
            : {
                ok: false,
                kind: 'retryable',
                reason: failure.reason,
                retryAfterSeconds: failure.retryAfterSeconds,
              };
        }
        if (entry.keys !== null && currentNow < entry.expiresAt) {
          return await serveCached(
            entry.keys,
            entry.generation,
            entry.fetchedAt,
            remainingRetries - 1
          );
        }
      }
      return {
        ok: false,
        kind: 'retryable',
        reason: entry.lastFailureReason ?? 'jwks_unreachable',
        retryAfterSeconds: 1,
      };
    }
    if (view === null) {
      // Raw keys cached by another consumer may not satisfy this consumer (or may carry invalid
      // material): drop the shared entry and arm the canonical refusal window.
      invalidateJwks(key, 'jwks_invalid');
      return { ok: false, kind: 'refused', reason: 'jwks_invalid' };
    }
    return { ok: true, keys, generation, fetchedAt, view };
  };

  const now = Date.now();
  const forceRefresh = options.forceRefresh === true;
  if (entry.keys !== null && !forceRefresh && now < entry.expiresAt) {
    return await serveCached(entry.keys, entry.generation, entry.fetchedAt);
  }
  const blocked = activeFailure(entry, now);
  if (blocked !== null) {
    return blocked.kind === 'refused'
      ? { ok: false, kind: 'refused', reason: blocked.reason }
      : {
          ok: false,
          kind: 'retryable',
          reason: blocked.reason,
          retryAfterSeconds: blocked.retryAfterSeconds,
        };
  }
  if (forceRefresh) {
    if (entry.keys !== null && !forceRefreshAllowed(entry, now)) {
      // Another consumer recently exercised the shared forced-refresh cooldown: signal a retryable
      // cooldown rather than returning the unchanged cached keys as an ordinary success.
      return {
        ok: false,
        kind: 'retryable',
        reason: 'jwks_refresh_cooldown',
        retryAfterSeconds: cooldownRetryAfterSeconds(entry, now),
      };
    }
    // Engage the shared forced-refresh cooldown observed by every consumer of this URL.
    entry.lastForceRefreshAt = now;
  }

  const token = startAttempt(entry);
  let outcome = await options.fetch(key);
  let view: V | undefined;
  if (outcome.ok && validate !== undefined) {
    const validated = await validate(outcome.keys, null);
    if (validated === null) {
      outcome = { ok: false, kind: 'refused', reason: 'jwks_invalid' };
    } else {
      view = validated;
    }
  }
  const finishedAt = Date.now();

  if (!outcome.ok) {
    if (outcome.kind === 'refused') {
      commitFailure(entry, token, outcome, finishedAt, 'exponential');
      return { ok: false, kind: 'refused', reason: outcome.reason };
    }
    if (entry.epoch === token.epoch) {
      const delaySeconds = commitFailure(entry, token, outcome, finishedAt, 'exponential');
      return {
        ok: false,
        kind: 'retryable',
        reason: outcome.reason,
        retryAfterSeconds:
          delaySeconds ??
          Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, outcome.retryAfterSeconds ?? 1)),
      };
    }
    if (finishedAt < entry.backoffUntil) {
      return {
        ok: false,
        kind: 'retryable',
        reason: entry.lastFailureReason ?? outcome.reason,
        retryAfterSeconds: clampRetryAfterSeconds((entry.backoffUntil - finishedAt) / 1000),
      };
    }
    if (finishedAt < entry.refusedUntil) {
      return {
        ok: false,
        kind: 'refused',
        reason: entry.lastRefusalReason ?? 'jwks_invalid',
      };
    }
    if (entry.keys !== null && finishedAt < entry.expiresAt) {
      return await serveCached(entry.keys, entry.generation, entry.fetchedAt);
    }
    return {
      ok: false,
      kind: 'retryable',
      reason: outcome.reason,
      retryAfterSeconds: Math.min(
        MAX_RETRY_AFTER_SECONDS,
        Math.max(1, outcome.retryAfterSeconds ?? 1)
      ),
    };
  }

  const settlement = settleSuccess(entry, token, outcome.keys, finishedAt);
  if (settlement.status === 'failure') {
    return settlement.kind === 'refused'
      ? { ok: false, kind: 'refused', reason: settlement.reason }
      : {
          ok: false,
          kind: 'retryable',
          reason: settlement.reason,
          retryAfterSeconds: settlement.retryAfterSeconds,
        };
  }
  if (settlement.status === 'newer-keys') {
    return await serveCached(settlement.keys, settlement.generation, settlement.fetchedAt);
  }
  return {
    ok: true,
    keys: outcome.keys,
    generation: settlement.generation,
    fetchedAt: settlement.fetchedAt,
    view: view !== undefined ? view : (outcome.keys as unknown as V),
  };
}

export type BackchannelJwksLoadResult =
  | { ok: true; keys: readonly JwkKey[]; refreshed: boolean; retryAfterSeconds?: number }
  | { ok: false; reason: string; cachedFailure: boolean };

/** OpenAI back-channel logout loader over the canonical state. */
export async function loadBackchannelJwks(
  jwksUrl: string,
  forceRefresh: boolean,
  fetchJwks: (url: string) => Promise<JwksFetchOutcome>
): Promise<BackchannelJwksLoadResult> {
  const key = normalizeJwksUrl(jwksUrl);
  const entry = getEntry(key);
  const now = Date.now();
  const cached = entry.keys;
  if (!forceRefresh && cached !== null && now < entry.expiresAt) {
    return { ok: true, keys: cached, refreshed: false };
  }
  if (activeFailure(entry, now) !== null) {
    return { ok: false, reason: 'jwks_negative_cache', cachedFailure: true };
  }
  if (forceRefresh) {
    if (!forceRefreshAllowed(entry, now)) {
      return {
        ok: true,
        keys: cached ?? [],
        refreshed: false,
        retryAfterSeconds: cooldownRetryAfterSeconds(entry, now),
      };
    }
    entry.lastForceRefreshAt = now;
  }

  const token = startAttempt(entry);
  const outcome = await fetchJwks(key);
  const finishedAt = Date.now();
  if (!outcome.ok) {
    commitFailure(entry, token, outcome, finishedAt, 'flat');
    return { ok: false, reason: outcome.reason, cachedFailure: false };
  }
  const settlement = settleSuccess(entry, token, outcome.keys, finishedAt);
  if (settlement.status === 'failure') {
    // A newer attempt or an invalidation settled first: honor its refusal/backoff barrier.
    return { ok: false, reason: 'jwks_negative_cache', cachedFailure: true };
  }
  return {
    ok: true,
    keys: settlement.keys,
    // A newer-started fetch that committed fresh keys is a fresh result for this caller too.
    refreshed: true,
  };
}

export type IssuerJwksLoadResult =
  | { ok: true; keys: readonly JwkKey[]; refreshed: boolean }
  | { ok: false; reason: string; cachedFailure: boolean };

export type IssuerCacheEvent = 'hit' | 'negative_hit' | 'miss' | 'force_refresh';

export const ISSUER_CACHED_FAILURE = 'OIDC issuer temporarily unavailable (cached failure)';

/** Workload OIDC / SSF JWKS loader over the canonical state. */
export async function loadIssuerJwks(
  jwksUrl: string,
  options: {
    forceRefresh?: boolean;
    now: () => number;
    fetch: (url: string) => Promise<JwksFetchOutcome>;
    onEvent?: (outcome: IssuerCacheEvent) => void;
    /** Freshness window this consumer accepts; defaults to the canonical cache TTL. */
    ttlMs?: number;
  }
): Promise<IssuerJwksLoadResult> {
  const key = normalizeJwksUrl(jwksUrl);
  const entry = getEntry(key);
  const ttlMs = options.ttlMs ?? JWKS_CACHE_TTL_MS;
  const requestedForce = options.forceRefresh === true;
  const startedAt = options.now();
  const cachedKeys = entry.keys;
  const fresh = cachedKeys !== null && startedAt < entry.fetchedAt + ttlMs;

  if (fresh && cachedKeys !== null && !requestedForce) {
    options.onEvent?.('hit');
    return { ok: true, keys: cachedKeys, refreshed: false };
  }

  // Refusal/invalidation and backoff windows are visible to every consumer, including a forced
  // refresh; a forced call must never bypass an active invalidation barrier.
  const failure = activeFailure(entry, startedAt);
  if (failure !== null) {
    options.onEvent?.('negative_hit');
    return { ok: false, reason: ISSUER_CACHED_FAILURE, cachedFailure: true };
  }

  if (requestedForce) {
    if (!forceRefreshAllowed(entry, startedAt)) {
      if (fresh && cachedKeys !== null) {
        options.onEvent?.('hit');
        return { ok: true, keys: cachedKeys, refreshed: false };
      }
      options.onEvent?.('miss');
    } else {
      entry.lastForceRefreshAt = startedAt;
      options.onEvent?.('force_refresh');
    }
  } else {
    options.onEvent?.('miss');
  }

  const token = startAttempt(entry);
  const outcome = await options.fetch(key);
  if (!outcome.ok) {
    const finishedAt = options.now();
    const failureOutcome =
      outcome.kind === 'refused' ? outcome : ({ ...outcome, kind: 'retryable' } as const);
    commitFailure(entry, token, failureOutcome, finishedAt, 'flat');
    return { ok: false, reason: outcome.reason, cachedFailure: false };
  }
  const finishedAt = options.now();
  const settlement = settleSuccess(entry, token, outcome.keys, finishedAt, ttlMs);
  if (settlement.status === 'failure') {
    return { ok: false, reason: ISSUER_CACHED_FAILURE, cachedFailure: true };
  }
  return {
    ok: true,
    keys: settlement.keys,
    // A newer-started fetch that committed fresh keys is a fresh result for this caller too.
    refreshed: true,
  };
}
