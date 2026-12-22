import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { z } from 'zod';

/**
 * Internal Durable Object RPC capability authentication.
 *
 * Any Worker in the same Cloudflare account can bind these Durable Objects directly with
 * `script_name: "sts"`, bypassing every HTTP/broker identity check. Each STS-internal RPC
 * call therefore carries a short-lived HMAC token keyed by STS's own Worker secret
 * `STS_DO_CAPABILITY_KEY` (a plain Worker secret, never stored in an Infisical bundle, so no
 * workload can read it): `base64url(HMAC-SHA256(key, "sts-do-v1\n<Class>\n<method>\n` +
 * `<objectName>\n<floor(nowMs/30000)>"))`. The token binds the object class, the method and
 * the object's own name, so a token minted for one object or method never verifies for
 * another, and it lives at most three 30-second buckets.
 *
 * A secret write ships a new Worker version, but callers and object instances can run
 * different versions for minutes, so a key change is zero-downtime only through the staged
 * steps in the STS README ("Internal Durable Objects").
 * - Only the local and test issuers can run without keys. A deployed issuer without
 *   keys, or with a malformed current or previous key, refuses every call.
 * - With a configured key, absent and invalid tokens are refused.
 * - `STS_DO_CAPABILITY_KEY_PREVIOUS` is verify-only: new tokens are only ever minted under
 *   the current key. A rotation first stages the new key as the previous key, so every
 *   object accepts it before any caller mints under it, then swaps both values in one
 *   version.
 */

export type DoCapabilityEnv = {
  STS_ENVIRONMENT?: string;
  STS_ISSUER?: string;
  STS_DO_CAPABILITY_KEY?: string;
  STS_DO_CAPABILITY_KEY_PREVIOUS?: string;
};

export type DoCapabilityVerdict =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'unconfigured' }
  | { mode: 'refused' };

export const DO_CAPABILITY_BUCKET_MS = 30_000;

/** A configured key: opaque secret text; its UTF-8 bytes are the HMAC key. */
const CapabilityKeySchema = z.string().min(32).max(512);
type Version = 'v1' | 'v2';

// v1 has two zero pad bits; v2 carries a full 48-byte tag after its prefix.
const PRESENTED_CAPABILITY_PATTERN =
  /^(?:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]|v2\.[A-Za-z0-9_-]{64})$/;

const TEXT_ENCODER = new TextEncoder();
const NEIGHBOURING_BUCKETS = [0, -1, 1] as const;

/** Imported HMAC keys by secret text; rotation keeps at most the current and previous. */
const importedKeys = new Map<string, Promise<CryptoKey>>();
let warnedInvalidKey = false;

/** Per-bucket capability MACs; a bucket stays usable for three bucket widths. */
const CAPABILITY_CACHE_MAX_ENTRIES = 256;
const CAPABILITY_CACHE_TTL_MS = 3 * DO_CAPABILITY_BUCKET_MS;
const CAPABILITY_CONFIG_CACHE_MAX_ENTRIES = 16;

type CapabilityCacheEntry = { mac: Uint8Array; token: string; expiresAt: number };
type CapabilityConfigCacheEntry = { config: CapabilityConfig; expiresAt: number };

const capabilityCache = new Map<string, CapabilityCacheEntry>();
const capabilityConfigCache = new Map<string, CapabilityConfigCacheEntry>();

function capabilityCacheKey(
  version: Version,
  secret: string,
  doClass: string,
  method: string,
  objectName: string,
  bucket: number
): string {
  // Length-prefix every component so no separator can appear inside a field and collide.
  return `${version.length}:${version}|${secret.length}:${secret}|${doClass.length}:${doClass}|${method.length}:${method}|${objectName.length}:${objectName}|${bucket}`;
}

