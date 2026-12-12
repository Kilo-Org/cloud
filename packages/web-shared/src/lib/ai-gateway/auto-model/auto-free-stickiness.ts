import {
  autoFreeStickyModelRedisKey,
  autoFreeThrottledModelRedisKey,
  type RedisKey,
} from '@kilocode/web-shared/lib/redis-keys';
import {
  readSessionCache,
  sessionCacheDigest,
  writeSessionCacheAfterResponse,
} from '@kilocode/web-shared/lib/ai-gateway/session-cache';

const CACHE = 'auto-free-stickiness';

/**
 * How long a session keeps its kilo-auto/free model after its last 2xx answer. A stream that fails
 * after its 2xx headers still counts; stickiness is best effort.
 */
export const AUTO_FREE_STICKY_TTL_SECONDS = 60 * 60;

/**
 * How long a session passes over a model that answered with a throttle or rate limit. A free
 * model's limit belongs to that model, so another eligible model can serve the session's next
 * request while this one recovers.
 */
export const AUTO_FREE_THROTTLED_TTL_SECONDS = 5 * 60;

/**
 * The session's sticky-model key and the model that served it, remembered on a 2xx answer, plus
 * the key where a throttle moves that model aside for a while.
 */
export type AutoFreeStickiness = { key: RedisKey; throttledKey: RedisKey; model: string };

/**
 * Keyed by the identity that also seeds the weighted pick: the session, else the user id, else the
 * client IP. Like that pick, it is not scoped to the caller; a remembered model is only used while
 * it is one of the reader's own eligible candidates.
 */
export function autoFreeStickyKey(routingIdentity: string): RedisKey {
  return autoFreeStickyModelRedisKey(sessionCacheDigest([routingIdentity]));
}

/** The key for the model this routing identity must pass over after a throttle. */
export function autoFreeThrottledKey(routingIdentity: string): RedisKey {
  return autoFreeThrottledModelRedisKey(sessionCacheDigest([routingIdentity]));
}

/** The model the session last succeeded with, or null on a miss or Redis trouble. */
export async function readAutoFreeStickyModel(key: RedisKey): Promise<string | null> {
  return await readSessionCache(
    CACHE,
    async redis => {
      const model = await redis.get<string>(key);
      return typeof model === 'string' && model ? model : null;
    },
    null
  );
}

/** The model the session must not pick after it throttled, or null on a miss or Redis trouble. */
export async function readAutoFreeThrottledModel(key: RedisKey): Promise<string | null> {
  return await readSessionCache(
    CACHE,
    async redis => {
      const model = await redis.get<string>(key);
      return typeof model === 'string' && model ? model : null;
    },
    null
  );
}

/** Keeps the session on `model` for another TTL. */
export function rememberAutoFreeStickyModel({ key, model }: AutoFreeStickiness): void {
  writeSessionCacheAfterResponse(CACHE, redis =>
    redis.set(key, model, { ex: AUTO_FREE_STICKY_TTL_SECONDS })
  );
}

/**
 * Keeps passing over `model` for the throttle window. The next request of the session re-picks
 * from its other eligible candidates, so a free model's limit does not strand the session.
 */
export function rememberAutoFreeThrottledModel({
  throttledKey,
  model,
}: Pick<AutoFreeStickiness, 'throttledKey' | 'model'>): void {
  writeSessionCacheAfterResponse(CACHE, redis =>
    redis.set(throttledKey, model, { ex: AUTO_FREE_THROTTLED_TTL_SECONDS })
  );
}

/** Drops the session's remembered model, so its next request re-picks from its candidates. */
export function forgetAutoFreeStickyModel({ key }: Pick<AutoFreeStickiness, 'key'>): void {
  writeSessionCacheAfterResponse(CACHE, redis => redis.del(key));
}
