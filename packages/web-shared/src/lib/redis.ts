import { Redis } from '@upstash/redis';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { memoizeLatest, readServerSecret } from '@kilocode/web-shared/lib/server-secret';

// Redis commands should still be fast over REST; anything over 200ms means Redis
// is overloaded or unreachable and callers should fail open.
const COMMAND_TIMEOUT_MS = 200;

// Writes that nothing waits for, such as `after()` work, can afford a slower
// round trip, like an sfo1 gateway write to the fra1 primary.
const DEFERRED_COMMAND_TIMEOUT_MS = 2_000;

// Neither client ever retries: a timed-out command may still have run, so a retry could apply a
// non-idempotent write such as INCRBY twice. Each is rebuilt only when its URL or token changes.
const redisFor = memoizeLatest(
  (url: string, token: string) =>
    new Redis({
      url,
      token,
      automaticDeserialization: false,
      retry: false,
      signal: () => AbortSignal.timeout(COMMAND_TIMEOUT_MS),
    })
);
const deferredRedisFor = memoizeLatest(
  (url: string, token: string) =>
    new Redis({
      url,
      token,
      automaticDeserialization: false,
      retry: false,
      signal: () => AbortSignal.timeout(DEFERRED_COMMAND_TIMEOUT_MS),
    })
);

/**
 * The REST URL (not a secret) and the token, read per call. Redis is required wherever it is
 * used, so a missing token rejects. Call this inside the `try` that already handles a failed
 * Redis command: a failed read then takes the same path, fail-open callers included.
 */
async function restConnection(): Promise<[url: string, token: string]> {
  const token = await readServerSecret('UPSTASH_REDIS_REST_TOKEN');
  if (!token) {
    throw new Error('UPSTASH_REDIS_REST_TOKEN is not configured');
  }
  return [getEnvVariable('UPSTASH_REDIS_REST_URL'), token];
}

/** The Upstash client both getters return. */
export type RedisClient = Redis;

/** The client for commands a request waits on. */
export async function getRedisClient(): Promise<RedisClient> {
  return redisFor(...(await restConnection()));
}

/** The client for commands that no request waits for. */
export async function getDeferredRedisClient(): Promise<RedisClient> {
  return deferredRedisFor(...(await restConnection()));
}