/** Clears cached per-bucket capability MACs and tokens. */
export function clearDoCapabilityCache(): void {
  capabilityCache.clear();
  capabilityConfigCache.clear();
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
  if (capabilityCache.size >= CAPABILITY_CACHE_MAX_ENTRIES) {
    for (const [cachedKey, cached] of capabilityCache) {
      if (cached.expiresAt <= now) capabilityCache.delete(cachedKey);
    }
    while (capabilityCache.size >= CAPABILITY_CACHE_MAX_ENTRIES) {
      const oldest = capabilityCache.keys().next().value;
      if (oldest === undefined) break;
      capabilityCache.delete(oldest);
    }
  }
  capabilityCache.set(key, entry);
}

type CapabilityConfig =
  | { kind: 'unconfigured' }
  | { kind: 'malformed' }
  | { kind: 'configured'; current: string | null; secrets: string[] };

function configKeyField(value: unknown): string {
  if (typeof value === 'string') return `s${value.length}:${value}`;
  // Undefined and non-string values all fail closed as malformed; key only on their type so a
  // later valid key never hits a cached malformed config.
  return value === undefined ? 'u' : `x:${typeof value}`;
}

function capabilityConfigKey(env: DoCapabilityEnv): string {
  const current = env.STS_DO_CAPABILITY_KEY;
  const previous = env.STS_DO_CAPABILITY_KEY_PREVIOUS;
  if (current === undefined && previous === undefined) {
    return `issuer|e${configKeyField(env.STS_ENVIRONMENT)}|i${configKeyField(env.STS_ISSUER)}`;
  }
  return `keys|k${configKeyField(current)}|p${configKeyField(previous)}`;
}

function parseCapabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const secrets: string[] = [];
  let current: string | null = null;
  const rawKeys = [env.STS_DO_CAPABILITY_KEY, env.STS_DO_CAPABILITY_KEY_PREVIOUS];
  for (let index = 0; index < rawKeys.length; index += 1) {
    const raw = rawKeys[index];
    if (raw === undefined) continue;
    const parsed = CapabilityKeySchema.safeParse(raw);
    // Present but unusable is a failed provisioning, never the pre-provisioning state:
    // refusing (and refusing to mint) makes the breakage loud instead of unauthenticated.
    if (!parsed.success) return { kind: 'malformed' };
    secrets.push(parsed.data);
    if (index === 0) current = parsed.data;
  }
  if (secrets.length === 0) {
    const issuer = env.STS_ISSUER?.replace(/\/+$/, '');
    return env.STS_ENVIRONMENT === 'development' &&
      (issuer === LOCAL_STS_ISSUER || issuer === 'https://sts.sts-test.invalid')
      ? { kind: 'unconfigured' }
      : { kind: 'malformed' };
  }
  return { kind: 'configured', current, secrets };
}

function capabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const cacheKey = capabilityConfigKey(env);
  const now = Date.now();
  const cached = capabilityConfigCache.get(cacheKey);
  if (cached !== undefined) {
    if (cached.expiresAt > now) return cached.config;
    capabilityConfigCache.delete(cacheKey);
  }
  const config = parseCapabilityConfig(env);
  if (capabilityConfigCache.size >= CAPABILITY_CONFIG_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of capabilityConfigCache) {
      if (entry.expiresAt <= now) capabilityConfigCache.delete(key);
    }
    while (capabilityConfigCache.size >= CAPABILITY_CONFIG_CACHE_MAX_ENTRIES) {
      const oldest = capabilityConfigCache.keys().next().value;
      if (oldest === undefined) break;
      capabilityConfigCache.delete(oldest);
    }
  }
  capabilityConfigCache.set(cacheKey, {
    config,
    expiresAt: now + CAPABILITY_CACHE_TTL_MS,
  });
  return config;
}

function logMalformedConfig(): void {
  if (!warnedInvalidKey) {
    warnedInvalidKey = true;
    console.error('sts: DO capability key is missing or unusable; refusing every call', {
      event: 'sts.do_rpc.capability_key_invalid',
    });
  }
}

function importCapabilityKey(secret: string, version: Version): Promise<CryptoKey> {
  const cacheKey = `${version}:${secret}`;
  let imported = importedKeys.get(cacheKey);
  if (imported === undefined) {
    if (importedKeys.size >= 4) importedKeys.clear();
    imported = crypto.subtle.importKey(
      'raw',
      TEXT_ENCODER.encode(secret),
      { name: 'HMAC', hash: version === 'v2' ? 'SHA-384' : 'SHA-256' },
      false,
      ['sign']
    );
    importedKeys.set(cacheKey, imported);
  }
  return imported;
}

