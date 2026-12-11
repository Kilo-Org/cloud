import { createHash } from 'crypto';
import { after } from 'next/server';
import { getDeferredRedisClient, getRedisClient } from '@kilocode/web-shared/lib/redis';
import { autoFreeStickyModelRedisKey, type RedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';

const STICKY_READ_TIMEOUT_MS = 200;

/** How long a session keeps its kilo-auto/free model after its last successful request. */
export const AUTO_FREE_STICKY_TTL_SECONDS = 60 * 60;

/** The session's sticky-model key and the model that served it, remembered once it succeeds. */
export type AutoFreeStickiness = { key: RedisKey; model: string };

/**
 * The caller is part of the key, so one caller's session id cannot pick another caller's model.
 * Hashing keeps the caller and the client-supplied session id out of Redis keys.
 */
export function autoFreeStickyKey(sessionId: string, caller: string): RedisKey {
  const digest = createHash('sha256').update(JSON.stringify([caller, sessionId])).digest('hex');
  return autoFreeStickyModelRedisKey(digest);
}

// Only the error name is logged: a Redis error message can echo the command arguments. Each
// operation reports once per window, so an outage cannot add log lines to every inference.
function warn(operation: 'read' | 'write', error: unknown): void {
  if (!claimReportWindow(`auto-free-stickiness:${operation}`, Date.now())) return;
  console.warn(
    `[auto-free-stickiness] ${operation} failed`,
    error instanceof Error ? error.name : 'unknown'
  );
}

function stickyReadTimeoutError(): DOMException {
  return new DOMException('Auto Free sticky model read timed out', 'TimeoutError');
}

/**
 * The model the session last succeeded with, or null. Best effort: the read uses the local Redis
 * replica, and Redis trouble, a missing credential or the deadline is a miss.
 */
export async function readAutoFreeStickyModel(key: RedisKey): Promise<string | null> {
  const deadline = performance.now() + STICKY_READ_TIMEOUT_MS;
  const timeout = Promise.withResolvers<never>();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    timeout.reject(stickyReadTimeoutError());
  }, STICKY_READ_TIMEOUT_MS);
  try {
    const model = await Promise.race([
      timeout.promise,
      getRedisClient().then(redis => {
        if (expired) return null;
        // A promise can resume after the deadline but before the timer callback runs.
        if (performance.now() >= deadline) throw stickyReadTimeoutError();
        return redis.get<string>(key);
      }),
    ]);
    if (performance.now() >= deadline) throw stickyReadTimeoutError();
    return typeof model === 'string' && model ? model : null;
  } catch (error) {
    warn('read', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Keeps the session on `model` for another TTL. Redis writes go to the Frankfurt primary, so the
 * write runs after the response and never delays inference.
 */
export function rememberAutoFreeStickyModel({ key, model }: AutoFreeStickiness): void {
  try {
    after(async () => {
      try {
        const redis = await getDeferredRedisClient();
        await redis.set(key, model, { ex: AUTO_FREE_STICKY_TTL_SECONDS });
      } catch (error) {
        warn('write', error);
      }
    });
  } catch (error) {
    // `after()` throws outside a request scope; stickiness never fails the request.
    warn('write', error);
  }
}
