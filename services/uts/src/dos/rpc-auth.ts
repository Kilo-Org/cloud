import { timingSafeEqual } from 'node:crypto';
import {
  UTS_RPC_AUTH_BUCKET_OFFSETS,
  UTS_RPC_AUTH_V2_PROOF_REGEX,
  utsRpcAuthBucket,
} from '@kilocode/uts-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import type { UtsConfig } from '../env';
import { readUtsSecrets, type SecretsEnv } from '../secrets';

/**
 * Caller authentication for the privileged Durable Objects (`UtsSignerDO`, `UtsFeedDO`,
 * `UtsManagerAuthDO`): Workers RPC between bindings carries no caller proof, so every method
 * takes a trailing optional `auth` token. A caller that can read the bundle key
 * `UTS_DO_RPC_HMAC_KEY` sends
 * `v2.base64url(HMAC-SHA384(key, "v2\n<Class>\n<method>\n<objectIdentity>\n<floor(nowMs/30000)>"))`;
 * verification accepts the current, previous and next 30-second bucket (±30s skew tolerance) and
 * tries the primary key, then the rotation key `UTS_DO_RPC_HMAC_KEY_PREVIOUS`.
 *
 * The object identity carries the environment and the DO jurisdiction
 * (`<environment>:<jurisdiction>:signer:<n>` etc.) on both the mint and the verify path, so a
 * token minted in development (or for another jurisdiction) can never verify against a
 * production object even if a key were reused across environments.
 *
 * Missing or invalid tokens are refused. If the key cannot be read, authenticated calls
 * are unavailable until the key is usable.
 *
 * A present-but-malformed key (under 32 or over 512 characters) is a hard misconfiguration,
 * never "absent": it logs `uts.do_rpc.misconfigured_key` at error level and fails closed
 * (`unavailable` to the caller) until the provisioned value is fixed.
 *
 * Key source: the plain Worker secrets `UTS_DO_RPC_HMAC_KEY` / `_PREVIOUS` win over the STS
 * bundle values of the same names and answer synchronously with no bundle read, so a cold
 * isolate never waits on its first `BundleDO` fetch (`KEYS_READ_TIMEOUT_MS`). Direct rotation
 * sets both Worker secrets together, so a valid direct primary needs no bundle previous. Only
 * with no direct key at all does the read fall back to the bundle, which keeps the bundle-only
 * provisioning working until `wrangler secret put UTS_DO_RPC_HMAC_KEY --name uts` lands.
 */

export type DoRpcAuthResult = { mode: 'verified' } | { mode: 'refused' } | { mode: 'unavailable' };

export type DoRpcTarget = { class: string; method: string; object: string };

export type DoRpcMintResult =
  | { status: 'token'; token: string }
  | { status: 'unavailable' }
  | { status: 'misconfigured' };

/** The config slice every identity, mint and verify call needs. */
export type DoRpcAuthConfig = Pick<UtsConfig, 'environment' | 'jurisdiction'>;

export const UTS_SIGNER_DO_CLASS = 'UtsSignerDO';
export const UTS_FEED_DO_CLASS = 'UtsFeedDO';
export const UTS_MANAGER_AUTH_DO_CLASS = 'UtsManagerAuthDO';
export const UTS_KEY_SET_DO_CLASS = 'UtsKeySetDO';

export const signerRpcIdentity = (
  config: Pick<UtsConfig, 'environment' | 'jurisdiction'>,
  signer: number
): string => `${config.environment}:${config.jurisdiction}:signer:${signer}`;
export const feedRpcIdentity = (
  config: Pick<UtsConfig, 'environment' | 'jurisdiction'>,
  feed: number
): string => `${config.environment}:${config.jurisdiction}:feed:${feed}`;
export const keySetRpcIdentity = (
  config: Pick<UtsConfig, 'environment' | 'jurisdiction'>,
  shard: number
): string => `${config.environment}:${config.jurisdiction}:keyset:${shard}`;
export const managerAuthRpcIdentity = (
  config: Pick<UtsConfig, 'environment' | 'jurisdiction'>
): string => `${config.environment}:${config.jurisdiction}:manager-auth`;

