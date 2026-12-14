import { timingSafeEqual } from 'node:crypto';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import type { UtsConfig } from '../env';
import { readUtsSecrets, type SecretsEnv } from '../secrets';

/**
 * Caller authentication for the privileged Durable Objects (`UtsSignerDO`, `UtsFeedDO`,
 * `UtsManagerAuthDO`), dual-accept phase: Workers RPC between bindings carries no caller proof,
 * so every method takes a trailing optional `auth` token. A caller that can read the bundle key
 * `UTS_DO_RPC_HMAC_KEY` sends
 * `base64url(HMAC-SHA256(key, "v1\n<Class>\n<method>\n<objectIdentity>\n<floor(nowMs/30000)>"))`;
 * verification accepts the current, previous and next 30-second bucket (±30s skew tolerance) and
 * tries the primary key, then the rotation key `UTS_DO_RPC_HMAC_KEY_PREVIOUS`.
 *
 * Dual-accept: an absent token (`auth === undefined`, an un-updated caller or a rollback build)
 * proceeds as `legacy`. A presented token NEVER proceeds unverified: with a key in the bundle an
 * HMAC mismatch is always `refused` (fail closed, before any state mutation); when the bundle
 * holds no key yet (secret not yet provisioned on the callee side) or STS is retryably
 * unavailable, a presented token answers `unavailable`, the caller's retryable union. When the
 * bundle holds no key, callers send no token (safe legacy no-op until provisioning lands).
 */

export type DoRpcAuthResult =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'absent' | 'secret_missing' }
  | { mode: 'refused' }
  | { mode: 'unavailable' };

export type DoRpcTarget = { class: string; method: string; object: string };

export const UTS_SIGNER_DO_CLASS = 'UtsSignerDO';
export const UTS_FEED_DO_CLASS = 'UtsFeedDO';
export const UTS_MANAGER_AUTH_DO_CLASS = 'UtsManagerAuthDO';

export const signerRpcIdentity = (signer: number): string => `signer:${signer}`;
export const feedRpcIdentity = (feed: number): string => `feed:${feed}`;
export const MANAGER_AUTH_RPC_IDENTITY = 'manager-auth';

const BUCKET_MS = 30_000;
const BUCKET_OFFSETS = [0, -1, 1] as const;

/** A 32-byte HMAC-SHA256 digest is 43 unpadded base64url characters. */
const AuthTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** The key as the bundle holds it: a non-empty value of at least 16 characters; its UTF-8 bytes are the HMAC key. */
const HmacKeySchema = z.string().min(16);

/**
 * A secrets read without a caller's execution context: the bundle client simply hands no
 * background revalidation to `waitUntil`, which it explicitly permits (see secrets-client types).
 */
const NO_WAIT_UNTIL: SecretsExecutionContext = { waitUntil: () => undefined };

type RpcKeys =
  | { status: 'unavailable' }
  | { status: 'read'; primary: string | undefined; previous: string | undefined };

/**
 * How long one auth check waits for the bundle. The bundle client's cold first load can wait far
 * longer than any DO caller deadline, and these objects never needed STS before: a slow bundle
 * must degrade to the dual-accept outcomes (`legacy` for an absent token, `unavailable` for a
 * presented one, no token from a caller), never stall signing. The abandoned read keeps loading
 * in the background, so the next call in the isolate verifies against the warm bundle.
 */
const KEYS_READ_TIMEOUT_MS = 500;

function keyValue(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = HmacKeySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

async function readRpcKeys(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>,
  ctx: SecretsExecutionContext | undefined
): Promise<RpcKeys> {
  const pending = readUtsSecrets(env, config, ctx ?? NO_WAIT_UNTIL);
  // A read the timeout abandons must never surface as an unhandled rejection.
  void pending.catch(() => undefined);
  const { promise: timedOut, resolve } = Promise.withResolvers<'timed_out'>();
  const timer = setTimeout(() => resolve('timed_out'), KEYS_READ_TIMEOUT_MS);
  let read: Awaited<typeof pending>;
  try {
    const settled = await Promise.race([pending, timedOut]);
    if (settled === 'timed_out') return { status: 'unavailable' };
    read = settled;
  } finally {
    clearTimeout(timer);
  }
  if (read.status === 'unavailable') return { status: 'unavailable' };
  return {
    status: 'read',
    primary: keyValue(read.values.UTS_DO_RPC_HMAC_KEY),
    previous: keyValue(read.values.UTS_DO_RPC_HMAC_KEY_PREVIOUS),
  };
}

/** Imported keys by secret value; the bundle reader already holds the values per isolate. */
const importedKeys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let held = importedKeys.get(secret);
  if (held === undefined) {
    if (importedKeys.size >= 4) importedKeys.clear();
    held = crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    importedKeys.set(secret, held);
  }
  return held;
}

