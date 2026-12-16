import { z } from 'zod';
import { StsEnvironmentSchema, WorkloadNameSchema, type StsEnvironment } from './bundle';

// Uses Cloudflare Workers' `crypto.subtle.timingSafeEqual` when present, falling back to a
// constant-time XOR loop in standard WebCrypto / Node runtimes (typed structurally only, never
// via the global `SubtleCrypto` name, which is a value — not a type — under `@types/node`).
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const subtle = crypto.subtle as {
    timingSafeEqual?: (a: Uint8Array, b: Uint8Array) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let index = 0; index < a.byteLength; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

/**
 * Per-workload `SecretsBroker` caller authentication (T6-C2).
 *
 * A Worker binding's `props.caller` is deploy-level trust: any same-account Worker that binds
 * `SecretsBroker` with `props: { caller: '<victim>' }` would otherwise be authorized as that
 * victim. Each broker RPC therefore can carry a short-lived HMAC proof keyed by a per-workload
 * secret the caller holds as its own Worker secret and STS holds in its caller-key map:
 * `base64url(HMAC-SHA256(key, "v1\nSecretsBroker\n<method>\n<environment>\n<caller>\n` +
 * `<floor(nowMs/30000)>"))`. The proof binds the method, the STS environment and the caller
 * name, so a proof minted for one workload, method or environment never verifies for another,
 * and it lives at most three 30-second buckets.
 *
 * The proof travels as a trailing optional RPC argument, never inside a request body, so the
 * strict request schemas stay untouched and an older STS simply ignores it.
 */

/** The `SecretsBroker` RPC methods a caller proof can bind. */
export const BROKER_METHODS = ['getBundle', 'mintTokens', 'secretCrudChallenge'] as const;
export const BrokerMethodSchema = z.enum(BROKER_METHODS);
export type BrokerMethod = z.infer<typeof BrokerMethodSchema>;

/** One presented proof: exactly one base64url HMAC-SHA256 (32 bytes, unpadded). */
export const BrokerCallerProofSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export type BrokerCallerProof = z.infer<typeof BrokerCallerProofSchema>;

/** A configured caller key: opaque non-whitespace secret text; its UTF-8 bytes are the HMAC key. */
export const BrokerCallerKeySchema = z.string().min(32).max(512).regex(/^\S+$/);
export type BrokerCallerKey = z.infer<typeof BrokerCallerKeySchema>;

export const BROKER_CALLER_BUCKET_MS = 30_000;

const TEXT_ENCODER = new TextEncoder();

function bytesToBase64url(bytes: Uint8Array): string {
  const binString = Array.from(bytes, byte => String.fromCodePoint(byte)).join('');
  return btoa(binString).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlToBytes(encoded: string): Uint8Array {
  let base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) base64 += '=';
  const binString = atob(base64);
  return Uint8Array.from(binString, char => char.codePointAt(0) ?? 0);
}

function brokerCallerMessage(
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  bucket: number
): string {
  return `v1\nSecretsBroker\n${method}\n${environment}\n${caller}\n${bucket}`;
}

/**
 * Imported HMAC keys, keyed by the SHA-256 digest of the secret text — never by the raw
 * plaintext secret. Sized for all active production workloads across both current and previous
 * rotation slots; the least-recently-used entry is evicted past the cap, and a rejected import
 * evicts itself so a later call retries instead of reusing the failure.
 */
const MAX_IMPORTED_KEYS = 128;
const importedKeys = new Map<string, Promise<CryptoKey>>();

async function importBrokerKey(key: string): Promise<CryptoKey> {
  const keyBytes = TEXT_ENCODER.encode(key);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', keyBytes));
  const cacheKey = bytesToBase64url(digest);
  let imported = importedKeys.get(cacheKey);
  if (imported !== undefined) {
    importedKeys.delete(cacheKey);
    importedKeys.set(cacheKey, imported);
    return imported;
  }
  while (importedKeys.size >= MAX_IMPORTED_KEYS) {
    const oldest = importedKeys.keys().next().value;
    if (oldest === undefined) break;
    importedKeys.delete(oldest);
  }
  imported = crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  importedKeys.set(cacheKey, imported);
  void imported.catch(() => {
    if (importedKeys.get(cacheKey) === imported) importedKeys.delete(cacheKey);
  });
  return imported;
}

/** Imports one validated caller secret as a non-extractable HMAC-SHA256 key. */
export async function importBrokerCallerKey(key: string): Promise<CryptoKey> {
  const parsedKey = BrokerCallerKeySchema.parse(key);
  return crypto.subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(parsedKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function signBrokerCallerMessage(
  cryptoKey: CryptoKey,
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  bucket: number
): Promise<Uint8Array> {
  const mac = await crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    TEXT_ENCODER.encode(brokerCallerMessage(method, environment, caller, bucket))
  );
  return new Uint8Array(mac);
}

async function brokerCallerMac(
  key: string,
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  bucket: number
): Promise<Uint8Array> {
  const cryptoKey = await importBrokerKey(key);
  return signBrokerCallerMessage(cryptoKey, method, environment, caller, bucket);
}

/**
 * The caller proof one broker RPC carries. A malformed key, method, environment or caller
 * throws: minting nothing would let the call run unauthenticated exactly when the operator
 * believes it is authenticated.
 */
export async function mintBrokerCallerProof(
  key: string,
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  nowMs: number = Date.now()
): Promise<string> {
  const parsedKey = BrokerCallerKeySchema.parse(key);
  const parsedMethod = BrokerMethodSchema.parse(method);
  const parsedEnvironment = StsEnvironmentSchema.parse(environment);
  const parsedCaller = WorkloadNameSchema.parse(caller);
  const bucket = Math.floor(nowMs / BROKER_CALLER_BUCKET_MS);
  return bytesToBase64url(
    await brokerCallerMac(parsedKey, parsedMethod, parsedEnvironment, parsedCaller, bucket)
  );
}

/**
 * Verifies one presented caller proof against pre-imported non-extractable HMAC keys (current
 * first, then the previous key during a rotation) in the current bucket or one bucket either
 * side. Every malformed input answers `false`, never a throw.
 */
export async function verifyBrokerCallerProofWithKeys(
  keys: readonly CryptoKey[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<boolean> {
  if (keys.length === 0) return false;
  const parsedMethod = BrokerMethodSchema.safeParse(method);
  const parsedEnvironment = StsEnvironmentSchema.safeParse(environment);
  const parsedCaller = WorkloadNameSchema.safeParse(caller);
  const parsedPresented = BrokerCallerProofSchema.safeParse(presented);
  if (
    !parsedMethod.success ||
    !parsedEnvironment.success ||
    !parsedCaller.success ||
    !parsedPresented.success
  ) {
    return false;
  }
  const presentedBytes = base64urlToBytes(parsedPresented.data);
  const bucket = Math.floor(nowMs / BROKER_CALLER_BUCKET_MS);
  for (const cryptoKey of keys) {
    for (const offset of [0, -1, 1]) {
      const expected = await signBrokerCallerMessage(
        cryptoKey,
        parsedMethod.data,
        parsedEnvironment.data,
        parsedCaller.data,
        bucket + offset
      );
      if (constantTimeEqual(expected, presentedBytes)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Verifies one presented caller proof under any of `keys` (current first, then the previous
 * key during a rotation) in the current bucket or one bucket either side. Every malformed
 * input — key, method, environment, caller or proof — answers `false`, never a throw.
 */
export async function verifyBrokerCallerProof(
  keys: string | readonly string[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<boolean> {
  if (
    !BrokerMethodSchema.safeParse(method).success ||
    !StsEnvironmentSchema.safeParse(environment).success ||
    !WorkloadNameSchema.safeParse(caller).success ||
    !BrokerCallerProofSchema.safeParse(presented).success
  ) {
    return false;
  }
  const keyList = typeof keys === 'string' ? [keys] : keys;
  const validKeys = keyList.filter(key => BrokerCallerKeySchema.safeParse(key).success);
  if (validKeys.length === 0) return false;
  const cryptoKeys = await Promise.all(validKeys.map(importBrokerKey));
  return verifyBrokerCallerProofWithKeys(cryptoKeys, method, environment, caller, presented, nowMs);
}

/**
 * The caller-side proof settings one workload carries toward STS: its own broker HMAC key,
 * its workload name (the `props.caller` its binding declares) and the STS environment the
 * binding reaches.
 */
export type BrokerProofOptions = {
  key: string;
  caller: string;
  environment: StsEnvironment;
};

/** The one Worker secret a workload holds its broker caller key in. */
export const BROKER_CALLER_KEY_ENV = 'STS_BROKER_CALLER_HMAC_KEY';

/** The env slice `brokerProofFromEnv` reads. */
export type BrokerProofEnv = {
  STS_BROKER_CALLER_HMAC_KEY?: string;
};

/** Validates caller-side proof settings at client construction; throws without naming the key. */
export function validateBrokerProofOptions(options: BrokerProofOptions): BrokerProofOptions {
  if (!BrokerCallerKeySchema.safeParse(options.key).success) {
    throw new Error(`${BROKER_CALLER_KEY_ENV} is malformed`);
  }
  if (!WorkloadNameSchema.safeParse(options.caller).success) {
    throw new Error('broker proof caller is not a workload name');
  }
  if (!StsEnvironmentSchema.safeParse(options.environment).success) {
    throw new Error('broker proof environment is not an STS environment');
  }
  return options;
}

/**
 * The proof settings a workload's env carries, or `undefined` when no key is provisioned yet
 * (absent or empty: the pre-rollout state, calls carry no proof). A present-but-malformed key
 * throws at construction, so a mistyped secret is a loud deploy error, never a silent
 * unauthenticated call.
 */
export function brokerProofFromEnv(
  env: BrokerProofEnv,
  caller: string,
  environment: StsEnvironment
): BrokerProofOptions | undefined {
  const key = env.STS_BROKER_CALLER_HMAC_KEY;
  if (key === undefined || key === '') return undefined;
  return validateBrokerProofOptions({ key, caller, environment });
}

/** A fresh proof for one broker RPC under validated settings, or `undefined` when unprovisioned. */
export async function mintBrokerProof(
  options: BrokerProofOptions | undefined,
  method: BrokerMethod,
  nowMs: number = Date.now()
): Promise<string | undefined> {
  if (options === undefined) return undefined;
  return mintBrokerCallerProof(options.key, method, options.environment, options.caller, nowMs);
}
