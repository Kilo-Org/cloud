import { z } from 'zod';
import type { Env } from './env';
import { readDoRpcHmacSecrets, type DoRpcHmacSecrets } from './upstream';

/**
 * HMAC-SHA256 caller authentication for this Worker's Durable Object RPC surface.
 *
 * Token: `base64url(HMAC-SHA256(keyBytes, "v1\n<Class>\n<method>\n<objectIdentity>\n<bucket>"))`
 * where `bucket = floor(nowMs / 30000)`. The previous and next buckets are accepted (±30s skew).
 *
 * Rollout modes (`IRP_DO_RPC_AUTH_MODE`, default `dual-accept` for zero-downtime secret
 * provisioning; flip the var to `enforce` once keys are provisioned, no code change needed):
 * - `dual-accept`: an absent token is accepted (`legacy/absent`), and an absent token while no
 *   key is provisioned is accepted (`legacy/secret_missing`): un-updated callers keep working.
 * - `enforce`: an absent token is refused whenever a key is provisioned.
 * In every mode:
 * - A presented token is NEVER accepted unverified: while no key resolves it is `unavailable`,
 *   and a malformed token or a token that fails verification is `refused` before any mutation.
 * - A present-but-malformed key, a secret-bundle transport failure, or a bundle read slower
 *   than `KEYS_READ_TIMEOUT_MS` is `unavailable` (retryable), never a silent accept.
 */
export type DoRpcAuthResult =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'absent' | 'secret_missing' }
  | { mode: 'refused' }
  | { mode: 'unavailable' };

export type DoRpcClassName = 'TokenLedgerDO' | 'AuditDO';

const BUCKET_MS = 30_000;
// Bounds the STS bundle read so a cold/slow STS never stalls ledger admission for seconds or
// pushes a signed token past its ±1 bucket window (mirrors the UTS key-read bound).
const KEYS_READ_TIMEOUT_MS = 500;
const ENCODER = new TextEncoder();
const AuthTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const DoRpcAuthModeSchema = z.enum(['dual-accept', 'enforce']);
export type DoRpcAuthMode = z.infer<typeof DoRpcAuthModeSchema>;

export function doRpcAuthMode(env: Env): DoRpcAuthMode {
  if (env.IRP_DO_RPC_AUTH_MODE === undefined || env.IRP_DO_RPC_AUTH_MODE === '') {
    return 'dual-accept';
  }
  return DoRpcAuthModeSchema.parse(env.IRP_DO_RPC_AUTH_MODE);
}

// Keyed by the SHA-256 digest of the secret, never the raw secret, so retired plaintext keys
// do not survive rotation in a long-lived DO isolate heap. Rejected imports are evicted.
const keyCache = new Map<string, Promise<CryptoKey>>();

async function importKey(secret: string): Promise<CryptoKey> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', ENCODER.encode(secret)));
  let cacheKey = '';
  for (const byte of digest) cacheKey += byte.toString(16).padStart(2, '0');
  let cached = keyCache.get(cacheKey);
  if (cached === undefined) {
    if (keyCache.size >= 4) keyCache.clear();
    cached = crypto.subtle.importKey(
      'raw',
      ENCODER.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    keyCache.set(cacheKey, cached);
    const pending = cached;
    void pending.catch(() => {
      if (keyCache.get(cacheKey) === pending) keyCache.delete(cacheKey);
    });
  }
  return cached;
}

async function readSecretsBounded(env: Env): Promise<DoRpcHmacSecrets> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new Error('do_rpc_keys_read_timeout')),
    KEYS_READ_TIMEOUT_MS
  );
  try {
    return await Promise.race([readDoRpcHmacSecrets(env), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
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
  const key = await importKey(secret);
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    authMessage(className, method, objectIdentity, bucket)
  );
  return new Uint8Array(signature);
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
  reason?: string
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
 * with the previous key, which the verifier accepts during rotation). Returns `undefined`
 * when no usable key resolves, so the caller omits `auth`: in `dual-accept` the DO's legacy
 * path handles the call, in `enforce` the DO refuses it fail-closed. Every degradation is
 * logged (sampled, secret-free) instead of silently downgrading.
 */
export async function signDoRpcCall(
  env: Env,
  className: DoRpcClassName,
  method: string,
  objectIdentity: string,
  nowMs?: number
): Promise<string | undefined> {
  try {
    const secrets = await readSecretsBounded(env);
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
    logAuth(
      'sign_failed',
      className,
      method,
      error instanceof Error ? error.message : 'unavailable'
    );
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
  // Secrets are read BEFORE any legacy decision, so provisioning a key (and `enforce` mode)
  // actually enforces authentication for omitted tokens.
  let authMode: DoRpcAuthMode;
  try {
    authMode = doRpcAuthMode(env);
  } catch {
    logAuth('unavailable', className, method, 'auth_mode_invalid');
    return { mode: 'unavailable' };
  }
  let secrets: DoRpcHmacSecrets;
  try {
    secrets = await readSecretsBounded(env);
  } catch (error) {
    logAuth(
      'unavailable',
      className,
      method,
      error instanceof Error ? error.message : 'unavailable'
    );
    return { mode: 'unavailable' };
  }
  if (secrets.invalid !== undefined && secrets.invalid.length > 0) {
    logAuth('unavailable', className, method, 'key_malformed');
    return { mode: 'unavailable' };
  }
  const keys = [secrets.current, secrets.previous].filter(
    (value): value is string => value !== undefined
  );
  if (auth === undefined) {
    if (keys.length === 0) {
      logAuth('legacy', className, method, 'secret_missing');
      return { mode: 'legacy', reason: 'secret_missing' };
    }
    if (authMode === 'enforce') {
      logAuth('refused', className, method, 'absent_enforced');
      return { mode: 'refused' };
    }
    logAuth('legacy', className, method, 'absent');
    return { mode: 'legacy', reason: 'absent' };
  }
  const presented = AuthTokenSchema.safeParse(auth);
  const presentedBytes = presented.success ? fromBase64Url(presented.data) : null;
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
    logAuth('unavailable', className, method, error instanceof Error ? error.name : 'unavailable');
    return { mode: 'unavailable' };
  }
  logAuth('refused', className, method);
  return { mode: 'refused' };
}
