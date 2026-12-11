import { createHash } from 'crypto';
import { after } from 'next/server';
import {
  getDeferredRedisClient,
  getReplicaReadRedisClient,
  type RedisClient,
} from '@kilocode/web-shared/lib/redis';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

/**
 * Best-effort per-session routing memory in Redis, shared by the gateway's session caches. Reads
 * use the local replica within a short deadline and miss on any trouble; writes go to the
 * Frankfurt primary after the response, so neither ever delays or fails a request.
 */

const READ_TIMEOUT_MS = 200;

/**
 * The session a request belongs to: the task id, then the client's own `prompt_cache_key`. Routing
 * runs before `applyTrackingIds` derives the upstream prompt cache key from the task id, so this
 * follows the same precedence.
 */
export function gatewaySessionId(
  request: GatewayRequest,
  taskId: string | null | undefined
): string | null {
  if (taskId) return taskId;
  if (request.kind === 'messages' || request.kind === 'generate_content') return null;
  const clientKey = request.body.prompt_cache_key;
  return typeof clientKey === 'string' && clientKey ? clientKey : null;
}

/** Hashing keeps callers and client-supplied session ids out of Redis keys. */
export function sessionCacheDigest(parts: ReadonlyArray<string>): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Only the error name is logged: a Redis error message can echo the command arguments. Each
// operation reports once per window, so an outage cannot add log lines to every inference.
function warn(cache: string, operation: 'read' | 'write', error: unknown): void {
  if (!claimReportWindow(`${cache}:${operation}`, Date.now())) return;
  console.warn(
    `[${cache}] ${operation} failed`,
    error instanceof Error ? error.name : 'unknown'
  );
}

function readTimeoutError(cache: string): DOMException {
  return new DOMException(`${cache} read timed out`, 'TimeoutError');
}

/**
 * Runs `command` against the local replica within the read deadline, including the credential
 * read. Redis trouble, a missing credential or the deadline answers `miss`. Replica lag can miss a
 * recent write.
 */
export async function readSessionCache<T>(
  cache: string,
  command: (redis: RedisClient) => Promise<T>,
  miss: T
): Promise<T> {
  const deadline = performance.now() + READ_TIMEOUT_MS;
  const timeout = Promise.withResolvers<never>();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    timeout.reject(readTimeoutError(cache));
  }, READ_TIMEOUT_MS);
  try {
    const result = await Promise.race([
      timeout.promise,
      getReplicaReadRedisClient().then(redis => {
        if (expired) return miss;
        // A promise can resume after the deadline but before the timer callback runs.
        if (performance.now() >= deadline) throw readTimeoutError(cache);
        return command(redis);
      }),
    ]);
    if (performance.now() >= deadline) throw readTimeoutError(cache);
    return result;
  } catch (error) {
    warn(cache, 'read', error);
    return miss;
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `command` against the primary after the response; a failure is only logged. */
export function writeSessionCacheAfterResponse(
  cache: string,
  command: (redis: RedisClient) => Promise<unknown>
): void {
  try {
    after(async () => {
      try {
        await command(await getDeferredRedisClient());
      } catch (error) {
        warn(cache, 'write', error);
      }
    });
  } catch (error) {
    // `after()` throws outside a request scope; the cache never fails the request.
    warn(cache, 'write', error);
  }
}
