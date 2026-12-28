import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { z } from 'zod';

/**
 * Internal Durable Object RPC capability authentication.
 *
 * Any Worker in the same Cloudflare account can bind these Durable Objects directly with
 * `script_name: "audit-relay"`, bypassing queue and cron boundaries. Each internal RPC
 * call therefore carries a short-lived HMAC token keyed by audit-relay's own Worker secret
 * `AUDIT_RELAY_DO_CAPABILITY_SECRET` (a plain Worker secret, never stored in an Infisical
 * bundle, so no workload can read it):
 * `base64url(HMAC-SHA256(key, "audit-relay-do-v1\n<Class>\n<method>\n<objectName>\n<floor(nowMs/30000)>"))`
 * prefixed with `v1.`.
 *
 * The token binds the object class, the method, and the object's own name, so a token minted
 * for one object or method never verifies for another, and it lives at most three 30-second
 * buckets (`[bucket - 1, bucket, bucket + 1]`).
 *
 * - During the zero-downtime expand rollout, an unset `AUDIT_RELAY_DO_CAPABILITY_SECRET`
 *   permits calls in legacy mode (logging a one-time warning outside `development`).
 *   A malformed current or previous secret always refuses every call (fail-closed).
 * - With a configured secret, absent and invalid tokens are refused.
 * - `AUDIT_RELAY_DO_CAPABILITY_SECRET_PREVIOUS` is verify-only: new tokens are only ever
 *   minted under `AUDIT_RELAY_DO_CAPABILITY_SECRET`, enabling zero-downtime key rotation.
 */

export type DoCapabilityEnv = {
  AUDIT_ENVIRONMENT?: string;
  AUDIT_RELAY_DO_CAPABILITY_SECRET?: string;
  AUDIT_RELAY_DO_CAPABILITY_SECRET_PREVIOUS?: string;
};

export type DoCapabilityVerdict =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'unconfigured' }
  | { mode: 'refused' };

export const DO_CAPABILITY_BUCKET_MS = 30_000;
const MAX_OBJECT_NAME_LENGTH = 512;
const MAX_LOG_OBJECT_NAME_LENGTH = 128;

/** A configured key: opaque secret text; its UTF-8 bytes are the HMAC key. */
const CapabilityKeySchema = z.string().min(32).max(512);

/** HMAC-SHA256 produces 32 bytes -> 43 base64url characters without padding. */
const PresentedCapabilitySchema = z.string().regex(/^v1\.[A-Za-z0-9_-]{43}$/);

const TEXT_ENCODER = new TextEncoder();

/** Imported HMAC keys by secret text; rotation keeps at most the current and previous. */
const importedKeys = new Map<string, Promise<CryptoKey>>();
let warnedInvalidKey = false;
let warnedUnconfiguredKey = false;

/** Per-bucket capability MACs; a bucket stays usable for three bucket widths. */
const CAPABILITY_CACHE_MAX_ENTRIES = 256;
const CAPABILITY_CACHE_TTL_MS = 3 * DO_CAPABILITY_BUCKET_MS;

type CapabilityCacheEntry = { mac: Uint8Array; token: string; expiresAt: number };

const capabilityCache = new Map<string, CapabilityCacheEntry>();

function capabilityCacheKey(
  secret: string,
  doClass: string,
  method: string,
  objectName: string,
  bucket: number
): string {
  // Length-prefix every component so no separator can appear inside a field and collide.
  return [secret, doClass, method, objectName]
    .map(part => `${part.length}:${part}`)
    .concat(String(bucket))
    .join('|');
}

/** Clears cached per-bucket capability MACs and tokens. */
export function clearDoCapabilityCache(): void {
  capabilityCache.clear();
}

function cachedCapability(key: string, now: number): CapabilityCacheEntry | undefined {
  const entry = capabilityCache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= now) {
    capabilityCache.delete(key);
    return undefined;
  }
  // Refresh recency so hot buckets survive capacity eviction.
  capabilityCache.delete(key);
  capabilityCache.set(key, entry);
  return entry;
}

function storeCapability(key: string, entry: CapabilityCacheEntry, now: number): void {
  if (capabilityCache.has(key)) capabilityCache.delete(key);
  for (const [cachedKey, cached] of capabilityCache) {
    if (cached.expiresAt <= now) capabilityCache.delete(cachedKey);
  }
  while (capabilityCache.size >= CAPABILITY_CACHE_MAX_ENTRIES) {
    const oldest = capabilityCache.keys().next().value;
    if (oldest === undefined) break;
    capabilityCache.delete(oldest);
  }
  capabilityCache.set(key, entry);
}

type CapabilityConfig =
  | { kind: 'unconfigured' }
  | { kind: 'malformed' }
  | { kind: 'configured'; current: string | null; secrets: string[] };

function capabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const secrets: string[] = [];
  let current: string | null = null;
  for (const [index, raw] of [
    env.AUDIT_RELAY_DO_CAPABILITY_SECRET,
    env.AUDIT_RELAY_DO_CAPABILITY_SECRET_PREVIOUS,
  ].entries()) {
    if (raw === undefined) continue;
    const parsed = CapabilityKeySchema.safeParse(raw);
    // Present but unusable is a failed provisioning, never the pre-provisioning state:
    // refusing (and refusing to mint) makes the breakage loud instead of unauthenticated.
    if (!parsed.success) return { kind: 'malformed' };
    secrets.push(parsed.data);
    if (index === 0) current = parsed.data;
  }
  if (secrets.length === 0) {
    return { kind: 'unconfigured' };
  }
  return { kind: 'configured', current, secrets };
}

