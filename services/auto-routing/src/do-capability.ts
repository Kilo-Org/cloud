import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';

/**
 * Caller proof for this Worker's own Durable Object RPCs. Any Worker in the account can bind these
 * classes with `script_name`, so each call carries an HMAC over the class, the method, the object's
 * ID and a 30-second bucket, keyed by a Worker secret that no other workload holds.
 *
 * Expand phase: while neither key is configured every call is admitted. Once a key is configured,
 * an absent, forged, misdirected or expired proof is refused. A present but unusable key refuses
 * every call. The previous key only verifies.
 */
export type DoCapabilityEnv = {
  AUTO_ROUTING_DO_CAPABILITY_SECRET?: string;
  AUTO_ROUTING_DO_CAPABILITY_SECRET_PREVIOUS?: string;
};

type DoClass = 'AutoRoutingDecisionCacheDO' | 'AutoRoutingModeConfigDO';

const BUCKET_MS = 30_000;
const MIN_SECRET_LENGTH = 32;
const PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

const MAX_KEY_CACHE_ENTRIES = 16;
// Keyed by usage + secret so each imported key is reused across calls and a rotated secret
// imports its own key without flushing the cache.
const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error('auto-routing Durable Object capability secret is unusable');
  }
  const cacheKey = `${usage}:${secret}`;
  const cached = keyCache.get(cacheKey);
  if (cached !== undefined) {
    keyCache.delete(cacheKey);
    keyCache.set(cacheKey, cached);
    return cached;
  }
  const imported = crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage]
  );
  keyCache.set(cacheKey, imported);
  while (keyCache.size > MAX_KEY_CACHE_ENTRIES) {
    const oldest = keyCache.keys().next();
    if (oldest.done) break;
    keyCache.delete(oldest.value);
  }
  // A transient failure must not be cached; the next call retries the import.
  imported.catch(() => {
    if (keyCache.get(cacheKey) === imported) keyCache.delete(cacheKey);
  });
  return imported;
}

function message(
  doClass: DoClass,
  method: string,
  objectId: string,
  bucket: number
): Uint8Array<ArrayBuffer> {
  return encoder.encode(`auto-routing-do-v1\n${doClass}\n${method}\n${objectId}\n${bucket}`);
}

/** The trailing RPC argument that proves this Worker made the call; empty while no key is set. */
export async function doCapability(
  env: DoCapabilityEnv,
  doClass: DoClass,
  method: string,
  id: DurableObjectId
): Promise<[] | [capability: string]> {
  const secret = env.AUTO_ROUTING_DO_CAPABILITY_SECRET;
  if (secret === undefined) return [];
  const bucket = Math.floor(Date.now() / BUCKET_MS);
  const mac = await crypto.subtle.sign(
    'HMAC',
    await importKey(secret, 'sign'),
    message(doClass, method, id.toString(), bucket)
  );
  return [bytesToBase64url(new Uint8Array(mac))];
}

/** Throws before any object state is touched when a configured key does not prove the caller. */
export async function assertDoCapability(
  env: DoCapabilityEnv,
  doClass: DoClass,
  method: string,
  ctx: Pick<DurableObjectState, 'id'>,
  capability: string | undefined
): Promise<void> {
  const secrets = [
    env.AUTO_ROUTING_DO_CAPABILITY_SECRET,
    env.AUTO_ROUTING_DO_CAPABILITY_SECRET_PREVIOUS,
  ].filter(secret => secret !== undefined);
  if (secrets.length === 0) return;
  if (typeof capability === 'string' && PROOF_PATTERN.test(capability)) {
    const mac = new Uint8Array(base64urlToBytes(capability));
    const objectId = ctx.id.toString();
    const bucket = Math.floor(Date.now() / BUCKET_MS);
    for (const secret of secrets) {
      const key = await importKey(secret, 'verify');
      for (const candidate of [bucket, bucket - 1, bucket + 1]) {
        if (
          await crypto.subtle.verify(
            'HMAC',
            key,
            mac,
            message(doClass, method, objectId, candidate)
          )
        ) {
          return;
        }
      }
    }
  }
  console.warn(JSON.stringify({ event: 'auto_routing_do_capability_refused', doClass, method }));
  throw new Error(`auto-routing Durable Object capability refused: ${doClass}.${method}`);
}
