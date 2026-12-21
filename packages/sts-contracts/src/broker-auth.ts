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
 * victim. Each broker RPC therefore carries a short-lived HMAC proof keyed by a per-workload
 * secret the caller holds as its own Worker secret and STS holds in its caller-key map:
 * `base64url(HMAC-SHA256(key, "v1\nSecretsBroker\n<method>\n<environment>\n<caller>\n` +
 * `<floor(nowMs/30000)>"))`. The proof binds the method, the STS environment and the caller
 * name, so a proof minted for one workload, method or environment never verifies for another,
 * and it lives at most three 30-second buckets.
 *
 * The proof travels as a trailing RPC argument, never inside a request body, so the strict
 * request schemas stay untouched. STS refuses every call without a valid proof.
 */

/** The `SecretsBroker` RPC methods a caller proof can bind. */
export const BROKER_METHODS = ['getBundle', 'mintTokens', 'secretCrudChallenge'] as const;
export const BrokerMethodSchema = z.enum(BROKER_METHODS);
export type BrokerMethod = z.infer<typeof BrokerMethodSchema>;

type Version = 'v1' | 'v2';

// v1 has two zero pad bits; v2 carries a full 48-byte tag after its prefix.
export const BrokerCallerProofSchema = z
  .string()
  .regex(/^(?:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]|v2\.[A-Za-z0-9_-]{64})$/);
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
  version: Version,
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  bucket: number
): string {
  return `${version}\nSecretsBroker\n${method}\n${environment}\n${caller}\n${bucket}`;
}

/**
 * Imported HMAC keys, keyed by the SHA-256 digest of the secret text — never by the raw
 * plaintext secret. Sized for all active production workloads across both current and previous
 * rotation slots; the least-recently-used entry is evicted past the cap, and a rejected import
 * evicts itself so a later call retries instead of reusing the failure.
 */
const MAX_IMPORTED_KEYS = 128;
const importedKeys = new Map<string, Promise<CryptoKey>>();

async function importBrokerKey(key: string, version: Version): Promise<CryptoKey> {
  const keyBytes = TEXT_ENCODER.encode(key);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', keyBytes));
  const cacheKey = `${version}:${bytesToBase64url(digest)}`;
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
  imported = importSigningKey(keyBytes, version);
  importedKeys.set(cacheKey, imported);
  void imported.catch(() => {
    if (importedKeys.get(cacheKey) === imported) importedKeys.delete(cacheKey);
  });
  return imported;
}

function importSigningKey(bytes: Uint8Array, version: Version): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new Uint8Array(bytes),
    { name: 'HMAC', hash: version === 'v2' ? 'SHA-384' : 'SHA-256' },
    false,
    ['sign']
  );
}

export type BrokerCallerSigningKeys = Readonly<Record<Version, CryptoKey>>;

/** STS retains only non-extractable handles for each configured secret. */
export async function importBrokerCallerKey(key: string): Promise<BrokerCallerSigningKeys> {
  const bytes = TEXT_ENCODER.encode(BrokerCallerKeySchema.parse(key));
  const [v1, v2] = await Promise.all([
    importSigningKey(bytes, 'v1'),
    importSigningKey(bytes, 'v2'),
  ]);
  return { v1, v2 };
}

async function signBrokerCallerMessage(
  version: Version,
  cryptoKey: CryptoKey,
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  bucket: number
): Promise<Uint8Array> {
  const mac = await crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    TEXT_ENCODER.encode(brokerCallerMessage(version, method, environment, caller, bucket))
  );
  return new Uint8Array(mac);
}

/**
 * The caller proof one broker RPC carries. A malformed key, method, environment or caller
 * throws: minting nothing would let the call run unauthenticated exactly when the operator
 * believes it is authenticated.
 */
// Step 2 writer flip: emit v2. (HMAC-SHA-384); verifiers still accept legacy v1 during drain.
export const mintBrokerCallerProof = mint.bind(null, 'v2');
export const mintBrokerCallerProofV2 = mint.bind(null, 'v2');

async function mint(
  version: Version,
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
  const cryptoKey = await importBrokerKey(parsedKey, version);
  const tag = bytesToBase64url(
    await signBrokerCallerMessage(
      version,
      cryptoKey,
      parsedMethod,
      parsedEnvironment,
      parsedCaller,
      bucket
    )
  );
  return version === 'v2' ? `v2.${tag}` : tag;
}

/** Which configured key verified a presented proof: index 0 is current, index 1 is previous. */
export type BrokerCallerKeySlot = 'current' | 'previous';

type ImportedBrokerCallerKey = { key: CryptoKey; slot: BrokerCallerKeySlot };

