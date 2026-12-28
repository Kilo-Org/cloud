import { z } from 'zod';
import { StsEnvironmentSchema, WorkloadNameSchema, type StsEnvironment } from './bundle';

// Uses Cloudflare Workers' `crypto.subtle.timingSafeEqual` when present, falling back to a
// constant-time XOR loop in standard WebCrypto / Node runtimes (typed structurally only, never
// via the global `SubtleCrypto` name, which is a value — not a type — under `@types/node`).
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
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
 * `v2.base64url(HMAC-SHA384(key, "v2\nSecretsBroker\n<method>\n<environment>\n<caller>\n` +
 * `<floor(nowMs/30000)>"))`. The proof binds the method, the STS environment and the caller
 * name, so a proof minted for one workload, method or environment never verifies for another,
 * and it lives at most three 30-second buckets.
 *
 * v3 proofs also bind the RPC arguments: the message starts with `v3` and ends with
 * `\n<base64url(SHA-256(canonical arguments))>`. STS verifies both versions; callers keep minting
 * v2 until every STS instance verifies v3, and only then can v2 be refused.
 *
 * The proof travels as a trailing RPC argument, never inside a request body, so the strict
 * request schemas stay untouched. STS refuses every call without a valid proof.
 */

/** The `SecretsBroker` RPC methods a caller proof can bind. */
export const BROKER_METHODS = ['getBundle', 'mintTokens', 'secretCrudChallenge'] as const;
export const BrokerMethodSchema = z.enum(BROKER_METHODS);
export type BrokerMethod = z.infer<typeof BrokerMethodSchema>;

// v2 and v3 carry a full 48-byte HMAC-SHA-384 tag after their prefix.
export const BrokerCallerProofSchema = z.string().regex(/^v[23]\.[A-Za-z0-9_-]{64}$/);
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

const MAX_CANONICAL_DEPTH = 16;
const MAX_CANONICAL_NODES = 1024;
const MAX_CANONICAL_CHARS = 16 * 1024;

type CanonicalState = {
  remainingNodes: number;
  remainingChars: number;
  ancestors: Set<object>;
  parts: string[];
};

function consumeCanonicalNode(state: CanonicalState): void {
  if (state.remainingNodes <= 0) throw new RangeError('broker RPC argument is too large');
  state.remainingNodes -= 1;
}

function reserveCanonicalChars(state: CanonicalState, count: number): void {
  if (count > state.remainingChars) throw new RangeError('broker RPC argument is too large');
  state.remainingChars -= count;
}

function releaseCanonicalChars(state: CanonicalState, count: number): void {
  state.remainingChars += count;
}

function emitCanonical(state: CanonicalState, fragment: string): void {
  reserveCanonicalChars(state, fragment.length);
  state.parts.push(fragment);
}

function encodeCanonicalValue(value: unknown, depth: number, state: CanonicalState): void {
  consumeCanonicalNode(state);
  if (value === undefined) {
    emitCanonical(state, 'undefined');
    return;
  }
  if (typeof value === 'string') {
    if (value.length + 2 > state.remainingChars) {
      throw new RangeError('broker RPC argument is too large');
    }
    emitCanonical(state, JSON.stringify(value));
    return;
  }
  if (value === null || typeof value === 'boolean') {
    emitCanonical(state, JSON.stringify(value));
    return;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    emitCanonical(state, JSON.stringify(value));
    return;
  }
  if (Array.isArray(value)) {
    if (state.ancestors.has(value)) throw new TypeError('broker RPC argument is cyclic');
    if (depth >= MAX_CANONICAL_DEPTH) throw new RangeError('broker RPC argument is too deep');
    if (value.length > state.remainingNodes) {
      throw new RangeError('broker RPC argument is too large');
    }
    state.ancestors.add(value);
    try {
      emitCanonical(state, '[');
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) emitCanonical(state, ',');
        encodeCanonicalValue(value[index], depth + 1, state);
      }
      emitCanonical(state, ']');
    } finally {
      state.ancestors.delete(value);
    }
    return;
  }
  if (typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const objectValue = value as Record<string, unknown>;
      if (state.ancestors.has(value)) throw new TypeError('broker RPC argument is cyclic');
      if (depth >= MAX_CANONICAL_DEPTH) throw new RangeError('broker RPC argument is too deep');
      state.ancestors.add(value);
      try {
        const entries: Array<[string, unknown]> = [];
        for (const key in objectValue) {
          if (!Object.hasOwn(objectValue, key)) continue;
          consumeCanonicalNode(state);
          reserveCanonicalChars(state, key.length + 2);
          const member = objectValue[key];
          if (member === undefined) continue;
          entries.push([key, member]);
        }
        entries.sort(([left], [right]) => (left < right ? -1 : 1));
        emitCanonical(state, '{');
        for (let index = 0; index < entries.length; index += 1) {
          const entry = entries[index];
          if (entry === undefined) continue;
          const [key, member] = entry;
          if (index > 0) emitCanonical(state, ',');
          // The collection pass reserved a minimum for every own key so oversized undefined-key
          // objects fail early; defined keys now pay their actual emitted length instead.
          releaseCanonicalChars(state, key.length + 2);
          const encodedKey = JSON.stringify(key);
          emitCanonical(state, `${encodedKey}:`);
          encodeCanonicalValue(member, depth + 1, state);
        }
        emitCanonical(state, '}');
      } finally {
        state.ancestors.delete(value);
      }
      return;
    }
  }
  throw new TypeError('a broker RPC argument is not plain data');
}

