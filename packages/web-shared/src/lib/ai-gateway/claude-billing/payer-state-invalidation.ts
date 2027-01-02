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
 * Atomically claims the next marker value and writes every marker key, returning
 * the previous value of each marker. The token starts above the legacy `1`
 * marker and every existing marker, so a fresh or lost sequence key cannot
 * collide with or lower a marker already in place.
 */
const PUBLISH_INVALIDATION_SCRIPT = `
local sequenceKey = KEYS[1]
local ttl = tonumber(ARGV[1])
local current = tonumber(redis.call('GET', sequenceKey)) or 0
if current < 1 then current = 1 end
local previous = {}
for i = 2, #KEYS do
  local value = redis.call('GET', KEYS[i])
  if value then
    local numeric = tonumber(value)
    if numeric and numeric > current then current = numeric end
  end
  previous[#previous + 1] = value or ''
end
local token = tostring(current + 1)
redis.call('SET', sequenceKey, token)
local result = { token }
for i = 1, #previous do
  result[#result + 1] = previous[i]
  redis.call('SET', KEYS[i + 1], token, 'EX', ttl)
end
return result
`;

type InvalidationWriteResult = {
  token: string;
  previous: Array<string | null>;
};

/** The marker values a payer-state cache entry was validated against. */
export type ClaudeBillingPayerStateInvalidationMarkers = {
  owner: string | null;
  all: string | null;
};

function invalidationKey(ownerKey: string): RedisKey {
  return claudeBillingPayerStateInvalidatedRedisKey(sessionCacheDigest([ownerKey]));
}

function markerValueOf(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  // Redis clients may deserialize numeric replies as numbers.
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function markerValue(values: unknown, index: number): string | null {
  if (!Array.isArray(values)) return null;
  return markerValueOf(values[index]);
}

const MARKER_READ_FAILED = Symbol('claude-billing-payer-state-marker-read-failed');

/**
 * Reads the current marker values for this owner and the global marker. A newer
 * marker value means a mutation published after a cache entry was stored.
 * Returns null when Redis could not be read, so a failed read is never confused
 * with the absence of markers.
 */
export async function readClaudeBillingPayerStateInvalidationMarkers(
  ownerKey: string
): Promise<ClaudeBillingPayerStateInvalidationMarkers | null> {
  const keys = [invalidationKey(ownerKey), CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY];
  const values = await readSessionCache<unknown>(
    CACHE,
    redis => redis.mget(keys),
    MARKER_READ_FAILED
  );
  if (values === MARKER_READ_FAILED || !Array.isArray(values)) return null;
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
  // A present marker is newer than an absent one: the marker may have expired
  // since the read, or an older read may have missed it. A newer marker must
  // not be replaced by an absent-marker read.
  if (candidate === null) return false;
  if (required === null) return true;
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

/**
 * The owner marker a tag observed, `null` for a tag that recorded no owner
 * marker (or no tag at all), or undefined for a malformed tag.
 */
export function claudeBillingPayerStateInvalidationTagOwnerMarker(
  tag: string | undefined
): string | null | undefined {
  if (tag === undefined) return null;
  const parsed = parseInvalidationTag(tag);
  return parsed === null ? undefined : parsed[0];
}

function warnWrite(error: unknown): void {
  if (!claimReportWindow(`${CACHE}:write`, Date.now())) return;
  console.warn(`[${CACHE}] write failed`, error instanceof Error ? error.name : 'unknown');
}

async function writeInvalidationKeys(
  redis: RedisClient,
  keys: readonly RedisKey[]
): Promise<InvalidationWriteResult> {
  const result = await redis.eval(
    PUBLISH_INVALIDATION_SCRIPT,
    [CLAUDE_BILLING_PAYER_STATE_INVALIDATION_SEQUENCE_REDIS_KEY, ...keys],
    [String(CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS)]
  );
  if (!Array.isArray(result) || result.length !== keys.length + 1) {
    throw new Error('Unexpected invalidation script result');
  }
  const token = markerValueOf(result[0]);
  if (token === null) throw new Error('Unexpected invalidation script result');
  const previous = result.slice(1).map(markerValueOf);
  return { token, previous };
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
  onPublished?: (token: string, previousMarkers: ReadonlyArray<string | null>) => void
): void {
  if (keys.length === 0) return;
  writeSessionCacheAfterResponse(CACHE, async redis => {
    const { token, previous } = await writeInvalidationKeys(redis, keys);
    onPublished?.(token, previous);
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
    /**
     * Called with the marker token and each key's previous marker once every
     * owner key accepted it.
     */
    onPublished?: (token: string, previousMarkers: ReadonlyMap<string, string | null>) => void;
  } = {}
): void {
  const uniqueOwnerKeys = normalizedOwnerKeys(ownerKeys);
  if (uniqueOwnerKeys.length === 0) return;
  scheduleInvalidationKeys(uniqueOwnerKeys.map(invalidationKey), (token, previous) => {
    options.onPublished?.(
      token,
      new Map(uniqueOwnerKeys.map((ownerKey, index) => [ownerKey, previous[index] ?? null]))
    );
  });
}

/** Publishes a best-effort global invalidation marker after a commit. */
export async function publishAllClaudeBillingPayerStateInvalidation(): Promise<void> {
  await publishInvalidationKeys([CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY]);
}

/** Schedules a best-effort global invalidation marker after the response. */
export function scheduleAllClaudeBillingPayerStateInvalidation(): void {
  scheduleInvalidationKeys([CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY]);
}
