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
 * workload can read it): `base64url(HMAC-SHA384(key, "sts-do-v2\n<Class>\n<method>\n` +
 * `<objectName>\n<floor(nowMs/30000)>"))` prefixed with `v2.`.
 * The token binds the object class, the method and the object's own name, so a token minted
 * for one object or method never verifies for another, and it lives at most three 30-second
 * buckets.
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

const PresentedCapabilitySchema = z.string().regex(/^v2\.[A-Za-z0-9_-]{64}$/);

const TEXT_ENCODER = new TextEncoder();

/** Imported HMAC keys by secret text; rotation keeps at most the current and previous. */
const importedKeys = new Map<string, Promise<CryptoKey>>();
let warnedInvalidKey = false;

/** Per-bucket capability MACs; a bucket stays usable for three bucket widths. */
const CAPABILITY_CACHE_MAX_ENTRIES = 256;
const CAPABILITY_CACHE_TTL_MS = 3 * DO_CAPABILITY_BUCKET_MS;

type CapabilityCacheEntry = {
  secret: string;
  doClass: string;
  method: string;
  objectName: string;
  bucket: number;
  mac: Uint8Array;
  token: string;
  expiresAt: number;
};

// Small linear-scan caches avoid per-call key strings, intermediate arrays and Map
// delete/set churn while still bounding entries and expiring stale values.
const capabilityCache: CapabilityCacheEntry[] = [];

/** Parsed key configurations by exact env values; rotations bypass stale entries. */
const CAPABILITY_CONFIG_CACHE_MAX_ENTRIES = 64;

type CapabilityConfigCacheEntry = {
  capabilityKey: string | undefined;
  previousKey: string | undefined;
  environment: string | undefined;
  issuer: string | undefined;
  config: CapabilityConfig;
  expiresAt: number;
};

const capabilityConfigCache: CapabilityConfigCacheEntry[] = [];

/** Clears cached per-bucket capability MACs, tokens, and key configurations. */
export function clearDoCapabilityCache(): void {
  capabilityCache.length = 0;
  capabilityConfigCache.length = 0;
}

function cachedCapability(
  secret: string,
  doClass: string,
  method: string,
  objectName: string,
  bucket: number,
  now: number
): CapabilityCacheEntry | undefined {
  for (let index = 0; index < capabilityCache.length; index += 1) {
    const entry = capabilityCache[index];
    if (
      entry.secret !== secret ||
      entry.doClass !== doClass ||
      entry.method !== method ||
      entry.objectName !== objectName ||
      entry.bucket !== bucket
    ) {
      continue;
    }
    if (entry.expiresAt <= now) {
      capabilityCache.splice(index, 1);
      return undefined;
    }
    return entry;
  }
  return undefined;
}

function storeCapability(entry: CapabilityCacheEntry, now: number): void {
  for (let index = capabilityCache.length - 1; index >= 0; index -= 1) {
    if (capabilityCache[index].expiresAt <= now) capabilityCache.splice(index, 1);
  }
  while (capabilityCache.length >= CAPABILITY_CACHE_MAX_ENTRIES) capabilityCache.shift();
  capabilityCache.push(entry);
}

export type CapabilityConfig =
  | { kind: 'unconfigured' }
  | { kind: 'malformed' }
  | { kind: 'configured'; current: string | null; secrets: string[] };

function cachedCapabilityConfig(env: DoCapabilityEnv, now: number): CapabilityConfig | undefined {
  const capabilityKey = env.STS_DO_CAPABILITY_KEY;
  const previousKey = env.STS_DO_CAPABILITY_KEY_PREVIOUS;
  const environment = env.STS_ENVIRONMENT;
  const issuer = env.STS_ISSUER;
  for (let index = 0; index < capabilityConfigCache.length; index += 1) {
    const entry = capabilityConfigCache[index];
    // Compare every field directly so no separator or length prefix can collide.
    if (
      entry.capabilityKey !== capabilityKey ||
      entry.previousKey !== previousKey ||
      entry.environment !== environment ||
      entry.issuer !== issuer
    ) {
      continue;
    }
    if (entry.expiresAt <= now) {
      capabilityConfigCache.splice(index, 1);
      return undefined;
    }
    return entry.config;
  }
  return undefined;
}

function storeCapabilityConfig(env: DoCapabilityEnv, config: CapabilityConfig, now: number): void {
  for (let index = capabilityConfigCache.length - 1; index >= 0; index -= 1) {
    if (capabilityConfigCache[index].expiresAt <= now) capabilityConfigCache.splice(index, 1);
  }
  while (capabilityConfigCache.length >= CAPABILITY_CONFIG_CACHE_MAX_ENTRIES) {
    capabilityConfigCache.shift();
  }
  capabilityConfigCache.push({
    capabilityKey: env.STS_DO_CAPABILITY_KEY,
    previousKey: env.STS_DO_CAPABILITY_KEY_PREVIOUS,
    environment: env.STS_ENVIRONMENT,
    issuer: env.STS_ISSUER,
    config,
    expiresAt: now + CAPABILITY_CACHE_TTL_MS,
  });
}

export function capabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const now = Date.now();
  const cached = cachedCapabilityConfig(env, now);
  if (cached !== undefined) return cached;
  const config = parseCapabilityConfig(env);
  storeCapabilityConfig(env, config, now);
  return config;
}

function parseCapabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const secrets: string[] = [];
  let current: string | null = null;
  for (const [index, raw] of [
    env.STS_DO_CAPABILITY_KEY,
    env.STS_DO_CAPABILITY_KEY_PREVIOUS,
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
    const issuer = env.STS_ISSUER?.replace(/\/+$/, '');
    return env.STS_ENVIRONMENT === 'development' &&
      (issuer === LOCAL_STS_ISSUER || issuer === 'https://sts.sts-test.invalid')
      ? { kind: 'unconfigured' }
      : { kind: 'malformed' };
  }
  return { kind: 'configured', current, secrets };
}

function logMalformedConfig(): void {
  if (!warnedInvalidKey) {
    warnedInvalidKey = true;
    console.error('sts: DO capability key is missing or unusable; refusing every call', {
      event: 'sts.do_rpc.capability_key_invalid',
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
      { name: 'HMAC', hash: 'SHA-384' },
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
  const now = Date.now();
  const cached = cachedCapability(secret, doClass, method, objectName, bucket, now);
  if (cached !== undefined) return cached;
  const key = await importCapabilityKey(secret);
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      key,
      TEXT_ENCODER.encode(`sts-do-v2\n${doClass}\n${method}\n${objectName}\n${bucket}`)
    )
  );
  const entry: CapabilityCacheEntry = {
    secret,
    doClass,
    method,
    objectName,
    bucket,
    mac,
    token: `v2.${bytesToBase64url(mac)}`,
    expiresAt: now + CAPABILITY_CACHE_TTL_MS,
  };
  storeCapability(entry, now);
  return entry;
}

/**
 * The capability token one internal RPC call carries, or `undefined` when no key is
 * configured on a local/test caller or the caller has only a verify-only key.
 * Missing keys on deployed issuers and malformed keys prevent minting.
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
    throw new Error('sts do capability key is missing or malformed');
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
