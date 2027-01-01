import type { Env } from './env';
import { readDoRpcHmacSecrets, type DoRpcHmacSecrets } from './upstream';

/**
 * HMAC-SHA256 caller authentication for this Worker's Durable Object RPC surface.
 *
 * Token: `base64url(HMAC-SHA256(keyBytes, "v1\n<Class>\n<method>\n<objectIdentity>\n<bucket>"))`
 * where `bucket = floor(nowMs / 30000)`. The previous and next buckets are accepted (±30s skew).
 *
 * Only development can call without a token when no key is provisioned.
 * - A presented token is NEVER accepted unverified: while no key resolves it is `unavailable`,
 *   and a malformed token or a token that fails verification is `refused` before any mutation.
 * - A present-but-malformed key, a secret-bundle transport failure, or a bundle read slower
 *   than `KEYS_READ_TIMEOUT_MS` is `unavailable` (retryable), never a silent accept.
 */
export type DoRpcAuthResult =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'secret_missing' }
  | { mode: 'refused' }
  | { mode: 'unavailable' };

export type DoRpcClassName = 'TokenLedgerDO' | 'AuditDO';

type DoRpcAuthLogReason =
  | 'key_malformed'
  | 'secret_missing'
  | 'secret_missing_presented'
  | 'absent_enforced'
  | 'do_rpc_keys_read_timeout'
  | 'unavailable';

class DoRpcKeysReadTimeoutError extends Error {
  constructor() {
    super('do_rpc_keys_read_timeout');
    this.name = 'DoRpcKeysReadTimeoutError';
  }
}

function doRpcAuthFailureReason(error: unknown): DoRpcAuthLogReason {
  return error instanceof DoRpcKeysReadTimeoutError ? 'do_rpc_keys_read_timeout' : 'unavailable';
}

const BUCKET_MS = 30_000;
// Bounds the STS bundle read so a cold/slow STS never stalls ledger admission for seconds or
// pushes a signed token past its ±1 bucket window (mirrors the UTS key-read bound).
const KEYS_READ_TIMEOUT_MS = 500;
const AUTH_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const ENCODER = new TextEncoder();

const DIRECT_SECRETS_TTL_MS = 60_000;
const KEY_CACHE_MAX_ENTRIES = 4;
const KEY_CACHE_TTL_MS = 5 * 60_000;
const SIGNATURE_CACHE_MAX_ENTRIES = 512;
const SIGNATURE_CACHE_TTL_MS = 5 * 60_000;

type DirectSecretsEntry = {
  currentInput: string | undefined;
  previousInput: string | undefined;
  secrets: DoRpcHmacSecrets;
  expiresAt: number;
};

// Single-entry cache of the validated direct Worker secrets. It is replaced or cleared whenever
// the direct inputs change, expires on a bounded wall-clock TTL, and is invalidated explicitly.
let directSecretsCache: DirectSecretsEntry | undefined;

type KeyCacheEntry = {
  keyId: number;
  promise: Promise<CryptoKey>;
  expiresAt: number;
};

// Monotonic id so retired keys can never alias a newly imported key's cached signatures.
let nextKeyId = 1;

// Keyed by the active secret pair's plaintext only while that pair is live: bounded in entry
// count and TTL, and retired keys are evicted immediately on rotation/clear/invalidation.
const keyCache = new Map<string, KeyCacheEntry>();

type SignatureCacheEntry = {
  keyId: number;
  bytes: Uint8Array;
  expiresAt: number;
};

// Deterministic per-bucket HMAC signatures indexed by the monotonic key id; bounded and TTL'd.
const signatureCache = new Map<string, SignatureCacheEntry>();

// Last (current, previous) pair synced into the caches above. When the pair is unchanged and no
// non-active key was inserted since, syncActiveSecrets is an O(1) no-op on the hot path.
let activeSecretsSynced = false;
let activeCurrentSecret: string | undefined;
let activePreviousSecret: string | undefined;

function deleteSignaturesForKey(keyId: number): void {
  for (const [cacheKey, entry] of signatureCache) {
    if (entry.keyId === keyId) signatureCache.delete(cacheKey);
  }
}

function evictKey(secret: string): void {
  const entry = keyCache.get(secret);
  if (entry === undefined) return;
  keyCache.delete(secret);
  deleteSignaturesForKey(entry.keyId);
}

function pruneKeyCache(now: number): void {
  for (const [secret, entry] of keyCache) {
    if (entry.expiresAt <= now) evictKey(secret);
  }
}

function pruneSignatureCache(now: number): void {
  for (const [cacheKey, entry] of signatureCache) {
    if (entry.expiresAt <= now) signatureCache.delete(cacheKey);
  }
}

function setSignatureCache(cacheKey: string, keyId: number, bytes: Uint8Array, now: number): void {
  pruneSignatureCache(now);
  if (signatureCache.size >= SIGNATURE_CACHE_MAX_ENTRIES) {
    const oldest = signatureCache.keys().next().value;
    if (oldest !== undefined) signatureCache.delete(oldest);
  }
  signatureCache.set(cacheKey, { keyId, bytes, expiresAt: now + SIGNATURE_CACHE_TTL_MS });
}