/**
 * The token to send, or 'unavailable' when the caller must retry without calling the object.
 */
export function doRpcAuthParam(mint: DoRpcMintResult): string {
  return mint.status === 'token' ? mint.token : 'unavailable';
}

type HmacHash = 'SHA-256' | 'SHA-384';

const AuthTokenSchema = z.string().regex(UTS_RPC_AUTH_V2_PROOF_REGEX);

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
 * longer than the DO caller's deadline. A slow read returns unavailable while the bundle keeps
 * loading in the background. Callers with a shorter deadline can pass `bundleTimeoutMs` so the
 * read never outlives the work it
 * authenticates.
 */
export const KEYS_READ_TIMEOUT_MS = 500;

const stsBindingIds = new WeakMap<object, number>();
let nextStsBindingId = 1;

type DoRpcSecretSourceEnv = Pick<
  SecretsEnv,
  'UTS_DO_RPC_HMAC_KEY' | 'UTS_DO_RPC_HMAC_KEY_PREVIOUS' | 'STS' | 'UTS_LOCAL_SECRETS'
>;

type ResolvedDoRpcSecretSource =
  | {
      kind: 'direct';
      source: string;
      primary: string | undefined;
      previous: string | undefined;
    }
  | { kind: 'bundle'; source: string };

/**
 * The single secret-source decision shared by `readRpcKeys` and `doRpcSecretSource`: direct
 * Worker secrets win when either is non-blank, else the STS bundle binding, else the local
 * development bundle. Key presence, rotation and precedence changes all produce a different
 * identity, so both mint/verify and the DO token cache follow the same resolution.
 */
function resolveDoRpcSecretSource(env: DoRpcSecretSourceEnv): ResolvedDoRpcSecretSource {
  const primary = env.UTS_DO_RPC_HMAC_KEY;
  const previous = env.UTS_DO_RPC_HMAC_KEY_PREVIOUS;
  if ((primary?.trim() ?? '') !== '' || (previous?.trim() ?? '') !== '') {
    return {
      kind: 'direct',
      source: JSON.stringify(['direct', primary ?? '', previous ?? '']),
      primary,
      previous,
    };
  }
  if (env.STS !== undefined) {
    let id = stsBindingIds.get(env.STS);
    if (id === undefined) {
      id = nextStsBindingId++;
      stsBindingIds.set(env.STS, id);
    }
    return { kind: 'bundle', source: JSON.stringify(['sts', String(id)]) };
  }
  return { kind: 'bundle', source: JSON.stringify(['local', env.UTS_LOCAL_SECRETS ?? '']) };
}

/**
 * The identity of the source `readRpcKeys` consults, derived from the same resolver.
 */
export function doRpcSecretSource(env: DoRpcSecretSourceEnv): string {
  return resolveDoRpcSecretSource(env).source;
}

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
  const source = resolveDoRpcSecretSource(env);
  if (source.kind === 'direct') {
    const directPrimary = keyValue('UTS_DO_RPC_HMAC_KEY', source.primary);
    const directPrevious = keyValue('UTS_DO_RPC_HMAC_KEY_PREVIOUS', source.previous);
    if (directPrimary.state === 'malformed' || directPrevious.state === 'malformed') {
      return { status: 'misconfigured' };
    }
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

/** Shared encoder for the auth hot path; avoids allocating a TextEncoder on every call. */
const encoder = new TextEncoder();

/** A bounded LRU map whose entries carry an absolute expiry and are invalidated explicitly. */
export class BucketCache<T> {
  readonly #entries = new Map<string, { value: T; expiresAt: number }>();
  #generation = 0;

  constructor(readonly maxEntries: number) {}

  /** The current invalidation generation; captures prevent in-flight writes after a clear. */
  get generation(): number {
    return this.#generation;
  }

  get(key: string, nowMs: number): T | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(
    key: string,
    value: T,
    expiresAt: number,
    generation: number,
    nowMs: number = Date.now()
  ): void {
    if (generation !== this.#generation || expiresAt <= nowMs) return;
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt });
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  invalidate(): void {
    this.#generation += 1;
    this.#entries.clear();
  }
}

/**
 * A collision-free cache fingerprint of the given parts. The map keys hold only this digest, never
 * a plaintext secret or proof, and JSON encoding prevents delimiter collisions between parts.
 */
export async function cacheFingerprint(parts: readonly string[]): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(parts)))
  );
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The memoization bounds for imported HMAC keys. */
export const DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES = 8;
export const DO_RPC_AUTH_KEY_CACHE_TTL_MS = 5 * 60 * 1000;

