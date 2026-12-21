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

// A concurrent request may already have pinned a different model by the time this failure arrives.
const FORGET_FAILED_MODEL = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

/** One lifecycle per final attempt. The stream may fail before or after onResponse runs. */
export function createAutoFreePinLifecycle(
  { key, model }: AutoFreeStickiness,
  signal: AbortSignal
) {
  // Cancelling a reader after an error frame must not mask the original failure.
  let streamFailure: 'forget' | 'keep' | undefined;
  const streamObserver: StreamObserver = {
    onError(error) {
      streamFailure ??= isStreamRateLimit(error) ? 'keep' : 'forget';
    },
    onReadError() {
      streamFailure ??= signal.aborted ? 'keep' : 'forget';
    },
    onCancel() {
      streamFailure ??= 'keep';
    },
  };

  function scheduleWrite(outcome: 'success' | 'failure') {
    writeSessionCacheAfterResponse(CACHE, async redis => {
      // Only a successful HTTP response can be superseded by an in-stream error.
      const action = outcome === 'failure' ? 'forget' : (streamFailure ?? 'refresh');
      if (action === 'keep') return;
      if (action === 'forget') return redis.eval(FORGET_FAILED_MODEL, [key], [model]);
      return redis.set(key, model, { ex: AUTO_FREE_STICKY_TTL_SECONDS });
    });
  }

  return {
    streamObserver,
    onResponse(response: Response, upstream?: Response) {
      // A client retry after a 429 should use the same pin without extending its lifetime.
      if (response.status === 429) return;
      if (
        response.status >= 400 ||
        (upstream && upstream.status >= 400 && upstream.status !== 429)
      ) {
        scheduleWrite('failure');
      } else if (upstream?.ok && response.ok) {
        scheduleWrite('success');
      }
    },
    onFailure() {
      scheduleWrite('failure');
    },
  };
}
