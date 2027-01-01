import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  UTS_RPC_AUTH_BUCKET_MS,
  UTS_RPC_AUTH_BUCKET_OFFSETS,
  UTS_RPC_AUTH_V2_PROOF_REGEX,
  utsRpcAuthBucket,
} from '@kilocode/uts-contracts';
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

export const DO_CAPABILITY_BUCKET_MS = UTS_RPC_AUTH_BUCKET_MS;

/** Capability keys are opaque strings whose UTF-8 bytes are the HMAC key. */
const CAPABILITY_KEY_MIN_LENGTH = 32;
const CAPABILITY_KEY_MAX_LENGTH = 512;

const PresentedCapabilitySchema = z.string().regex(UTS_RPC_AUTH_V2_PROOF_REGEX);

const TEXT_ENCODER = new TextEncoder();

/** Imported HMAC keys by secret text; rotation keeps at most the current and previous. */
const importedKeys = new Map<string, Promise<CryptoKey>>();
let warnedInvalidKey = false;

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
  const prefix = `${secret.length}:${secret}|${doClass.length}:${doClass}|`;
  return `${prefix}${method.length}:${method}|${objectName.length}:${objectName}|${bucket}`;
}

/** Clears cached capability key configuration and per-bucket capability MACs and tokens. */
export function clearDoCapabilityCache(): void {
  capabilityConfigCache.clear();
  lastCapabilityConfig = undefined;
  capabilityCache.clear();
  importedKeys.clear();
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

const CAPABILITY_CONFIG_CACHE_MAX_ENTRIES = 16;

type CapabilityConfigCacheEntry = { config: CapabilityConfig; expiresAt: number };

const capabilityConfigCache = new Map<string, CapabilityConfigCacheEntry>();
type CapabilityConfigFields = {
  current: string | undefined;
  previous: string | undefined;
  environment: string | undefined;
  issuer: string | undefined;
  entry: CapabilityConfigCacheEntry;
};
let lastCapabilityConfig: CapabilityConfigFields | undefined;

function lengthPrefixed(value: string | undefined): string {
  return value === undefined ? '-:' : `${value.length}:${value}`;
}

function capabilityConfigCacheKey(env: DoCapabilityEnv): string {
  const current = lengthPrefixed(env.STS_DO_CAPABILITY_KEY);
  const previous = lengthPrefixed(env.STS_DO_CAPABILITY_KEY_PREVIOUS);
  const environment = lengthPrefixed(env.STS_ENVIRONMENT);
  const issuer = lengthPrefixed(env.STS_ISSUER);
  return `${current}|${previous}|${environment}|${issuer}`;
}

function validCapabilityKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= CAPABILITY_KEY_MIN_LENGTH &&
    value.length <= CAPABILITY_KEY_MAX_LENGTH
  );
}

function computeCapabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const current = env.STS_DO_CAPABILITY_KEY;
  const previous = env.STS_DO_CAPABILITY_KEY_PREVIOUS;
  if (current !== undefined && !validCapabilityKey(current)) return { kind: 'malformed' };
  if (previous !== undefined && !validCapabilityKey(previous)) return { kind: 'malformed' };
  const secrets: string[] = [];
  if (current !== undefined) secrets.push(current);
  if (previous !== undefined) secrets.push(previous);
  if (secrets.length === 0) {
    const issuer = env.STS_ISSUER?.replace(/\/+$/, '');
    return env.STS_ENVIRONMENT === 'development' &&
      (issuer === LOCAL_STS_ISSUER || issuer === 'https://sts.sts-test.invalid')
      ? { kind: 'unconfigured' }
      : { kind: 'malformed' };
  }
  return { kind: 'configured', current: current ?? null, secrets };
}

function capabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const current = env.STS_DO_CAPABILITY_KEY;
  const previous = env.STS_DO_CAPABILITY_KEY_PREVIOUS;
  const environment = env.STS_ENVIRONMENT;
  const issuer = env.STS_ISSUER;
  const now = Date.now();
  const last = lastCapabilityConfig;
  if (
    last !== undefined &&
    last.current === current &&
    last.previous === previous &&
    last.environment === environment &&
    last.issuer === issuer
  ) {
    if (last.entry.expiresAt > now) return last.entry.config;
    lastCapabilityConfig = undefined;
  }
  const cacheKey = capabilityConfigCacheKey(env);
  const cached = capabilityConfigCache.get(cacheKey);
  if (cached !== undefined) {
    if (cached.expiresAt > now) {
      // Refresh recency so hot configurations survive capacity eviction.
      capabilityConfigCache.delete(cacheKey);
      capabilityConfigCache.set(cacheKey, cached);
      lastCapabilityConfig = { current, previous, environment, issuer, entry: cached };
      return cached.config;
    }
    capabilityConfigCache.delete(cacheKey);
  }
  const config = computeCapabilityConfig(env);
  for (const [key, entry] of capabilityConfigCache) {
    if (entry.expiresAt <= now) capabilityConfigCache.delete(key);
  }
  while (capabilityConfigCache.size >= CAPABILITY_CONFIG_CACHE_MAX_ENTRIES) {
    const oldest = capabilityConfigCache.keys().next().value;
    if (oldest === undefined) break;
    capabilityConfigCache.delete(oldest);
  }
  const entry = { config, expiresAt: now + CAPABILITY_CACHE_TTL_MS };
  capabilityConfigCache.set(cacheKey, entry);
  lastCapabilityConfig = { current, previous, environment, issuer, entry };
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
    imported.catch(() => {
      if (importedKeys.get(secret) === imported) importedKeys.delete(secret);
    });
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
      TEXT_ENCODER.encode(`sts-do-v2\n${doClass}\n${method}\n${objectName}\n${bucket}`)
    )
  );
  const entry: CapabilityCacheEntry = {
    mac,
    token: `v2.${bytesToBase64url(mac)}`,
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
  const bucket = utsRpcAuthBucket(nowMs);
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
    const bucket = utsRpcAuthBucket(nowMs);
    for (const secret of config.secrets) {
      for (const offset of UTS_RPC_AUTH_BUCKET_OFFSETS) {
        const candidate = bucket + offset;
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