type Cached<T> = { value: T; expiresAt: number };

/** A bounded, TTL-scoped LRU map: entries expire and the least recently used entry is evicted. */
class BoundedTtlCache<T> {
  readonly #entries = new Map<string, Cached<T>>();

  constructor(
    readonly maxEntries: number,
    readonly ttlMs: number
  ) {}

  get(key: string, nowMs: number = Date.now()): T | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, nowMs: number = Date.now()): void {
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt: nowMs + this.ttlMs });
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  deleteIf(key: string, value: T): void {
    if (this.#entries.get(key)?.value === value) this.#entries.delete(key);
  }

  invalidate(): void {
    this.#entries.clear();
  }
}

/**
 * Imported keys by SHA-256 digest of the secret, never by the plaintext secret: a rotated-out
 * value does not linger as a map key in the isolate heap. The map is bounded and TTL-scoped so
 * even digests expire, and invalidation clears it explicitly.
 */
const importedKeys = new BoundedTtlCache<Promise<CryptoKey>>(
  DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES,
  DO_RPC_AUTH_KEY_CACHE_TTL_MS
);

/** Explicit invalidation for the per-isolate auth memoization cache. */
export function invalidateDoRpcAuthCache(): void {
  importedKeys.invalidate();
}

async function hmacKey(secret: string, hash: HmacHash): Promise<CryptoKey> {
  const bytes = encoder.encode(secret);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const cacheKey = `${hash}:${base64UrlEncode(digest)}`;
  const cached = importedKeys.get(cacheKey);
  if (cached !== undefined) return await cached;
  const raw = crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash }, false, ['sign']);
  const held: Promise<CryptoKey> = raw.catch((error: unknown) => {
    importedKeys.deleteIf(cacheKey, held);
    throw error;
  });
  importedKeys.set(cacheKey, held);
  return await held;
}

function message(target: DoRpcTarget, bucket: number): Uint8Array {
  return encoder.encode(`v2\n${target.class}\n${target.method}\n${target.object}\n${bucket}`);
}

async function sign(secret: string, target: DoRpcTarget, bucket: number): Promise<Uint8Array> {
  const key = await hmacKey(secret, 'SHA-384');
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
 * The imported direct primary key for another domain-separated HMAC use (the DPoP server nonces,
 * src/oauth/dpop-nonce.ts). Only the plain Worker secret, never the STS bundle, so the token
 * endpoint's refresh never waits on STS. Null while it is absent or malformed (logged).
 */
export async function directDoRpcSigningKey(
  env: Pick<SecretsEnv, 'UTS_DO_RPC_HMAC_KEY'>
): Promise<CryptoKey | null> {
  const direct = keyValue('UTS_DO_RPC_HMAC_KEY', env.UTS_DO_RPC_HMAC_KEY);
  return direct.state === 'valid' ? await hmacKey(direct.value, 'SHA-256') : null;
}

/**
 * Log non-verified outcomes; verified calls stay silent on the signing hot path.
 */
function logAuth(
  target: DoRpcTarget,
  result: Exclude<DoRpcAuthResult, { mode: 'verified' }>
): void {
  console.error(
    JSON.stringify({
      event: 'uts.do_rpc.auth',
      class: target.class,
      method: target.method,
      mode: result.mode,
    })
  );
}

/** Mints a required token within the caller's bundle-read budget, or fails closed. */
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
      })
    );
    return { status: 'unavailable' };
  }
  if (keys.primary === undefined) return { status: 'unavailable' };
  const nowMs = options.nowMs ?? Date.now();
  const tag = base64UrlEncode(await sign(keys.primary, target, utsRpcAuthBucket(nowMs)));
  return { status: 'token', token: `v2.${tag}` };
}

