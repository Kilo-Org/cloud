import { withDORetry } from './do-retry';
import {
  CREDENTIAL_ISSUANCE_METADATA_PATH,
  CREDENTIAL_ISSUANCE_PATH,
  handleCredentialIssuanceIngress,
} from './credential-issuance-ingress';
import { getSignerDOStub, type CheckpointPublicKey } from './dos/SignerDO';
import type { Env } from './env';
import { handleQueue } from './queue';
import { handleScheduled } from './scheduled';

export { RegistryDO } from './dos/RegistryDO';
export { SignerDO } from './dos/SignerDO';
export { StreamDO } from './dos/StreamDO';
export { VerifierDO } from './dos/VerifierDO';

type CheckpointPublicKeys = CheckpointPublicKey[];

/** Matches the `max-age=60` the route advertises, so a recall never lags a browser copy. */
const CHECKPOINT_KEYS_CACHE_TTL_MS = 60_000;

let checkpointKeysCache: { keys: CheckpointPublicKeys; expiresAt: number } | null = null;
let checkpointKeysInFlight: Promise<CheckpointPublicKeys> | null = null;

/** The cache is module state, so tests that store a different key reset it first. */
export function resetCheckpointKeysCacheForTest(): void {
  checkpointKeysCache = null;
  checkpointKeysInFlight = null;
}

/**
 * The route is public and unauthenticated, so the isolate serves it from memory: one
 * `SignerDO.publicKeys()` call per TTL, with concurrent misses sharing that one call. A failed
 * call is not cached and does not block the next request.
 */
async function checkpointPublicKeys(env: Env): Promise<CheckpointPublicKeys> {
  const cached = checkpointKeysCache;
  if (cached !== null && cached.expiresAt > Date.now()) return cached.keys;
  if (checkpointKeysInFlight === null) {
    const pending = withDORetry(
      () => getSignerDOStub(env),
      stub => stub.publicKeys(),
      'publicKeys'
    )
      .then(keys => {
        checkpointKeysCache = { keys, expiresAt: Date.now() + CHECKPOINT_KEYS_CACHE_TTL_MS };
        return keys;
      })
      .finally(() => {
        checkpointKeysInFlight = null;
      });
    checkpointKeysInFlight = pending;
  }
  return checkpointKeysInFlight;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (
      (request.method === 'POST' && url.pathname === CREDENTIAL_ISSUANCE_PATH) ||
      (request.method === 'GET' && url.pathname === CREDENTIAL_ISSUANCE_METADATA_PATH)
    ) {
      return handleCredentialIssuanceIngress(request, env, ctx);
    }
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      url.pathname === '/.well-known/audit-checkpoint-keys.json'
    ) {
      const keys = await checkpointPublicKeys(env);
      return Response.json({ keys }, { headers: { 'cache-control': 'public, max-age=60' } });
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