function getKeyEntry(secret: string, now: number): KeyCacheEntry {
  pruneKeyCache(now);
  const cached = keyCache.get(secret);
  if (cached !== undefined) return cached;
  if (keyCache.size >= KEY_CACHE_MAX_ENTRIES) {
    const oldest = keyCache.keys().next().value;
    if (oldest !== undefined) evictKey(oldest);
  }
  const keyId = nextKeyId;
  nextKeyId += 1;
  const promise = crypto.subtle.importKey(
    'raw',
    ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const entry: KeyCacheEntry = { keyId, promise, expiresAt: now + KEY_CACHE_TTL_MS };
  keyCache.set(secret, entry);
  if (secret !== activeCurrentSecret && secret !== activePreviousSecret) {
    activeSecretsSynced = false;
  }
  void promise.catch(() => {
    if (keyCache.get(secret) === entry) evictKey(secret);
  });
  return entry;
}

function syncActiveSecrets(secrets: DoRpcHmacSecrets): void {
  const { current, previous } = secrets;
  if (activeSecretsSynced && current === activeCurrentSecret && previous === activePreviousSecret) {
    return;
  }
  for (const secret of keyCache.keys()) {
    if (secret !== current && secret !== previous) evictKey(secret);
  }
  if (signatureCache.size > 0) {
    const activeKeyIds = new Set<number>();
    for (const entry of keyCache.values()) activeKeyIds.add(entry.keyId);
    for (const [cacheKey, entry] of signatureCache) {
      if (!activeKeyIds.has(entry.keyId)) signatureCache.delete(cacheKey);
    }
  }
  activeSecretsSynced = true;
  activeCurrentSecret = current;
  activePreviousSecret = previous;
}

/** Drops every cached validated secret, imported key, and bucket signature in this isolate. */
export function invalidateDoRpcAuthCaches(): void {
  activeSecretsSynced = false;
  activeCurrentSecret = undefined;
  activePreviousSecret = undefined;
  directSecretsCache = undefined;
  for (const secret of keyCache.keys()) evictKey(secret);
  signatureCache.clear();
}

async function readSecretsBounded(env: Env): Promise<DoRpcHmacSecrets> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new DoRpcKeysReadTimeoutError()),
    KEYS_READ_TIMEOUT_MS
  );
  try {
    return await Promise.race([readDoRpcHmacSecrets(env), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveSecrets(env: Env): Promise<DoRpcHmacSecrets> {
  const currentInput = env.IRP_DO_RPC_HMAC_KEY;
  const previousInput = env.IRP_DO_RPC_HMAC_KEY_PREVIOUS;
  const now = Date.now();
  if (
    directSecretsCache !== undefined &&
    directSecretsCache.expiresAt > now &&
    directSecretsCache.currentInput === currentInput &&
    directSecretsCache.previousInput === previousInput
  ) {
    return directSecretsCache.secrets;
  }
  const secrets = await readSecretsBounded(env);
  if (currentInput !== undefined && currentInput !== '' && secrets.current === currentInput) {
    directSecretsCache = {
      currentInput,
      previousInput,
      secrets,
      expiresAt: Date.now() + DIRECT_SECRETS_TTL_MS,
    };
  } else if (
    directSecretsCache !== undefined &&
    (directSecretsCache.currentInput !== currentInput ||
      directSecretsCache.previousInput !== previousInput)
  ) {
    directSecretsCache = undefined;
  }
  return secrets;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value.replaceAll('-', '+').replaceAll('_', '/').padEnd(44, '=');
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function authMessage(
  className: DoRpcClassName,
  method: string,
  objectIdentity: string,
  bucket: number
): Uint8Array {
  return ENCODER.encode(`v1\n${className}\n${method}\n${objectIdentity}\n${bucket}`);
}

async function signBucket(
  secret: string,
  className: DoRpcClassName,
  method: string,
  objectIdentity: string,
  bucket: number
): Promise<Uint8Array> {
  const now = Date.now();
  const keyEntry = getKeyEntry(secret, now);
  const cacheKey = `${keyEntry.keyId}\n${className}\n${method}\n${objectIdentity}\n${bucket}`;
  const cached = signatureCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > now && cached.keyId === keyEntry.keyId) {
    signatureCache.delete(cacheKey);
    signatureCache.set(cacheKey, cached);
    return cached.bytes;
  }
  const key = await keyEntry.promise;
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    authMessage(className, method, objectIdentity, bucket)
  );
  const bytes = new Uint8Array(signature);
  if (keyCache.get(secret)?.keyId === keyEntry.keyId) {
    setSignatureCache(cacheKey, keyEntry.keyId, bytes, Date.now());
  }
  return bytes;
}

/** Creates a caller-auth token for one DO RPC method on one object, for the current bucket. */
export async function createDoRpcAuthToken(
  secret: string,
  className: DoRpcClassName,
  method: string,
  objectIdentity: string,
  nowMs: number = Date.now()
): Promise<string> {
  const bucket = Math.floor(nowMs / BUCKET_MS);
  return toBase64Url(await signBucket(secret, className, method, objectIdentity, bucket));
}

// Legacy/unavailable warns are sampled (1 in 100 per isolate) so a rollout or an STS outage
// cannot flood logs on the hot path; refusals always log. Never logs secret or token material.
let sampledWarnCount = 0;
function logSampled(fields: Record<string, string>): void {
  sampledWarnCount += 1;
  if (sampledWarnCount % 100 !== 1) return;
  console.warn(JSON.stringify({ sampled: true, ...fields }));
}

function logAuth(
  mode: 'legacy' | 'refused' | 'unavailable' | 'sign_failed',
  className: DoRpcClassName,
  method: string,
  reason?: DoRpcAuthLogReason
): void {
  const fields = {
    event: 'irp.do_rpc.auth',
    mode,
    ...(reason === undefined ? {} : { reason }),
    doClass: className,
    method,
  };
  if (mode === 'refused') console.warn(JSON.stringify(fields));
  else logSampled(fields);
}

/**
 * Signs one DO RPC call from this Worker's provisioned key (previous-only provisioning signs
 * with the previous key, which the verifier accepts during rotation). Fails closed: returns
 * `undefined` (and logs `sign_failed` with reason `key_malformed`) whenever any provisioned
 * HMAC key is malformed (`secrets.invalid` is non-empty), even if another key (`current` or
 * `previous`) is valid. Returns `undefined` when no usable key resolves. Only a keyless
 * development DO accepts unsigned calls.
 */
export async function signDoRpcCall(
  env: Env,
  className: DoRpcClassName,
  method: string,
  objectIdentity: string,
  nowMs?: number
): Promise<string | undefined> {
  try {
    const secrets = await resolveSecrets(env);
    syncActiveSecrets(secrets);
    if (secrets.invalid !== undefined && secrets.invalid.length > 0) {
      logAuth('sign_failed', className, method, 'key_malformed');
      return undefined;
    }
    const secret = secrets.current ?? secrets.previous;
    if (secret === undefined) {
      logAuth('sign_failed', className, method, 'secret_missing');
      return undefined;
    }
    return await createDoRpcAuthToken(secret, className, method, objectIdentity, nowMs);
  } catch (error) {
    logAuth('sign_failed', className, method, doRpcAuthFailureReason(error));
    return undefined;
  }
}

/** Verifies one presented (or absent) DO RPC caller-auth token. Never logs the secret or token. */
export async function verifyDoRpcAuth(
  env: Env,
  input: {
    className: DoRpcClassName;
    method: string;
    objectIdentity: string;
    auth?: string;
    nowMs?: number;
  }
): Promise<DoRpcAuthResult> {
  const { className, method, objectIdentity, auth } = input;
  let secrets: DoRpcHmacSecrets;
  try {
    secrets = await resolveSecrets(env);
  } catch (error) {
    logAuth('unavailable', className, method, doRpcAuthFailureReason(error));
    return { mode: 'unavailable' };
  }
  syncActiveSecrets(secrets);
  if (secrets.invalid !== undefined && secrets.invalid.length > 0) {
    logAuth('unavailable', className, method, 'key_malformed');
    return { mode: 'unavailable' };
  }
  const keys = [secrets.current, secrets.previous].filter(
    (value): value is string => value !== undefined
  );
  if (auth === undefined) {
    if (keys.length === 0) {
      if (env.ENVIRONMENT === 'development') {
        logAuth('legacy', className, method, 'secret_missing');
        return { mode: 'legacy', reason: 'secret_missing' };
      }
      logAuth('unavailable', className, method, 'secret_missing');
      return { mode: 'unavailable' };
    }
    logAuth('refused', className, method, 'absent_enforced');
    return { mode: 'refused' };
  }
  if (!AUTH_TOKEN_RE.test(auth)) {
    logAuth('refused', className, method);
    return { mode: 'refused' };
  }
  const presentedBytes = fromBase64Url(auth);
  if (presentedBytes === null || presentedBytes.byteLength !== 32) {
    logAuth('refused', className, method);
    return { mode: 'refused' };
  }
  if (keys.length === 0) {
    // A presented token must never be accepted unverified when no key resolves.
    logAuth('unavailable', className, method, 'secret_missing_presented');
    return { mode: 'unavailable' };
  }
  const bucket = Math.floor((input.nowMs ?? Date.now()) / BUCKET_MS);
  try {
    for (const secret of keys) {
      for (const candidate of [bucket, bucket - 1, bucket + 1]) {
        const expected = await signBucket(secret, className, method, objectIdentity, candidate);
        if (
          expected.byteLength === presentedBytes.byteLength &&
          crypto.subtle.timingSafeEqual(expected, presentedBytes)
        ) {
          return { mode: 'verified' };
        }
      }
    }
  } catch (error) {
    logAuth('unavailable', className, method, doRpcAuthFailureReason(error));
    return { mode: 'unavailable' };
  }
  logAuth('refused', className, method);
  return { mode: 'refused' };
}