async function capabilityMac(
  version: Version,
  secret: string,
  doClass: string,
  method: string,
  objectName: string,
  bucket: number
): Promise<CapabilityCacheEntry> {
  const cacheKey = capabilityCacheKey(version, secret, doClass, method, objectName, bucket);
  const now = Date.now();
  const cached = cachedCapability(cacheKey, now);
  if (cached !== undefined) return cached;
  const key = await importCapabilityKey(secret, version);
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      key,
      TEXT_ENCODER.encode(`sts-do-${version}\n${doClass}\n${method}\n${objectName}\n${bucket}`)
    )
  );
  const tag = bytesToBase64url(mac);
  const entry: CapabilityCacheEntry = {
    mac,
    token: version === 'v2' ? `v2.${tag}` : tag,
    expiresAt: now + CAPABILITY_CACHE_TTL_MS,
  };
  storeCapability(cacheKey, entry, now);
  return entry;
}

/**
 * The capability token one internal RPC call carries, or `undefined` when no key is
 * configured on a local/test caller or the caller has only a verify-only key.
 * Missing keys on deployed issuers and malformed keys prevent minting.
 */
// Step 2 writer flip: emit v2. (HMAC-SHA-384); verifiers still accept legacy v1 during drain.
export const mintDoCapability = mint.bind(null, 'v2');
export const mintDoCapabilityV2 = mint.bind(null, 'v2');

async function mint(
  version: Version,
  env: DoCapabilityEnv,
  doClass: string,
  method: string,
  objectName: string,
  nowMs: number = Date.now()
): Promise<string | undefined> {
  const config = capabilityConfig(env);
  if (config.kind === 'malformed') {
    logMalformedConfig();
    throw new Error('sts do capability key is missing or malformed');
  }
  if (config.kind === 'unconfigured' || config.current === null) return undefined;
  const bucket = Math.floor(nowMs / DO_CAPABILITY_BUCKET_MS);
  return (await capabilityMac(version, config.current, doClass, method, objectName, bucket)).token;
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
  if (config.kind === 'unconfigured') {
    if (presented !== undefined) {
      console.warn('sts: do rpc carried a capability token but no key is configured yet', {
        event: 'sts.do_rpc.capability_unconfigured_with_token',
        doClass,
        method,
        objectName,
      });
    }
    return { mode: 'legacy', reason: 'unconfigured' };
  }
  if (presented === undefined) {
    console.warn('sts: do rpc capability refused (no token)', {
      event: 'sts.do_rpc.capability_refused',
      doClass,
      method,
      objectName,
    });
    return { mode: 'refused' };
  }
  if (typeof presented === 'string' && PRESENTED_CAPABILITY_PATTERN.test(presented)) {
    const version = presented.startsWith('v2.') ? 'v2' : 'v1';
    const tag = version === 'v2' ? presented.slice(3) : presented;
    const presentedBytes = new Uint8Array(base64urlToBytes(tag));
    const bucket = Math.floor(nowMs / DO_CAPABILITY_BUCKET_MS);
    for (const secret of config.secrets) {
      for (const candidate of NEIGHBOURING_BUCKETS) {
        const { mac: expected } = await capabilityMac(
          version,
          secret,
          doClass,
          method,
          objectName,
          bucket + candidate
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
  console.warn('sts: do rpc capability refused', {
    event: 'sts.do_rpc.capability_refused',
    doClass,
    method,
    objectName,
  });
  return { mode: 'refused' };
}

/** True when the presented capability must refuse the call before any state is touched. */
export async function doCapabilityRefused(
  env: DoCapabilityEnv,
  doClass: string,
  method: string,
  objectName: string,
  presented: unknown
): Promise<boolean> {
  return (await verifyDoCapability(env, doClass, method, objectName, presented)).mode === 'refused';
}
