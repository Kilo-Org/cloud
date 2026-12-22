import { Redis } from '@upstash/redis';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';

// Redis commands should still be fast over REST; anything over 200ms means Redis
// is overloaded or unreachable and callers should fail open.
const COMMAND_TIMEOUT_MS = 200;

// Writes that nothing waits for, such as `after()` work, can afford a slower
// round trip, like an sfo1 gateway write to the fra1 primary.
const DEFERRED_COMMAND_TIMEOUT_MS = 2_000;

// Neither client ever retries: a timed-out command may still have run, so a retry could apply a
// non-idempotent write such as INCRBY twice. Each is rebuilt only when its URL or token changes.
function memoizeLatest(build: (url: string, token: string) => Redis) {
  let last: { url: string; token: string; client: Redis } | undefined;
  return (url: string, token: string): Redis => {
    if (last?.url !== url || last.token !== token) {
      last = { url, token, client: build(url, token) };
    }
    return last.client;
  };
}

const redisFor = memoizeLatest(
  (url, token) =>
    new Redis({
      url,
      token,
      automaticDeserialization: false,
      retry: false,
      signal: () => AbortSignal.timeout(COMMAND_TIMEOUT_MS),
    })
);
const deferredRedisFor = memoizeLatest(
  (url, token) =>
    new Redis({
      url,
      token,
      automaticDeserialization: false,
      retry: false,
      signal: () => AbortSignal.timeout(DEFERRED_COMMAND_TIMEOUT_MS),
    })
);

// Read Your Writes makes a replica wait until it has applied every earlier write of the same
// client. Writes from the shared client go to the fra1 primary, so in sfo1 a later read on it can
// wait for transatlantic replication. Reads that tolerate a stale answer use this client instead.
const replicaReadRedisFor = memoizeLatest(
  (url, token) =>
    new Redis({
      url,
      token,
      automaticDeserialization: false,
      retry: false,
      readYourWrites: false,
      signal: () => AbortSignal.timeout(COMMAND_TIMEOUT_MS),
    })
);

/**
 * The REST URL (not a secret) and the token, read per call. Redis is required wherever it is
 * used, so either one missing rejects. Call this inside the `try` that already handles a failed
 * Redis command: a failed read then takes the same path, fail-open callers included.
 */
async function restConnection(): Promise<[url: string, token: string]> {
  const url = getEnvVariable('UPSTASH_REDIS_REST_URL') || getEnvVariable('KV_REST_API_URL');
  if (!url) {
    throw new Error('UPSTASH_REDIS_REST_URL is not configured');
  }
  const name = 'UPSTASH_REDIS_REST_TOKEN';
  const token = await readServerSecret(
    name,
    serverSecretFromSts(name) ? '' : getEnvVariable(name) || getEnvVariable('KV_REST_API_TOKEN')
  );
  if (!token) {
    throw new Error('UPSTASH_REDIS_REST_TOKEN is not configured');
  }
  return [url, token];
}

/**
 * The Upstash client all getters return.
 * Configured with `automaticDeserialization: false`: reads (`get`, `getdel`, `mget`, `hget`)
 * return raw strings, so callers storing JSON objects must `JSON.stringify` on write and
 * `JSON.parse` on read.
 */
export type RedisClient = Redis;

/** The client for commands a request waits on. */
export async function getRedisClient(): Promise<RedisClient> {
  return redisFor(...(await restConnection()));
}

/**
 * The client for reads a request waits on that may miss recent writes; it never waits for the
 * replica to catch up. Do not write through it.
 */
export async function getReplicaReadRedisClient(): Promise<RedisClient> {
  return replicaReadRedisFor(...(await restConnection()));
}

/** The client for commands that no request waits for. */
export async function getDeferredRedisClient(): Promise<RedisClient> {
  return deferredRedisFor(...(await restConnection()));
}
