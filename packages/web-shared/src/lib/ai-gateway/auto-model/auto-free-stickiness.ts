import { autoFreeStickyModelRedisKey, type RedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { StreamObserver } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import {
  readSessionCache,
  sessionCacheDigest,
  writeSessionCacheAfterResponse,
} from '@kilocode/web-shared/lib/ai-gateway/session-cache';

const CACHE = 'auto-free-stickiness';

/** How long a session keeps its kilo-auto/free model after its last successful answer. */
export const AUTO_FREE_STICKY_TTL_SECONDS = 60 * 60;

/** The session's sticky-model key and the model that served it. */
export type AutoFreeStickiness = { key: RedisKey; model: string };

/**
 * Keyed by the session, else the user id, else the client IP. Sessions are not scoped to the
 * caller; a remembered model must still be one of the reader's own eligible candidates.
 */
export function autoFreeStickyKey(routingIdentity: string): RedisKey {
  return autoFreeStickyModelRedisKey(sessionCacheDigest([routingIdentity]));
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

function isStreamRateLimit(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return [error.code, error.type, error.status, error.error_type].some(
    code =>
      code === 429 ||
      code === '429' ||
      code === 'rate_limit_exceeded' ||
      code === 'rate_limit_error' ||
      code === 'RESOURCE_EXHAUSTED'
  );
}

type AutoFreeStreamObserver = StreamObserver & { readonly action: 'refresh' | 'forget' | 'keep' };

export function createAutoFreeStreamObserver(signal: AbortSignal): AutoFreeStreamObserver {
  // The first failure wins: cancelling a reader after an error frame must not mask that error.
  let action: 'forget' | 'keep' | undefined;
  return {
    get action() {
      return action ?? 'refresh';
    },
    onError(error) {
      action ??= isStreamRateLimit(error) ? 'keep' : 'forget';
    },
    onReadError() {
      action ??= signal.aborted ? 'keep' : 'forget';
    },
    onCancel() {
      action ??= 'keep';
    },
  };
}

// A concurrent request may already have pinned a different model by the time this failure arrives.
const FORGET_FAILED_MODEL = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

export function forgetAutoFreeStickyModel({ key, model }: AutoFreeStickiness): void {
  writeSessionCacheAfterResponse(CACHE, redis => redis.eval(FORGET_FAILED_MODEL, [key], [model]));
}

/** Register at 2xx headers, but decide only after the client stream has finished. */
export function recordAutoFreeAnswer(
  { key, model }: AutoFreeStickiness,
  observer: AutoFreeStreamObserver
): void {
  writeSessionCacheAfterResponse(CACHE, async redis => {
    if (observer.action === 'keep') return;
    if (observer.action === 'forget') return redis.eval(FORGET_FAILED_MODEL, [key], [model]);
    return redis.set(key, model, { ex: AUTO_FREE_STICKY_TTL_SECONDS });
  });
}