/** Key-order-independent text of plain RPC data; an undefined member equals an absent one. */
function canonicalArgument(value: unknown): string {
  const state: CanonicalState = {
    remainingNodes: MAX_CANONICAL_NODES,
    remainingChars: MAX_CANONICAL_CHARS,
    ancestors: new Set<object>(),
    parts: [],
  };
  encodeCanonicalValue(value, 0, state);
  return state.parts.join('');
}

async function brokerArgumentsDigest(args: readonly unknown[]): Promise<string> {
  const text = TEXT_ENCODER.encode(canonicalArgument(args));
  return bytesToBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', text)));
}

function brokerCallerMessage(
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  bucket: number,
  argumentsDigest: string | undefined
): string {
  const bound = `SecretsBroker\n${method}\n${environment}\n${caller}\n${bucket}`;
  return argumentsDigest === undefined ? `v2\n${bound}` : `v3\n${bound}\n${argumentsDigest}`;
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
  const cacheKey = `v2:${bytesToBase64url(digest)}`;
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
  imported = importSigningKey(keyBytes);
  importedKeys.set(cacheKey, imported);
  void imported.catch(() => {
    if (importedKeys.get(cacheKey) === imported) importedKeys.delete(cacheKey);
  });
  return imported;
}

function importSigningKey(bytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new Uint8Array(bytes),
    { name: 'HMAC', hash: 'SHA-384' },
    false,
    ['sign']
  );
}

export type BrokerCallerSigningKeys = Readonly<{ v2: CryptoKey }>;

/** STS retains only non-extractable handles for each configured secret. */
export async function importBrokerCallerKey(key: string): Promise<BrokerCallerSigningKeys> {
  const bytes = TEXT_ENCODER.encode(BrokerCallerKeySchema.parse(key));
  return { v2: await importSigningKey(bytes) };
}

async function signBrokerCallerMessage(
  cryptoKey: CryptoKey,
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  bucket: number,
  argumentsDigest: string | undefined
): Promise<Uint8Array> {
  const mac = await crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    TEXT_ENCODER.encode(brokerCallerMessage(method, environment, caller, bucket, argumentsDigest))
  );
  return new Uint8Array(mac);
}

/**
 * The caller proof one broker RPC carries. A malformed key, method, environment or caller
 * throws: minting nothing would let the call run unauthenticated exactly when the operator
 * believes it is authenticated. With `args`, the RPC arguments before the proof, it is a v3 proof
 * bound to them; without, a v2 proof.
 */
export async function mintBrokerCallerProof(
  key: string,
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  nowMs: number = Date.now(),
  args?: readonly unknown[]
): Promise<string> {
  const parsedKey = BrokerCallerKeySchema.parse(key);
  const parsedMethod = BrokerMethodSchema.parse(method);
  const parsedEnvironment = StsEnvironmentSchema.parse(environment);
  const parsedCaller = WorkloadNameSchema.parse(caller);
  const bucket = Math.floor(nowMs / BROKER_CALLER_BUCKET_MS);
  const argumentsDigest = args === undefined ? undefined : await brokerArgumentsDigest(args);
  const cryptoKey = await importBrokerKey(parsedKey);
  const tag = bytesToBase64url(
    await signBrokerCallerMessage(
      cryptoKey,
      parsedMethod,
      parsedEnvironment,
      parsedCaller,
      bucket,
      argumentsDigest
    )
  );
  return `${argumentsDigest === undefined ? 'v2' : 'v3'}.${tag}`;
}

/** Which configured key verified a presented proof: index 0 is current, index 1 is previous. */
export type BrokerCallerKeySlot = 'current' | 'previous';

type ImportedBrokerCallerKey = { key: CryptoKey; slot: BrokerCallerKeySlot };

