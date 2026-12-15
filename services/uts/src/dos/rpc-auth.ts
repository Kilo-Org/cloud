import { timingSafeEqual } from 'node:crypto';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import type { UtsConfig } from '../env';
import { readUtsSecrets, type SecretsEnv } from '../secrets';

/**
 * Caller authentication for the privileged Durable Objects (`UtsSignerDO`, `UtsFeedDO`,
 * `UtsManagerAuthDO`): Workers RPC between bindings carries no caller proof, so every method
 * takes a trailing optional `auth` token. A caller that can read the bundle key
 * `UTS_DO_RPC_HMAC_KEY` sends
 * `base64url(HMAC-SHA256(key, "v1\n<Class>\n<method>\n<objectIdentity>\n<floor(nowMs/30000)>"))`;
 * verification accepts the current, previous and next 30-second bucket (±30s skew tolerance) and
 * tries the primary key, then the rotation key `UTS_DO_RPC_HMAC_KEY_PREVIOUS`.
 *
 * The object identity carries the environment and the DO jurisdiction
 * (`<environment>:<jurisdiction>:signer:<n>` etc.) on both the mint and the verify path, so a
 * token minted in development (or for another jurisdiction) can never verify against a
 * production object even if a key were reused across environments.
 *
 * Rollout mode (`UTS_DO_RPC_AUTH_MODE`, default `dual-accept`):
 * - `dual-accept`: an absent token (`auth === undefined`, an un-updated caller or a rollback
 *   build) proceeds as `legacy`. A presented token with a key in the bundle and no matching HMAC
 *   is always `refused` (fail closed, before any state mutation). A presented token while this
 *   isolate's cached bundle still holds no key (first provisioning: caller and DO isolates
 *   refresh their STS bundles independently, up to ~5 minutes apart) also proceeds as `legacy`
 *   with reason `do_bundle_pending`, after one fresh bundle re-read, so first provisioning has
 *   no outage window; the `uts.do_rpc.auth_legacy` line keeps that window visible in Axiom.
 * - `enforce`: an absent token is `refused`, and a presented token while the bundle holds no
 *   key answers the retryable `unavailable`.
 *
 * A present-but-malformed key (under 32 or over 512 characters) is a hard misconfiguration,
 * never "absent": it logs `uts.do_rpc.misconfigured_key` at error level and fails closed
 * (`unavailable` to the caller, never a legacy pass) until the provisioned value is fixed.
 *
 * Key source: the plain Worker secrets `UTS_DO_RPC_HMAC_KEY` / `_PREVIOUS` win over the STS
 * bundle values of the same names and answer synchronously with no bundle read, so a cold
 * isolate never waits on its first `BundleDO` fetch (`KEYS_READ_TIMEOUT_MS`). Direct rotation
 * sets both Worker secrets together, so a valid direct primary needs no bundle previous. Only
 * with no direct key at all does the read fall back to the bundle, which keeps the bundle-only
 * provisioning working until `wrangler secret put UTS_DO_RPC_HMAC_KEY --name uts` lands.
 */

export type DoRpcAuthResult =
  | { mode: 'verified' }
  | { mode: 'legacy'; reason: 'absent' | 'secret_missing' | 'do_bundle_pending' }
  | { mode: 'refused' }
  | { mode: 'unavailable' };

export type DoRpcTarget = { class: string; method: string; object: string };

export type DoRpcMintResult =
  | { status: 'token'; token: string }
  | { status: 'absent' }
  | { status: 'unavailable' }
  | { status: 'misconfigured' };

/** The config slice every identity, mint and verify call needs. */
export type DoRpcAuthConfig = Pick<UtsConfig, 'environment' | 'jurisdiction' | 'doRpcAuthMode'>;

export const UTS_SIGNER_DO_CLASS = 'UtsSignerDO';
export const UTS_FEED_DO_CLASS = 'UtsFeedDO';
export const UTS_MANAGER_AUTH_DO_CLASS = 'UtsManagerAuthDO';

export const signerRpcIdentity = (
  config: Pick<UtsConfig, 'environment' | 'jurisdiction'>,
  signer: number
): string => `${config.environment}:${config.jurisdiction}:signer:${signer}`;
export const feedRpcIdentity = (
  config: Pick<UtsConfig, 'environment' | 'jurisdiction'>,
  feed: number
): string => `${config.environment}:${config.jurisdiction}:feed:${feed}`;
export const managerAuthRpcIdentity = (
  config: Pick<UtsConfig, 'environment' | 'jurisdiction'>
): string => `${config.environment}:${config.jurisdiction}:manager-auth`;