async function matchesAny(
  candidates: readonly string[],
  target: DoRpcTarget,
  presentedBytes: Uint8Array,
  bucket: number
): Promise<boolean> {
  for (const secret of candidates) {
    for (const offset of UTS_RPC_AUTH_BUCKET_OFFSETS) {
      const expected = await sign(secret, target, bucket + offset);
      if (timingSafeEqual(presentedBytes, expected)) return true;
    }
  }
  return false;
}

export async function verifyDoRpcAuth(
  env: SecretsEnv,
  config: DoRpcAuthConfig,
  ctx: SecretsExecutionContext | undefined,
  target: DoRpcTarget,
  auth: unknown,
  nowMs: number = Date.now(),
  deadlineAt?: number
): Promise<DoRpcAuthResult> {
  if (auth === undefined) {
    const result: DoRpcAuthResult = { mode: 'refused' };
    logAuth(target, result);
    return result;
  }
  const boundedDeadlineAt =
    deadlineAt !== undefined && Number.isFinite(deadlineAt) ? deadlineAt : null;
  const readKeys = async (): Promise<RpcKeys | null> => {
    if (boundedDeadlineAt === null) return await readRpcKeysSafe(env, config, ctx);
    const remainingMs = boundedDeadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    return await readRpcKeysSafe(env, config, ctx, Math.min(KEYS_READ_TIMEOUT_MS, remainingMs));
  };
  const unavailable = (): DoRpcAuthResult => {
    const result: DoRpcAuthResult = { mode: 'unavailable' };
    logAuth(target, result);
    return result;
  };
  let keys = await readKeys();
  if (keys === null || keys.status !== 'read') return unavailable();
  let candidates = [keys.primary, keys.previous].filter(
    (value): value is string => value !== undefined
  );
  if (candidates.length === 0) {
    // Presented token, no key in this isolate's cached bundle yet. The secrets client exposes
    // no force-refresh (its reads join any in-flight revalidation and wait past the cache
    // life), so one fresh re-read is the strongest check it supports before deciding.
    keys = await readKeys();
    if (keys === null || keys.status !== 'read') return unavailable();
    candidates = [keys.primary, keys.previous].filter(
      (value): value is string => value !== undefined
    );
    if (candidates.length === 0) return unavailable();
  }
  const presented = AuthTokenSchema.safeParse(auth);
  const presentedBytes = presented.success ? base64UrlDecode(presented.data.slice(3)) : null;
  if (presentedBytes !== null && presentedBytes.length === 48) {
    const bucket = utsRpcAuthBucket(nowMs);
    if (await matchesAny(candidates, target, presentedBytes, bucket)) {
      return { mode: 'verified' };
    }
    // One fresh re-read before refusing: during a key rotation this isolate may still hold the
    // pre-rotation bundle while the caller already mints under the new primary. Only a changed
    // candidate set earns a second verification; an unchanged set refuses at once.
    const fresh = await readKeys();
    if (fresh === null) return unavailable();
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
    } else if (boundedDeadlineAt !== null) {
      return unavailable();
    }
  }
  const result: DoRpcAuthResult = { mode: 'refused' };
  logAuth(target, result);
  return result;
}
