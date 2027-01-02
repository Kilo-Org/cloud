import { getDeferredRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import {
  readSessionCache,
  sessionCacheDigest,
  writeSessionCacheAfterResponse,
} from '@kilocode/web-shared/lib/ai-gateway/session-cache';
import {
  CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY,
  CLAUDE_BILLING_PAYER_STATE_INVALIDATION_SEQUENCE_REDIS_KEY,
  claudeBillingPayerStateInvalidatedRedisKey,
  type RedisKey,
} from '@kilocode/web-shared/lib/redis-keys';

/**
 * Cross-instance invalidation markers for the process-local Claude payer-state
 * cache. A marker must outlive any pre-revocation local entry, so its TTL is at
 * least twice the local cache TTL (30s).
 */
export const CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS = 60;

const CACHE = 'claude-billing-payer-state-invalidation';

/**
 * Claims the next marker value from Redis so every instance observes one
 * globally increasing publication order.
 */
async function nextMarkerToken(redis: RedisClient): Promise<string> {
  return String(await redis.incr(CLAUDE_BILLING_PAYER_STATE_INVALIDATION_SEQUENCE_REDIS_KEY));
}

/** The marker values a payer-state cache entry was validated against. */
export type ClaudeBillingPayerStateInvalidationMarkers = {
  owner: string | null;
  all: string | null;
};

function invalidationKey(ownerKey: string): RedisKey {
  return claudeBillingPayerStateInvalidatedRedisKey(sessionCacheDigest([ownerKey]));
}

function markerValue(values: unknown, index: number): string | null {
  if (!Array.isArray(values)) return null;
  const value: unknown = values[index];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Reads the current marker values for this owner and the global marker. A newer
 * marker value means a mutation published after a cache entry was stored.
 */
export async function readClaudeBillingPayerStateInvalidationMarkers(
  ownerKey: string
): Promise<ClaudeBillingPayerStateInvalidationMarkers> {
  const keys = [invalidationKey(ownerKey), CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY];
  const values = await readSessionCache(CACHE, redis => redis.mget(keys), []);
  return {
    owner: markerValue(values, 0),
    all: markerValue(values, 1),
  };
}

/** Compares the markers observed when a cache entry was stored with the current ones. */
export function claudeBillingPayerStateInvalidationTag(
  markers: ClaudeBillingPayerStateInvalidationMarkers
): string {
  return JSON.stringify([markers.owner, markers.all]);
}

function parseInvalidationTag(tag: string): [string | null, string | null] | null {
  try {
    const parsed: unknown = JSON.parse(tag);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const owner: unknown = parsed[0];
    const all: unknown = parsed[1];
    if (owner !== null && typeof owner !== 'string') return null;
    if (all !== null && typeof all !== 'string') return null;
    return [owner, all];
  } catch {
    return null;
  }
}

function markerAtLeastAsFresh(candidate: string | null, required: string | null): boolean {
  if (candidate === required) return true;
  // An absent marker cannot be ordered against a present one: a marker may have
  // expired, or a read may have failed and returned no markers. Reload instead
  // of treating either side as newer.
  if (candidate === null || required === null) return false;
  if (/^\d+$/.test(candidate) && /^\d+$/.test(required)) {
    return BigInt(candidate) >= BigInt(required);
  }
  return candidate > required;
}

/**
 * Whether `candidate` was observed at least as recently as `required`. A marker
 * read that resolves after a newer marker read must not replace the newer work.
 */
export function isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(
  candidate: string,
  required: string
): boolean {
  if (candidate === required) return true;
  const candidateMarkers = parseInvalidationTag(candidate);
  const requiredMarkers = parseInvalidationTag(required);
  if (candidateMarkers === null || requiredMarkers === null) return false;
  return (
    markerAtLeastAsFresh(candidateMarkers[0], requiredMarkers[0]) &&
    markerAtLeastAsFresh(candidateMarkers[1], requiredMarkers[1])
  );
}

/**
 * Replaces the owner marker in an existing tag while keeping the global marker
 * it observed, so a locally preserved cache entry stays aligned with a marker
 * this instance publishes.
 */
export function claudeBillingPayerStateInvalidationTagWithOwnerMarker(
  tag: string | undefined,
  ownerMarker: string
): string {
  const parsed = tag === undefined ? null : parseInvalidationTag(tag);
  return claudeBillingPayerStateInvalidationTag({
    owner: ownerMarker,
    all: parsed?.[1] ?? null,
  });
}

function warnWrite(error: unknown): void {
  if (!claimReportWindow(`${CACHE}:write`, Date.now())) return;
  console.warn(`[${CACHE}] write failed`, error instanceof Error ? error.name : 'unknown');
}

async function writeInvalidationKeys(
  redis: RedisClient,
  keys: readonly RedisKey[]
): Promise<string> {
  const token = await nextMarkerToken(redis);
  await Promise.all(
    keys.map(key =>
      redis.set(key, token, { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS })
    )
  );
  return token;
}

async function publishInvalidationKeys(keys: readonly RedisKey[]): Promise<void> {
  if (keys.length === 0) return;
  try {
    const redis = await getDeferredRedisClient();
    await writeInvalidationKeys(redis, keys);
  } catch (error) {
    warnWrite(error);
  }
}

function scheduleInvalidationKeys(
  keys: readonly RedisKey[],
  onPublished?: (token: string) => void
): void {
  if (keys.length === 0) return;
  writeSessionCacheAfterResponse(CACHE, async redis => {
    const token = await writeInvalidationKeys(redis, keys);
    onPublished?.(token);
  });
}

function normalizedOwnerKeys(ownerKeys: readonly string[]): string[] {
  return [...new Set(ownerKeys)];
}

/**
 * Publishes best-effort invalidation markers for normalized owner keys. Callers
 * await this only after their Postgres transaction commits, and a Redis failure
 * never fails the committed mutation.
 */
export async function publishClaudeBillingPayerStateInvalidation(
  ownerKeys: readonly string[]
): Promise<void> {
  const uniqueOwnerKeys = normalizedOwnerKeys(ownerKeys);
  if (uniqueOwnerKeys.length === 0) return;
  await publishInvalidationKeys(uniqueOwnerKeys.map(invalidationKey));
}

/** Schedules best-effort owner invalidation markers after the response. */
export function scheduleClaudeBillingPayerStateInvalidation(
  ownerKeys: readonly string[],
  options: {
    /** Called with the marker token once every owner key accepted it. */
    onPublished?: (token: string) => void;
  } = {}
): void {
  const uniqueOwnerKeys = normalizedOwnerKeys(ownerKeys);
  if (uniqueOwnerKeys.length === 0) return;
  scheduleInvalidationKeys(uniqueOwnerKeys.map(invalidationKey), options.onPublished);
}

/** Publishes a best-effort global invalidation marker after a commit. */
export async function publishAllClaudeBillingPayerStateInvalidation(): Promise<void> {
  await publishInvalidationKeys([CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY]);
}

/** Schedules a best-effort global invalidation marker after the response. */
export function scheduleAllClaudeBillingPayerStateInvalidation(): void {
  scheduleInvalidationKeys([CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY]);
}