/**
 * The `auth` argument a caller sends for one mint outcome, or `'unavailable'` when the caller
 * must answer its own retryable outcome instead of calling the object: a token when minted, no
 * token while no key is provisioned (the call rides the dual-accept legacy path, or is refused
 * by an enforcing callee), and fail-closed when STS was unavailable in `enforce` mode or the
 * provisioned key is malformed.
 */
export function doRpcAuthParam(mint: DoRpcMintResult): string | undefined {
  if (mint.status === 'token') return mint.token;
  if (mint.status === 'absent') return undefined;
  return 'unavailable';
}

const BUCKET_MS = 30_000;
const BUCKET_OFFSETS = [0, -1, 1] as const;

/** A 32-byte HMAC-SHA256 digest is 43 unpadded base64url characters. */
const AuthTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** The key as the bundle holds it: 32 to 512 characters after trimming; its UTF-8 bytes are the HMAC key. */
const HmacKeySchema = z.string().min(32).max(512);

/**
 * A secrets read without a caller's execution context, for the paths that genuinely have none
 * (the login-rotation manager callback, direct unit calls). Every request- or DO-scoped caller
 * threads its real `ExecutionContext`/`DurableObjectState` through `ctx`, so the bundle client's
 * background revalidation survives the request under `waitUntil`; only these ctx-less callers
 * hand it this no-op, which the secrets-client types explicitly permit.
 */
const NO_WAIT_UNTIL: SecretsExecutionContext = { waitUntil: () => undefined };

type RpcKeys =
  | { status: 'unavailable' }
  | { status: 'misconfigured' }
  | { status: 'read'; primary: string | undefined; previous: string | undefined };

/**
 * How long one auth check waits for the bundle. The bundle client's cold first load can wait far
 * longer than any DO caller deadline, and these objects never needed STS before: a slow bundle
 * must degrade to the rollout outcomes (`legacy` for an absent token, `unavailable` for a
 * presented one, no token from a caller), never stall signing. The abandoned read keeps loading
 * in the background, so the next call in the isolate verifies against the warm bundle. A caller
 * whose own window is shorter passes `bundleTimeoutMs`, so the read never outlives the work it
 * authenticates.
 */
const KEYS_READ_TIMEOUT_MS = 500;

/** One mint's options: the clock, and the shorter bundle wait a bounded caller needs. */
export type DoRpcMintOptions = {
  nowMs?: number;
  bundleTimeoutMs?: number;
};

/** One bundle key value: genuinely absent, malformed-but-present, or usable. */
function keyValue(
  name: string,
  value: string | undefined
): { state: 'absent' } | { state: 'malformed' } | { state: 'valid'; value: string } {
  if (value === undefined || value.trim() === '') return { state: 'absent' };
  const parsed = HmacKeySchema.safeParse(value.trim());
  if (parsed.success) return { state: 'valid', value: parsed.data };
  // Names and lengths only, never the value: a truncated or placeholder key must page as a
  // misconfiguration, distinct from the not-yet-provisioned rollout state.
  console.error(
    JSON.stringify({
      event: 'uts.do_rpc.misconfigured_key',
      name,
      length: value.trim().length,
    })
  );
  return { state: 'malformed' };
}

async function readRpcKeys(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>,
  ctx: SecretsExecutionContext | undefined,
  timeoutMs: number = KEYS_READ_TIMEOUT_MS
): Promise<RpcKeys> {
  // Direct Worker secrets first, synchronously: a valid direct key answers with zero STS hops,
  // and a malformed direct key fails closed instead of falling back to the bundle. Only a fully
  // absent direct pair falls through to the bundle read below.
  const directPrimary = keyValue('UTS_DO_RPC_HMAC_KEY', env.UTS_DO_RPC_HMAC_KEY);
  const directPrevious = keyValue('UTS_DO_RPC_HMAC_KEY_PREVIOUS', env.UTS_DO_RPC_HMAC_KEY_PREVIOUS);
  if (directPrimary.state === 'malformed' || directPrevious.state === 'malformed') {
    return { status: 'misconfigured' };
  }
  if (directPrimary.state === 'valid' || directPrevious.state === 'valid') {
    return {
      status: 'read',
      primary: directPrimary.state === 'valid' ? directPrimary.value : undefined,
      previous: directPrevious.state === 'valid' ? directPrevious.value : undefined,
    };
  }
  const pending = readUtsSecrets(env, config, ctx ?? NO_WAIT_UNTIL);
  // A read the timeout abandons must never surface as an unhandled rejection.
  void pending.catch(() => undefined);
  const { promise: timedOut, resolve } = Promise.withResolvers<'timed_out'>();
  const timer = setTimeout(() => resolve('timed_out'), timeoutMs);
  let read: Awaited<typeof pending>;
  try {
    const settled = await Promise.race([pending, timedOut]);
    if (settled === 'timed_out') return { status: 'unavailable' };
    read = settled;
  } finally {
    clearTimeout(timer);
  }
  if (read.status === 'unavailable') return { status: 'unavailable' };
  const primary = keyValue('UTS_DO_RPC_HMAC_KEY', read.values.UTS_DO_RPC_HMAC_KEY);
  const previous = keyValue(
    'UTS_DO_RPC_HMAC_KEY_PREVIOUS',
    read.values.UTS_DO_RPC_HMAC_KEY_PREVIOUS
  );
  if (primary.state === 'malformed' || previous.state === 'malformed') {
    return { status: 'misconfigured' };
  }
  return {
    status: 'read',
    primary: primary.state === 'valid' ? primary.value : undefined,
    previous: previous.state === 'valid' ? previous.value : undefined,
  };
}

