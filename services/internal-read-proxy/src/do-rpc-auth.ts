import { z } from 'zod';
import type { Env } from './env';
import { readDoRpcHmacSecrets, type DoRpcHmacSecrets } from './upstream';

/**
 * Dual-accept HMAC-SHA256 caller authentication for this Worker's Durable Object RPC surface.
 *
 * Token: `base64url(HMAC-SHA256(keyBytes, "v1\n<Class>\n<method>\n<objectIdentity>\n<bucket>"))`
 * where `bucket = floor(nowMs / 30000)`. The previous and next buckets are accepted (±30s skew).
 *
 * Legacy phase invariants (zero-downtime rollout):
 * - An absent token is accepted (`legacy/absent`): un-updated callers keep working.
 * - A well-formed token presented while no key is provisioned is accepted
 *   (`legacy/secret_missing`): callers can receive the key before a DO isolate refreshes it.
 * - A presented token that is malformed, or that fails verification against a provisioned key,
 *   is refused fail-closed before any storage mutation.
 * - A secret-bundle transport failure is `unavailable` (retryable), never a silent accept.
 */
export type DoRpcAuthResult =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'absent' | 'secret_missing' }
  | { mode: 'refused' }
  | { mode: 'unavailable' };

export type DoRpcClassName = 'TokenLedgerDO' | 'AuditDO';

const BUCKET_MS = 30_000;
const ENCODER = new TextEncoder();
const AuthTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string): Promise<CryptoKey> {
  let cached = keyCache.get(secret);
  if (cached === undefined) {
    if (keyCache.size >= 4) keyCache.clear();
    cached = crypto.subtle.importKey(
      'raw',
      ENCODER.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    keyCache.set(secret, cached);
  }
  return cached;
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

/**
 * Signs one DO RPC call from this Worker's provisioned key. Returns `undefined` when no key is
 * provisioned or the bundle read fails, so the caller omits `auth` and the DO's dual-accept
 * legacy path handles the call during rollout.
 */
export async function signDoRpcCall(
  env: Env,
  className: DoRpcClassName,
  method: string,
  objectIdentity: string,
  nowMs?: number
): Promise<string | undefined> {
  try {
    const { current } = await readDoRpcHmacSecrets(env);
    if (current === undefined) return undefined;
    return await createDoRpcAuthToken(current, className, method, objectIdentity, nowMs);
  } catch {
    return undefined;
  }
}

function logAuth(
  mode: 'legacy' | 'refused',
  className: DoRpcClassName,
  method: string,
  reason?: 'absent' | 'secret_missing'
): void {
  console.warn(
    JSON.stringify({
      event: 'irp.do_rpc.auth',
      mode,
      ...(reason === undefined ? {} : { reason }),
      doClass: className,
      method,
    })
  );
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
  if (auth === undefined) {
    logAuth('legacy', className, method, 'absent');
    return { mode: 'legacy', reason: 'absent' };
  }
  const presented = AuthTokenSchema.safeParse(auth);
  const presentedBytes = presented.success ? fromBase64Url(presented.data) : null;
  if (presentedBytes === null || presentedBytes.byteLength !== 32) {
    logAuth('refused', className, method);
    return { mode: 'refused' };
  }
  let secrets: DoRpcHmacSecrets;
  try {
    secrets = await readDoRpcHmacSecrets(env);
  } catch {
    return { mode: 'unavailable' };
  }
  const keys = [secrets.current, secrets.previous].filter(
    (value): value is string => value !== undefined
  );
  if (keys.length === 0) {
    logAuth('legacy', className, method, 'secret_missing');
    return { mode: 'legacy', reason: 'secret_missing' };
  }
  const bucket = Math.floor((input.nowMs ?? Date.now()) / BUCKET_MS);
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
  logAuth('refused', className, method);
  return { mode: 'refused' };
}
