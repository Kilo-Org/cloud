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
const PresentedCapabilitySchema = z
  .string()
  .regex(/^(?:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]|v2\.[A-Za-z0-9_-]{64})$/);

const TEXT_ENCODER = new TextEncoder();

/** Imported HMAC keys by secret text; rotation keeps at most the current and previous. */
const importedKeys = new Map<string, Promise<CryptoKey>>();
let warnedInvalidKey = false;

const CAPABILITY_CONFIG_CACHE_MAX = 8;
const CAPABILITY_CONFIG_CACHE_TTL_MS = DO_CAPABILITY_BUCKET_MS;
const MINTED_CAPABILITY_CACHE_MAX = 128;

type CapabilityConfig =
  | { kind: 'unconfigured' }
  | { kind: 'malformed' }
  | { kind: 'configured'; current: string | null; secrets: string[] };

const capabilityConfigCache = new Map<string, { config: CapabilityConfig; expiresAt: number }>();
const mintedCapabilityCache = new Map<string, { token: Promise<string>; expiresAt: number }>();

/** Clears the parsed key-config and minted capability caches (for tests and key changes). */
export function clearDoCapabilityCache(): void {
  capabilityConfigCache.clear();
  mintedCapabilityCache.clear();
}

function capabilityConfig(env: DoCapabilityEnv): CapabilityConfig {
  const cacheKey = JSON.stringify([
    env.STS_ENVIRONMENT,
    env.STS_ISSUER,
    env.STS_DO_CAPABILITY_KEY,
    env.STS_DO_CAPABILITY_KEY_PREVIOUS,
  ]);
  const now = Date.now();
  const cached = capabilityConfigCache.get(cacheKey);
  if (cached !== undefined) {
    if (cached.expiresAt > now) return cached.config;
    capabilityConfigCache.delete(cacheKey);
  }
  const config = parseCapabilityConfig(env);
  if (capabilityConfigCache.size >= CAPABILITY_CONFIG_CACHE_MAX) {
    const oldest = capabilityConfigCache.keys().next().value;
    if (oldest !== undefined) capabilityConfigCache.delete(oldest);
  }
  capabilityConfigCache.set(cacheKey, { config, expiresAt: now + CAPABILITY_CONFIG_CACHE_TTL_MS });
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
): Promise<Uint8Array> {
  const key = await importCapabilityKey(secret, version);
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    TEXT_ENCODER.encode(`sts-do-${version}\n${doClass}\n${method}\n${objectName}\n${bucket}`)
  );
  return new Uint8Array(mac);
}

/**
 * The capability token one internal RPC call carries, or `undefined` when no key is
 * configured on a local/test caller or the caller has only a verify-only key.
 * Missing keys on deployed issuers and malformed keys prevent minting.
 */
// Keep production writers on v1 until all rollback targets accept both versions.
export const mintDoCapability = mint.bind(null, 'v1');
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
  const current = config.current;
  const bucket = Math.floor(nowMs / DO_CAPABILITY_BUCKET_MS);
  const cacheKey = `${version}\n${current}\n${doClass}\n${method}\n${objectName}\n${bucket}`;
  const cached = mintedCapabilityCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > nowMs) return cached.token;
  if (cached !== undefined) mintedCapabilityCache.delete(cacheKey);
  for (const [key, entry] of mintedCapabilityCache) {
    if (entry.expiresAt <= nowMs) mintedCapabilityCache.delete(key);
  }
  const token = (async () => {
    const tag = bytesToBase64url(
      await capabilityMac(version, current, doClass, method, objectName, bucket)
    );
    return version === 'v2' ? `v2.${tag}` : tag;
  })();
  if (mintedCapabilityCache.size >= MINTED_CAPABILITY_CACHE_MAX) {
    const oldest = mintedCapabilityCache.keys().next().value;
    if (oldest !== undefined) mintedCapabilityCache.delete(oldest);
  }
  mintedCapabilityCache.set(cacheKey, { token, expiresAt: (bucket + 1) * DO_CAPABILITY_BUCKET_MS });
  try {
    return await token;
  } catch (error) {
    mintedCapabilityCache.delete(cacheKey);
    throw error;
  }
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
    const version = parsed.data.startsWith('v2.') ? 'v2' : 'v1';
    const tag = version === 'v2' ? parsed.data.slice(3) : parsed.data;
    const presentedBytes = new Uint8Array(base64urlToBytes(tag));
    const bucket = Math.floor(nowMs / DO_CAPABILITY_BUCKET_MS);
    for (const secret of config.secrets) {
      for (const candidate of [bucket - 1, bucket, bucket + 1]) {
        const expected = await capabilityMac(
          version,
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