async function matchImportedBrokerCallerProof(
  keys: readonly ImportedBrokerCallerKey[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: string,
  nowMs: number,
  args: readonly unknown[] | undefined
): Promise<BrokerCallerKeySlot | null> {
  if (keys.length === 0) return null;
  const parsedMethod = BrokerMethodSchema.safeParse(method);
  const parsedEnvironment = StsEnvironmentSchema.safeParse(environment);
  const parsedCaller = WorkloadNameSchema.safeParse(caller);
  if (!parsedMethod.success || !parsedEnvironment.success || !parsedCaller.success) return null;
  let argumentsDigest: string | undefined;
  if (presented.startsWith('v3.')) {
    if (args === undefined) return null;
    try {
      argumentsDigest = await brokerArgumentsDigest(args);
    } catch {
      // Arguments with no canonical form cannot match any proof.
      return null;
    }
  }
  const presentedBytes = base64urlToBytes(presented.slice(3));
  const bucket = Math.floor(nowMs / BROKER_CALLER_BUCKET_MS);
  for (const { key, slot } of keys) {
    for (const offset of [0, -1, 1]) {
      const expected = await signBrokerCallerMessage(
        key,
        parsedMethod.data,
        parsedEnvironment.data,
        parsedCaller.data,
        bucket + offset,
        argumentsDigest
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
 * never a throw. `args` are the received RPC arguments before the proof; a v3 proof verifies only
 * against them.
 */
export async function matchBrokerCallerProofWithKeys(
  keys: readonly BrokerCallerSigningKeys[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now(),
  args?: readonly unknown[]
): Promise<BrokerCallerKeySlot | null> {
  const proof = BrokerCallerProofSchema.safeParse(presented);
  if (!proof.success) return null;
  return matchImportedBrokerCallerProof(
    keys.map((key, index) => ({
      key: key.v2,
      slot: index === 0 ? ('current' as const) : ('previous' as const),
    })),
    method,
    environment,
    caller,
    proof.data,
    nowMs,
    args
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
  nowMs: number = Date.now(),
  args?: readonly unknown[]
): Promise<boolean> {
  const slot = await matchBrokerCallerProofWithKeys(
    keys,
    method,
    environment,
    caller,
    presented,
    nowMs,
    args
  );
  return slot !== null;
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
  nowMs: number = Date.now(),
  args?: readonly unknown[]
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
      key: await importBrokerKey(key),
      slot,
    }))
  );
  return matchImportedBrokerCallerProof(
    imported,
    method,
    environment,
    caller,
    proof.data,
    nowMs,
    args
  );
}

/** Whether one presented caller proof verifies under any of `keys`; see `matchBrokerCallerProof`. */
export async function verifyBrokerCallerProof(
  keys: string | readonly string[],
  method: BrokerMethod,
  environment: StsEnvironment,
  caller: string,
  presented: unknown,
  nowMs: number = Date.now(),
  args?: readonly unknown[]
): Promise<boolean> {
  return (
    (await matchBrokerCallerProof(keys, method, environment, caller, presented, nowMs, args)) !==
    null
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

export const BROKER_PROOF_CONFIG_ERROR_CODES = [
  'BROKER_PROOF_KEY_MISSING',
  'BROKER_PROOF_KEY_MALFORMED',
  'BROKER_PROOF_CALLER_INVALID',
  'BROKER_PROOF_ENVIRONMENT_INVALID',
] as const;
export type BrokerProofConfigErrorCode = (typeof BROKER_PROOF_CONFIG_ERROR_CODES)[number];

export const BROKER_PROOF_CONFIG_ERROR_MESSAGES: Readonly<
  Record<BrokerProofConfigErrorCode, string>
> = {
  BROKER_PROOF_KEY_MISSING: `${BROKER_CALLER_KEY_ENV} is missing`,
  BROKER_PROOF_KEY_MALFORMED: `${BROKER_CALLER_KEY_ENV} is malformed`,
  BROKER_PROOF_CALLER_INVALID: 'broker proof caller is not a workload name',
  BROKER_PROOF_ENVIRONMENT_INVALID: 'broker proof environment is not an STS environment',
};

const BROKER_PROOF_CONFIG_ERROR_BRAND = Symbol.for('kilocode.sts.BrokerProofConfigError');

export class BrokerProofConfigError extends Error {
  readonly [BROKER_PROOF_CONFIG_ERROR_BRAND] = true;
  readonly code: BrokerProofConfigErrorCode;

  constructor(code: BrokerProofConfigErrorCode) {
    super(BROKER_PROOF_CONFIG_ERROR_MESSAGES[code]);
    this.name = 'BrokerProofConfigError';
    this.code = code;
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && BROKER_PROOF_CONFIG_ERROR_BRAND in value;
  }
}

/** Validates caller-side proof settings at client construction; throws without naming the key. */
export function validateBrokerProofOptions(options: BrokerProofOptions): BrokerProofOptions {
  if (!BrokerCallerKeySchema.safeParse(options.key).success) {
    throw new BrokerProofConfigError('BROKER_PROOF_KEY_MALFORMED');
  }
  if (!WorkloadNameSchema.safeParse(options.caller).success) {
    throw new BrokerProofConfigError('BROKER_PROOF_CALLER_INVALID');
  }
  if (!StsEnvironmentSchema.safeParse(options.environment).success) {
    throw new BrokerProofConfigError('BROKER_PROOF_ENVIRONMENT_INVALID');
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
  if (key === undefined || key === '') throw new BrokerProofConfigError('BROKER_PROOF_KEY_MISSING');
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