function message(target: DoRpcTarget, bucket: number): Uint8Array {
  return new TextEncoder().encode(
    `v1\n${target.class}\n${target.method}\n${target.object}\n${bucket}`
  );
}

async function sign(secret: string, target: DoRpcTarget, bucket: number): Promise<Uint8Array> {
  const key = await hmacKey(secret);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message(target, bucket)));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function base64UrlDecode(token: string): Uint8Array | null {
  try {
    const padded = token.replaceAll('-', '+').replaceAll('_', '/').padEnd(44, '=');
    const binary = atob(padded);
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * The counter line for every non-verified outcome, so Axiom can confirm `legacy = 0` before the
 * enforce phase drops dual-accept. Verified calls stay silent: signing is the hot path.
 */
function logAuth(
  target: DoRpcTarget,
  result: Exclude<DoRpcAuthResult, { mode: 'verified' }>
): void {
  const line = JSON.stringify({
    event: 'uts.do_rpc.auth',
    class: target.class,
    method: target.method,
    mode: result.mode,
    ...(result.mode === 'legacy' ? { reason: result.reason } : {}),
  });
  if (result.mode === 'legacy') console.log(line);
  else console.error(line);
}

/**
 * The token a caller sends for one DO method, or undefined while the bundle holds no key (or STS
 * is retryably unavailable): the call then rides the legacy dual-accept path, exactly as an
 * un-updated caller's does.
 */
export async function mintDoRpcAuth(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>,
  ctx: SecretsExecutionContext | undefined,
  target: DoRpcTarget,
  nowMs: number = Date.now()
): Promise<string | undefined> {
  const keys = await readRpcKeys(env, config, ctx);
  if (keys.status === 'unavailable' || keys.primary === undefined) return undefined;
  return base64UrlEncode(await sign(keys.primary, target, Math.floor(nowMs / BUCKET_MS)));
}

/**
 * Verifies one presented (or absent) DO RPC token. See the module doc for the dual-accept rules;
 * a presented token with a key in the bundle and no matching HMAC is always `refused`.
 */
export async function verifyDoRpcAuth(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>,
  ctx: SecretsExecutionContext | undefined,
  target: DoRpcTarget,
  auth: unknown,
  nowMs: number = Date.now()
): Promise<DoRpcAuthResult> {
  if (auth === undefined) {
    const keys = await readRpcKeys(env, config, ctx).catch((): RpcKeys => ({
      status: 'unavailable',
    }));
    const result: DoRpcAuthResult = {
      mode: 'legacy',
      reason: keys.status === 'read' && keys.primary !== undefined ? 'absent' : 'secret_missing',
    };
    logAuth(target, result);
    return result;
  }
  const keys = await readRpcKeys(env, config, ctx);
  if (keys.status === 'unavailable') {
    const result: DoRpcAuthResult = { mode: 'unavailable' };
    logAuth(target, result);
    return result;
  }
  const candidates = [keys.primary, keys.previous].filter(
    (value): value is string => value !== undefined
  );
  if (candidates.length === 0) {
    // Presented token, no key provisioned on this side yet: never accept it unverified.
    const result: DoRpcAuthResult = { mode: 'unavailable' };
    logAuth(target, result);
    return result;
  }
  const presented = AuthTokenSchema.safeParse(auth);
  const presentedBytes = presented.success ? base64UrlDecode(presented.data) : null;
  if (presentedBytes !== null && presentedBytes.length === 32) {
    const bucket = Math.floor(nowMs / BUCKET_MS);
    for (const secret of candidates) {
      for (const offset of BUCKET_OFFSETS) {
        const expected = await sign(secret, target, bucket + offset);
        if (timingSafeEqual(presentedBytes, expected)) return { mode: 'verified' };
      }
    }
  }
  const result: DoRpcAuthResult = { mode: 'refused' };
  logAuth(target, result);
  return result;
}