function logMalformedConfig(): void {
  if (!warnedInvalidKey) {
    warnedInvalidKey = true;
    console.error('audit-relay: DO capability secret is missing or unusable; refusing every call', {
      event: 'audit_relay.do_rpc.capability_secret_invalid',
    });
  }
}

function importCapabilityKey(secret: string): Promise<CryptoKey> {
  let imported = importedKeys.get(secret);
  if (imported === undefined) {
    if (importedKeys.size >= 4) importedKeys.clear();
    imported = crypto.subtle.importKey(
      'raw',
      TEXT_ENCODER.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    importedKeys.set(secret, imported);
  }
  return imported;
}

async function capabilityMac(
  secret: string,
  doClass: string,
  method: string,
  objectName: string,
  bucket: number
): Promise<CapabilityCacheEntry> {
  const cacheKey = capabilityCacheKey(secret, doClass, method, objectName, bucket);
  const now = Date.now();
  const cached = cachedCapability(cacheKey, now);
  if (cached !== undefined) return cached;
  const key = await importCapabilityKey(secret);
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      key,
      TEXT_ENCODER.encode(`audit-relay-do-v1\n${doClass}\n${method}\n${objectName}\n${bucket}`)
    )
  );
  const entry: CapabilityCacheEntry = {
    mac,
    token: `v1.${bytesToBase64url(mac)}`,
    expiresAt: now + CAPABILITY_CACHE_TTL_MS,
  };
  storeCapability(cacheKey, entry, now);
  return entry;
}

/**
 * The capability token one internal RPC call carries, or `undefined` when no secret is
 * configured on a local/test caller or the caller has only a verify-only secret.
 * Missing secrets on deployed environments and malformed secrets prevent minting.
 */
export async function mintDoCapability(
  env: DoCapabilityEnv,
  doClass: string,
  method: string,
  objectName: string,
  nowMs: number = Date.now()
): Promise<string | undefined> {
  const config = capabilityConfig(env);
  if (config.kind === 'malformed') {
    logMalformedConfig();
    throw new Error('audit-relay do capability secret is missing or malformed');
  }
  if (objectName.length > MAX_OBJECT_NAME_LENGTH) {
    throw new Error('audit-relay do capability objectName exceeds maximum length');
  }
  if (config.kind === 'unconfigured' || config.current === null) return undefined;
  const bucket = Math.floor(nowMs / DO_CAPABILITY_BUCKET_MS);
  return (await capabilityMac(config.current, doClass, method, objectName, bucket)).token;
}

/** Verifies one presented capability token at a Durable Object's public RPC boundary. */
export async function verifyDoCapability(
  env: DoCapabilityEnv,
  doClass: string,
  method: string,
  objectName: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<DoCapabilityVerdict> {
  const config = capabilityConfig(env);
  if (config.kind === 'malformed') {
    logMalformedConfig();
    return { mode: 'refused' };
  }
  const safeObjectName = objectName.slice(0, MAX_LOG_OBJECT_NAME_LENGTH);
  if (objectName.length > MAX_OBJECT_NAME_LENGTH) {
    console.warn('audit-relay: do rpc capability refused (objectName too long)', {
      event: 'audit_relay.do_rpc.capability_refused',
      doClass,
      method,
      objectName: safeObjectName,
    });
    return { mode: 'refused' };
  }
  if (config.kind === 'unconfigured') {
    if (env.AUDIT_ENVIRONMENT !== 'development' && !warnedUnconfiguredKey) {
      warnedUnconfiguredKey = true;
      console.warn(
        'audit-relay: DO capability secret is not yet configured; running in legacy mode',
        {
          event: 'audit_relay.do_rpc.capability_secret_unconfigured',
          doClass,
          method,
        }
      );
    }
    if (presented !== undefined) {
      console.warn('audit-relay: do rpc carried a capability token but no secret is configured', {
        event: 'audit_relay.do_rpc.capability_unconfigured_with_token',
        doClass,
        method,
        objectName: safeObjectName,
      });
    }
    return { mode: 'legacy', reason: 'unconfigured' };
  }
  if (presented === undefined) {
    console.warn('audit-relay: do rpc capability refused (no token)', {
      event: 'audit_relay.do_rpc.capability_refused',
      doClass,
      method,
      objectName: safeObjectName,
    });
    return { mode: 'refused' };
  }
  const parsed = PresentedCapabilitySchema.safeParse(presented);
  if (parsed.success) {
    const presentedBytes = new Uint8Array(base64urlToBytes(parsed.data.slice(3)));
    const bucket = Math.floor(nowMs / DO_CAPABILITY_BUCKET_MS);
    for (const secret of config.secrets) {
      for (const candidate of [bucket, bucket - 1, bucket + 1]) {
        const { mac: expected } = await capabilityMac(
          secret,
          doClass,
          method,
          objectName,
          candidate
        );
        if (
          expected.byteLength === presentedBytes.byteLength &&
          crypto.subtle.timingSafeEqual(expected, presentedBytes)
        ) {
          return { mode: 'verified' };
        }
      }
    }
  }
  console.warn('audit-relay: do rpc capability refused', {
    event: 'audit_relay.do_rpc.capability_refused',
    doClass,
    method,
    objectName,
  });
  return { mode: 'refused' };
}

/** Throws if the presented capability is refused, before any Durable Object state is touched. */
export async function assertDoCapability(
  env: DoCapabilityEnv,
  doClass: string,
  method: string,
  objectName: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<void> {
  if (
    (await verifyDoCapability(env, doClass, method, objectName, presented, nowMs)).mode ===
    'refused'
  ) {
    throw new Error(`audit-relay do rpc capability refused: ${doClass}.${method}`);
  }
}
