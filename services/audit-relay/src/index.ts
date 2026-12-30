import { getSignerDOStub, type CheckpointPublicKey } from './dos/SignerDO';
import type { Env } from './env';
import { handleQueue } from './queue';
import { errorName } from './relay/error-name';
import { handleScheduled } from './scheduled';

export { RegistryDO } from './dos/RegistryDO';
export { SignerDO } from './dos/SignerDO';
export { StreamDO } from './dos/StreamDO';
export { VerifierDO } from './dos/VerifierDO';

type CheckpointPublicKeys = CheckpointPublicKey[];

/** The route advertises a 60s freshness window; a served copy never claims longer. */
const CHECKPOINT_KEYS_CACHE_TTL_MS = 60_000;

type CheckpointKeysCache = { keys: CheckpointPublicKeys; cachedAt: number };

let checkpointKeysCache: CheckpointKeysCache | null = null;
/**
 * A failed refresh with a stale copy still in memory is not retried against the DO for this
 * long; a cold-miss failure retries immediately.
 */
let checkpointKeysFailedAt = 0;
const CHECKPOINT_KEYS_RETRY_MS = 5_000;

/** The cache is module state, so tests that store a different key reset it first. */
export function resetCheckpointKeysCacheForTest(): void {
  checkpointKeysCache = null;
  checkpointKeysFailedAt = 0;
}

/** Ages the cached copy, so a test can prove the response headers shrink as it ages. */
export function ageCheckpointKeysCacheForTest(byMs: number): void {
  if (checkpointKeysCache !== null) checkpointKeysCache.cachedAt -= byMs;
}

/**
 * The route is public and unauthenticated, so the isolate serves it from memory. A miss calls
 * `SignerDO.publicKeys()` for that request only: Workers can cancel the first request's I/O when
 * its client disconnects, so no promise is shared across requests. A cold-miss failure is not
 * cached and retries immediately; only a failed refresh with a stale cached copy is throttled
 * for `CHECKPOINT_KEYS_RETRY_MS` while that stale copy serves, and each suppressed failure is
 * reported with its error classification.
 */
async function checkpointPublicKeys(env: Env): Promise<CheckpointKeysCache> {
  const cached = checkpointKeysCache;
  const now = Date.now();
  if (cached !== null && now - cached.cachedAt < CHECKPOINT_KEYS_CACHE_TTL_MS) return cached;
  if (cached !== null && now - checkpointKeysFailedAt < CHECKPOINT_KEYS_RETRY_MS) {
    // A recent refresh just failed: serve the stale immutable copy rather than stampeding the DO.
    return cached;
  }
  try {
    const keys = await getSignerDOStub(env).publicKeys();
    if (checkpointKeysCache !== null && checkpointKeysCache !== cached) {
      return checkpointKeysCache;
    }
    checkpointKeysFailedAt = 0;
    checkpointKeysCache = { keys, cachedAt: Date.now() };
    return checkpointKeysCache;
  } catch (error) {
    checkpointKeysFailedAt = Date.now();
    if (checkpointKeysCache !== null) {
      console.warn(
        JSON.stringify({
          event: 'audit_relay.checkpoint_keys_refresh_failed',
          error: errorName(error),
        })
      );
      return checkpointKeysCache;
    }
    throw error;
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      url.pathname === '/.well-known/audit-checkpoint-keys.json'
    ) {
      const cache = await checkpointPublicKeys(env);
      // A near-stale copy must not grant downstream caches a fresh 60s window. Only the
      // remaining lifetime is sent, so a consumer never deducts an Age and the max-age twice.
      const now = Date.now();
      const remainingSeconds = Math.max(
        0,
        Math.ceil((cache.cachedAt + CHECKPOINT_KEYS_CACHE_TTL_MS - now) / 1000)
      );
      return Response.json(
        { keys: cache.keys },
        { headers: { 'cache-control': `public, max-age=${remainingSeconds}` } }
      );
    }
    return new Response('Not Found', { status: 404 });
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    await handleQueue(batch, env);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await handleScheduled(controller, env);
  },
} satisfies ExportedHandler<Env>;