async function matchImportedBrokerCallerProof(
  keys: readonly ImportedBrokerCallerKey[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  version: Version,
  presented: string,
  nowMs: number
): Promise<BrokerCallerKeySlot | null> {
  if (keys.length === 0) return null;
  const parsedMethod = BrokerMethodSchema.safeParse(method);
  const parsedEnvironment = StsEnvironmentSchema.safeParse(environment);
  const parsedCaller = WorkloadNameSchema.safeParse(caller);
  if (!parsedMethod.success || !parsedEnvironment.success || !parsedCaller.success) return null;
  const presentedBytes = base64urlToBytes(version === 'v2' ? presented.slice(3) : presented);
  const bucket = Math.floor(nowMs / BROKER_CALLER_BUCKET_MS);
  for (const { key, slot } of keys) {
    for (const offset of [0, -1, 1]) {
      const expected = await signBrokerCallerMessage(
        version,
        key,
        parsedMethod.data,
        parsedEnvironment.data,
        parsedCaller.data,
        bucket + offset
      );
      if (constantTimeEqual(expected, presentedBytes)) {
        return slot;
      }
    }
  }
  return null;
}

/**
 * Verifies one presented caller proof against pre-imported non-extractable HMAC keys (current
 * first, then the previous key during a rotation) in the current bucket or one bucket either
 * side, answering the slot that matched or `null`. Every malformed input answers `null`,
 * never a throw.
 */
export async function matchBrokerCallerProofWithKeys(
  keys: readonly BrokerCallerSigningKeys[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<BrokerCallerKeySlot | null> {
  const proof = BrokerCallerProofSchema.safeParse(presented);
  if (!proof.success) return null;
  const version = proof.data.startsWith('v2.') ? 'v2' : 'v1';
  return matchImportedBrokerCallerProof(
    keys.map((key, index) => ({
      key: key[version],
      slot: index === 0 ? ('current' as const) : ('previous' as const),
    })),
    method,
    environment,
    caller,
    version,
    proof.data,
    nowMs
  );
}

/**
 * Whether one presented caller proof verifies under any of `keys`; see
 * `matchBrokerCallerProofWithKeys`.
 */
export async function verifyBrokerCallerProofWithKeys(
  keys: readonly BrokerCallerSigningKeys[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<boolean> {
  return (
    (await matchBrokerCallerProofWithKeys(keys, method, environment, caller, presented, nowMs)) !==
    null
  );
}

/**
 * Verifies one presented caller proof under any of `keys` (current first, then the previous
 * key during a rotation) in the current bucket or one bucket either side, answering the slot
 * that matched or `null`. Every malformed input — key, method, environment, caller or proof —
 * answers `null`, never a throw.
 */
export async function matchBrokerCallerProof(
  keys: string | readonly string[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<BrokerCallerKeySlot | null> {
  const proof = BrokerCallerProofSchema.safeParse(presented);
  if (
    !BrokerMethodSchema.safeParse(method).success ||
    !StsEnvironmentSchema.safeParse(environment).success ||
    !WorkloadNameSchema.safeParse(caller).success ||
    !proof.success
  ) {
    return null;
  }
  const version = proof.data.startsWith('v2.') ? 'v2' : 'v1';
  const keyList = typeof keys === 'string' ? [keys] : keys;
  const validKeys = keyList
    .map((key, index) => ({
      key,
      slot: index === 0 ? ('current' as const) : ('previous' as const),
    }))
    .filter(entry => BrokerCallerKeySchema.safeParse(entry.key).success);
  if (validKeys.length === 0) return null;
  const imported = await Promise.all(
    validKeys.map(async ({ key, slot }) => ({
      key: await importBrokerKey(key, version),
      slot,
    }))
  );
  return matchImportedBrokerCallerProof(
    imported,
    method,
    environment,
    caller,
    version,
    proof.data,
    nowMs
  );
}

/** Whether one presented caller proof verifies under any of `keys`; see `matchBrokerCallerProof`. */
export async function verifyBrokerCallerProof(
  keys: string | readonly string[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now()
): Promise<boolean> {
  return (
    (await matchBrokerCallerProof(keys, method, environment, caller, presented, nowMs)) !== null
  );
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
 * The proof settings a workload's env carries. A missing, empty or malformed key throws, so an
 * unprovisioned or mistyped secret is a loud deploy error, never an unauthenticated call.
 */
export function brokerProofFromEnv(
  env: BrokerProofEnv,
  caller: string,
  environment: StsEnvironment
): BrokerProofOptions {
  const key = env.STS_BROKER_CALLER_HMAC_KEY;
  if (key === undefined || key === '') throw new Error(`${BROKER_CALLER_KEY_ENV} is missing`);
  return validateBrokerProofOptions({ key, caller, environment });
}

/** A fresh proof for one broker RPC under validated settings. */
export async function mintBrokerProof(
  options: BrokerProofOptions,
  method: BrokerMethod,
  nowMs: number = Date.now()
): Promise<string> {
  return mintBrokerCallerProof(options.key, method, options.environment, options.caller, nowMs);
}
