import { autoFreeStickyModelRedisKey, type RedisKey } from '@kilocode/web-shared/lib/redis-keys';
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

/** The session's sticky-model key and the model that served it, remembered on a 2xx answer. */
export type AutoFreeStickiness = { key: RedisKey; model: string };

/**
 * The caller is part of the key, so one caller's session id cannot pick another caller's model.
 * `caller` is the user id, or `ip:<address>` for an anonymous caller.
 */
export function autoFreeStickyKey(sessionId: string, caller: string): RedisKey {
  return autoFreeStickyModelRedisKey(sessionCacheDigest([caller, sessionId]));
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

/** Keeps the session on `model` for another TTL. */
export function rememberAutoFreeStickyModel({ key, model }: AutoFreeStickiness): void {
  writeSessionCacheAfterResponse(CACHE, redis =>
    redis.set(key, model, { ex: AUTO_FREE_STICKY_TTL_SECONDS })
  );
}