/** Every bundle read behind the union contract: an unexpected throw reads as `unavailable`. */
async function readRpcKeysSafe(
  env: SecretsEnv,
  config: Pick<UtsConfig, 'environment'>,
  ctx: SecretsExecutionContext | undefined,
  timeoutMs?: number
): Promise<RpcKeys> {
  return await readRpcKeys(env, config, ctx, timeoutMs).catch((): RpcKeys => ({
    status: 'unavailable',
  }));
}

/**
 * Imported keys by SHA-256 digest of the secret, never by the plaintext secret: a rotated-out
 * value does not linger as a map key in the isolate heap.
 */
const importedKeys = new Map<string, Promise<CryptoKey>>();

async function hmacKey(secret: string): Promise<CryptoKey> {
  const bytes = new TextEncoder().encode(secret);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const cacheKey = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  let held = importedKeys.get(cacheKey);
  if (held === undefined) {
    if (importedKeys.size >= 4) importedKeys.clear();
    held = crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ]);
    importedKeys.set(cacheKey, held);
  }
  return await held;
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
 * enforce phase drops dual-accept. Verified calls stay silent: signing is the hot path. The
 * `do_bundle_pending` pass (a presented token before this isolate's bundle held the key) logs
 * under its own `uts.do_rpc.auth_legacy` event, so the provisioning window is countable apart
 * from un-updated legacy callers.
 */
function logAuth(
  target: DoRpcTarget,
  result: Exclude<DoRpcAuthResult, { mode: 'verified' }>
): void {
  const pending = result.mode === 'legacy' && result.reason === 'do_bundle_pending';
  const line = JSON.stringify({
    event: pending ? 'uts.do_rpc.auth_legacy' : 'uts.do_rpc.auth',
    class: target.class,
    method: target.method,
    mode: result.mode,
    ...(result.mode === 'legacy' ? { reason: result.reason } : {}),
  });
  if (result.mode === 'legacy') console.log(line);
  else console.error(line);
}

/**
 * The token a caller sends for one DO method. `absent` while the bundle genuinely holds no key:
 * the call then rides the legacy dual-accept path, exactly as an un-updated caller's does. STS
 * unavailability is never silently `absent`: it logs `uts.do_rpc.mint_unavailable`, degrades to
 * `absent` (tokenless) only in `dual-accept` mode, and answers `unavailable` in `enforce` mode
 * so the caller surfaces its retryable outcome instead of sending a tokenless call an enforcing
 * callee would refuse. A malformed provisioned key answers `misconfigured` in every mode.
 * `options.bundleTimeoutMs` shortens the bundle wait for a caller whose own window is shorter
 * than the default cap; a read that hits it degrades exactly as an STS-unavailable read does.
 */
export async function mintDoRpcAuth(
  env: SecretsEnv,
  config: DoRpcAuthConfig,
  ctx: SecretsExecutionContext | undefined,
  target: DoRpcTarget,
  options: DoRpcMintOptions = {}
): Promise<DoRpcMintResult> {
  const keys = await readRpcKeysSafe(env, config, ctx, options.bundleTimeoutMs);
  if (keys.status === 'misconfigured') return { status: 'misconfigured' };
  if (keys.status === 'unavailable') {
    console.error(
      JSON.stringify({
        event: 'uts.do_rpc.mint_unavailable',
        class: target.class,
        method: target.method,
        mode: config.doRpcAuthMode,
      })
    );
    return config.doRpcAuthMode === 'enforce' ? { status: 'unavailable' } : { status: 'absent' };
  }
  if (keys.primary === undefined) return { status: 'absent' };
  const nowMs = options.nowMs ?? Date.now();
  const token = base64UrlEncode(await sign(keys.primary, target, Math.floor(nowMs / BUCKET_MS)));
  return { status: 'token', token };
}

async function matchesAny(
  candidates: readonly string[],
  target: DoRpcTarget,
  presentedBytes: Uint8Array,
  bucket: number
): Promise<boolean> {
  for (const secret of candidates) {
    for (const offset of BUCKET_OFFSETS) {
      const expected = await sign(secret, target, bucket + offset);
      if (timingSafeEqual(presentedBytes, expected)) return true;
    }
  }
  return false;
}

/**
 * Verifies one presented (or absent) DO RPC token. See the module doc for the rollout rules;
 * a presented token with a key in the bundle and no matching HMAC is always `refused`.
 */
export async function verifyDoRpcAuth(
  env: SecretsEnv,
  config: DoRpcAuthConfig,
  ctx: SecretsExecutionContext | undefined,
  target: DoRpcTarget,
  auth: unknown,
  nowMs: number = Date.now()
): Promise<DoRpcAuthResult> {
  if (auth === undefined) {
    if (config.doRpcAuthMode === 'enforce') {
      const result: DoRpcAuthResult = { mode: 'refused' };
      logAuth(target, result);
      return result;
    }
    const keys = await readRpcKeysSafe(env, config, ctx);
    if (keys.status === 'misconfigured') {
      const result: DoRpcAuthResult = { mode: 'unavailable' };
      logAuth(target, result);
      return result;
    }
    const result: DoRpcAuthResult = {
      mode: 'legacy',
      reason: keys.status === 'read' && keys.primary !== undefined ? 'absent' : 'secret_missing',
    };
    logAuth(target, result);
    return result;
  }
  let keys = await readRpcKeysSafe(env, config, ctx);
  if (keys.status === 'unavailable' || keys.status === 'misconfigured') {
    const result: DoRpcAuthResult = { mode: 'unavailable' };
    logAuth(target, result);
    return result;
  }
  let candidates = [keys.primary, keys.previous].filter(
    (value): value is string => value !== undefined
  );
  if (candidates.length === 0) {
    // Presented token, no key in this isolate's cached bundle yet. The secrets client exposes
    // no force-refresh (its reads join any in-flight revalidation and wait past the cache
    // life), so one fresh re-read is the strongest check it supports before deciding.
    keys = await readRpcKeysSafe(env, config, ctx);
    if (keys.status === 'unavailable' || keys.status === 'misconfigured') {
      const result: DoRpcAuthResult = { mode: 'unavailable' };
      logAuth(target, result);
      return result;
    }
    candidates = [keys.primary, keys.previous].filter(
      (value): value is string => value !== undefined
    );
    if (candidates.length === 0) {
      // Still keyless after the re-read: this isolate simply has not seen first provisioning
      // yet. Dual-accept proceeds (counted as `do_bundle_pending`); enforce stays fail-closed.
      const result: DoRpcAuthResult =
        config.doRpcAuthMode === 'enforce'
          ? { mode: 'unavailable' }
          : { mode: 'legacy', reason: 'do_bundle_pending' };
      logAuth(target, result);
      return result;
    }
  }
  const presented = AuthTokenSchema.safeParse(auth);
  const presentedBytes = presented.success ? base64UrlDecode(presented.data) : null;
  if (presentedBytes !== null && presentedBytes.length === 32) {
    const bucket = Math.floor(nowMs / BUCKET_MS);
    if (await matchesAny(candidates, target, presentedBytes, bucket)) {
      return { mode: 'verified' };
    }
    // One fresh re-read before refusing: during a key rotation this isolate may still hold the
    // pre-rotation bundle while the caller already mints under the new primary. Only a changed
    // candidate set earns a second verification; an unchanged set refuses at once.
    const fresh = await readRpcKeysSafe(env, config, ctx);
    if (fresh.status === 'read') {
      const freshCandidates = [fresh.primary, fresh.previous].filter(
        (value): value is string => value !== undefined && !candidates.includes(value)
      );
      if (
        freshCandidates.length > 0 &&
        (await matchesAny(freshCandidates, target, presentedBytes, bucket))
      ) {
        return { mode: 'verified' };
      }
    }
  }
  const result: DoRpcAuthResult = { mode: 'refused' };
  logAuth(target, result);
  return result;
}
