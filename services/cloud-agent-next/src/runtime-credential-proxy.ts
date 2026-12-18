import jwt from 'jsonwebtoken';
import { decodeProtectedHeader } from 'jose';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  RuntimeHandleClaimsSchema,
  UTS_RUNTIME_HANDLE_VERIFY_PATH,
  UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
  type RuntimeHandleClaims,
} from '@kilocode/uts-contracts';
import { requestUtsLocalCredential, type UtsLocalCredentialsEnv } from './uts-local-credentials.js';
import { readCloudAgentNextSecret, type CloudAgentNextSecretsEnv } from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  resolveRuntimeCredentialProxyRoute,
  type RuntimeCredentialProxyRoute,
} from './kilo/runtime-credential-proxy-routes.js';
import { RUNTIME_CREDENTIAL_PROXY_AUDIENCE } from './shared/runtime-credential-proxy-handle.js';

const sessionClaimsSchema = z
  .object({
    aud: z.literal(RUNTIME_CREDENTIAL_PROXY_AUDIENCE),
    grantId: z.string().uuid(),
    authorizationId: z.string().uuid(),
    sessionId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    userId: z.string().min(1),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    /** Signed into a bot runtime's handle: the session verified its stored reservation. */
    runtime: z.literal('bot').optional(),
  })
  .extend({
    iat: z.number().int().positive(),
    exp: z.number().int().positive(),
  })
  .strict()
  .refine(claims => claims.exp > claims.iat);

export type RuntimeProxyHandleClaims = z.infer<typeof sessionClaimsSchema> | RuntimeHandleClaims;

export const RUNTIME_PROXY_GRANT_KEY = 'runtime_proxy_grant';
const runtimeProxyGrantBaseSchema = z
  .object({
    grantId: z.string().uuid(),
    authorizationId: z.string().uuid(),
    sessionId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    userId: z.string().min(1),
    orgId: z.string().min(1).optional(),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    mode: z.enum(['direct', 'contained']),
    allocationId: z.string().min(1),
    issuedAt: z.number().int().positive().optional(),
    leaseExpiresAt: z.number().int().positive(),
    state: z.literal('active'),
    utsHandle: z.string().max(4096).optional(),
  })
  .strict();

const legacyRuntimeProxyGrantV3Schema = runtimeProxyGrantBaseSchema.extend({
  version: z.literal(3),
  plane: z.literal('legacy'),
  instanceGeneration: z.number().int().nonnegative(),
});
const legacyRuntimeProxyGrantV2Schema = runtimeProxyGrantBaseSchema.extend({
  version: z.literal(2),
  plane: z.literal('legacy'),
  generation: z.number().int().nonnegative(),
  wrapperRunId: z.string().min(1),
  wrapperConnectionId: z.string().min(1),
});
const controlRuntimeProxyGrantV2Schema = runtimeProxyGrantBaseSchema.extend({
  version: z.literal(2),
  plane: z.literal('control'),
  providerInstanceId: z.string().min(1),
  connectionId: z.string().min(1),
  connectionOrdinal: z.number().int().nonnegative().optional(),
  wrapperInstanceId: z.string().min(1),
});
const legacyRuntimeProxyGrantV1Schema = runtimeProxyGrantBaseSchema
  .extend({
    version: z.literal(1),
    generation: z.number().int().nonnegative(),
    wrapperRunId: z.string().min(1),
    wrapperConnectionId: z.string().min(1),
  })
  .transform(grant => ({ ...grant, plane: 'legacy' as const }));

/** v1 persisted grants are accepted temporarily as legacy only; never control. */
export const runtimeProxyGrantSchema = z.union([
  legacyRuntimeProxyGrantV3Schema,
  legacyRuntimeProxyGrantV2Schema,
  controlRuntimeProxyGrantV2Schema,
  legacyRuntimeProxyGrantV1Schema,
]);
export type RuntimeProxyGrant = z.infer<typeof runtimeProxyGrantSchema>;
export type RuntimeProxyFence =
  | {
      plane: 'legacy';
      allocationId: string;
      instanceGeneration: number;
    }
  | {
      plane: 'control';
      allocationId: string;
      providerInstanceId: string;
      connectionId: string;
      connectionOrdinal?: number;
      wrapperInstanceId: string;
    };
type RuntimeProxyGrantInput =
  | Omit<z.infer<typeof legacyRuntimeProxyGrantV3Schema>, 'version' | 'grantId' | 'nonce'>
  | Omit<z.infer<typeof controlRuntimeProxyGrantV2Schema>, 'version' | 'grantId' | 'nonce'>;

export function createRuntimeProxyGrant(input: RuntimeProxyGrantInput): RuntimeProxyGrant {
  return runtimeProxyGrantSchema.parse({
    version: input.plane === 'legacy' ? 3 : 2,
    grantId: crypto.randomUUID(),
    nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
    ...input,
  });
}

export function sameRuntimeProxyPhysicalBinding(
  left: RuntimeProxyGrant | RuntimeProxyFence,
  right: RuntimeProxyGrant | RuntimeProxyFence
): boolean {
  if (left.plane !== 'legacy' || right.plane !== 'legacy') return false;
  if (left.allocationId !== right.allocationId) return false;
  const leftGeneration = 'instanceGeneration' in left ? left.instanceGeneration : undefined;
  const rightGeneration = 'instanceGeneration' in right ? right.instanceGeneration : undefined;
  return (
    leftGeneration === undefined ||
    rightGeneration === undefined ||
    leftGeneration === rightGeneration
  );
}

export function sameRuntimeProxyControlBinding(
  left: { allocationId: string; providerInstanceId: string; wrapperInstanceId: string },
  right: { allocationId: string; providerInstanceId: string; wrapperInstanceId: string }
): boolean {
  return (
    left.allocationId === right.allocationId &&
    left.providerInstanceId === right.providerInstanceId &&
    left.wrapperInstanceId === right.wrapperInstanceId
  );
}

/** Whether a stored grant names the same allocation as the live fence. */
export function sameRuntimeProxyGrantFence(
  grant: RuntimeProxyGrant,
  fence: RuntimeProxyFence
): boolean {
  if (fence.plane === 'legacy') return sameRuntimeProxyPhysicalBinding(grant, fence);
  return grant.plane === 'control' && sameRuntimeProxyControlBinding(grant, fence);
}

export async function issueRuntimeCredentialProxyHandle(
  env: CloudAgentNextSecretsEnv,
  input: RuntimeProxyGrant,
  issuedAt = Date.now(),
  ctx?: SecretsExecutionContext,
  botRuntime = false
): Promise<string> {
  const grant = runtimeProxyGrantSchema.parse(input);
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
  if (!secret) throw new Error('Authentication unavailable');
  const iat = Math.floor(issuedAt / 1000);
  const exp = Math.floor(grant.leaseExpiresAt / 1000);
  if (exp <= iat) throw new Error('Runtime proxy grant has expired');
  return jwt.sign(
    {
      aud: RUNTIME_CREDENTIAL_PROXY_AUDIENCE,
      grantId: grant.grantId,
      authorizationId: grant.authorizationId,
      sessionId: grant.sessionId,
      kiloSessionId: grant.kiloSessionId,
      userId: grant.userId,
      nonce: grant.nonce,
      ...(botRuntime ? { runtime: 'bot' } : {}),
      iat,
      exp,
    },
    secret,
    { algorithm: 'HS256' }
  );
}

export class RuntimeHandleVerificationUnavailable extends Error {}

const UTS_RUNTIME_HANDLE_VERIFY_CACHE_MAX_ENTRIES = 512;
/**
 * Full verification enforces live authorization at UTS (account, sandbox grant, organization
 * membership, SSO and authority fencing). The positive cache is module-local, so another
 * isolate's revocation cannot clear it; keep the window short enough that a revocation written
 * elsewhere reaches every isolate promptly.
 */
const UTS_RUNTIME_HANDLE_VERIFY_FULL_CACHE_TTL_MS = 2_000;
/** `expiryOnly` bypasses liveness by contract and only diagnoses handle expiry. */
const UTS_RUNTIME_HANDLE_VERIFY_EXPIRY_ONLY_CACHE_TTL_MS = 15_000;
const UTS_RUNTIME_HANDLE_VERIFY_INFLIGHT_MAX_ENTRIES = 512;
/** Above the longest legitimate STS mint plus UTS fetch, so a cancelled caller cannot leak. */
const UTS_RUNTIME_HANDLE_VERIFY_INFLIGHT_TTL_MS = 20_000;
const UTS_RUNTIME_HANDLE_VERIFY_INFLIGHT_SWEEP_INTERVAL_MS = 1_000;

type UtsRuntimeHandleVerificationCacheEntry = {
  claims: RuntimeHandleClaims;
  expiresAt: number;
  handle: string;
  sessionId: string;
};

type UtsRuntimeHandleVerificationInflightEntry = {
  promise: Promise<RuntimeHandleClaims | null>;
  handle: string;
  sessionId?: string;
  epoch: number;
  createdAt: number;
};

const utsRuntimeHandleVerificationCache = new Map<string, UtsRuntimeHandleVerificationCacheEntry>();
/**
 * In-flight verifications are scoped to the invocation context that started them: Cloudflare
 * Workers isolates reject awaits on another request's I/O promise, so coalescing must never cross
 * execution contexts. Callers without a context (unit tests and non-request callers) never
 * coalesce, because an omitted context cannot prove a shared execution context.
 *
 * The map is bounded and swept by age because workerd can cancel a request and drop its promise
 * continuation, skipping the creator's `finally`. Use a WeakMap for context identity so a
 * completed or abandoned context is not retained by a map key.
 */
const utsRuntimeHandleVerificationContextIds = new WeakMap<SecretsExecutionContext, number>();
let nextUtsRuntimeHandleVerificationContextId = 1;
const utsRuntimeHandleVerificationInflight = new Map<
  string,
  UtsRuntimeHandleVerificationInflightEntry
>();
let utsRuntimeHandleVerificationInflightNextSweepAt = 0;
let utsRuntimeHandleVerificationInvalidationEpoch = 0;

function utsRuntimeHandleVerificationKey(
  environment: string,
  expiryOnly: boolean,
  handle: string
): string {
  return `${environment}\0${expiryOnly ? '1' : '0'}\0${handle}`;
}

function utsRuntimeHandleVerificationContextId(ctx: SecretsExecutionContext): number {
  const existing = utsRuntimeHandleVerificationContextIds.get(ctx);
  if (existing !== undefined) return existing;
  const id = nextUtsRuntimeHandleVerificationContextId++;
  utsRuntimeHandleVerificationContextIds.set(ctx, id);
  return id;
}

function utsRuntimeHandleVerificationInflightKey(
  ctx: SecretsExecutionContext,
  key: string
): string {
  return `${utsRuntimeHandleVerificationContextId(ctx)}\0${key}`;
}

function sweepUtsRuntimeHandleVerificationInflight(now: number): void {
  if (now < utsRuntimeHandleVerificationInflightNextSweepAt) return;
  utsRuntimeHandleVerificationInflightNextSweepAt =
    now + UTS_RUNTIME_HANDLE_VERIFY_INFLIGHT_SWEEP_INTERVAL_MS;
  for (const [key, entry] of utsRuntimeHandleVerificationInflight) {
    if (now - entry.createdAt >= UTS_RUNTIME_HANDLE_VERIFY_INFLIGHT_TTL_MS)
      utsRuntimeHandleVerificationInflight.delete(key);
  }
}

function trackUtsRuntimeHandleVerificationInflight(
  key: string,
  entry: UtsRuntimeHandleVerificationInflightEntry,
  now: number
): void {
  sweepUtsRuntimeHandleVerificationInflight(now);
  if (utsRuntimeHandleVerificationInflight.size >= UTS_RUNTIME_HANDLE_VERIFY_INFLIGHT_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestCreatedAt = Infinity;
    for (const [candidateKey, candidate] of utsRuntimeHandleVerificationInflight) {
      if (candidate.createdAt < oldestCreatedAt) {
        oldestCreatedAt = candidate.createdAt;
        oldestKey = candidateKey;
      }
    }
    if (oldestKey !== undefined) utsRuntimeHandleVerificationInflight.delete(oldestKey);
  }
  utsRuntimeHandleVerificationInflight.set(key, entry);
}

function utsRuntimeHandleEnvironmentKey(env: UtsLocalCredentialsEnv): string {
  return typeof env.ENVIRONMENT === 'string' ? env.ENVIRONMENT : '';
}

function decodedUtsRuntimeHandleSessionId(handle: string): string | null {
  try {
    const decoded = jwt.decode(handle);
    if (
      decoded !== null &&
      typeof decoded === 'object' &&
      'sessionId' in decoded &&
      typeof decoded.sessionId === 'string'
    )
      return decoded.sessionId;
  } catch {
    // An unreadable handle simply does not match a session invalidation.
  }
  return null;
}

/**
 * Clears cached UTS runtime handle verifications globally, for one handle, or for one session.
 * The monotonic epoch prevents requests already in flight from repopulating stale entries.
 */
export function invalidateUtsRuntimeHandleVerificationCache(
  target?: string | { handle?: string; sessionId?: string }
): void {
  utsRuntimeHandleVerificationInvalidationEpoch += 1;
  const handle = typeof target === 'string' ? target : target?.handle;
  const sessionId = typeof target === 'string' ? target : target?.sessionId;
  if (handle === undefined && sessionId === undefined) {
    utsRuntimeHandleVerificationCache.clear();
    utsRuntimeHandleVerificationInflight.clear();
    return;
  }
  for (const [key, entry] of utsRuntimeHandleVerificationCache) {
    if (
      (handle !== undefined && entry.handle === handle) ||
      (sessionId !== undefined && entry.sessionId === sessionId)
    )
      utsRuntimeHandleVerificationCache.delete(key);
  }
  for (const [key, entry] of utsRuntimeHandleVerificationInflight) {
    if (
      (handle !== undefined && entry.handle === handle) ||
      (sessionId !== undefined &&
        (entry.sessionId ?? decodedUtsRuntimeHandleSessionId(entry.handle)) === sessionId)
    )
      utsRuntimeHandleVerificationInflight.delete(key);
  }
}

export function isUtsRuntimeHandle(value: string): boolean {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const { typ, alg } = decodeProtectedHeader(value);
    return typ === 'uts-runtime-handle' && alg === 'UTS-opaque';
  } catch {
    return false;
  }
}

/**
 * The grant a backing-token lookup may use. A draining Worker-signed handle carries no UTS
 * grant, so it keeps its legacy session token even while the session selects UTS for new handles.
 */
export function backingTokenGrantScope(
  admittedIssuer: 'legacy' | 'uts' | undefined,
  grantScope: string | null
): string | null {
  return admittedIssuer === 'legacy' ? null : grantScope;
}

/**
 * A UTS handle verifies at UTS; a Worker-signed handle verifies with this Worker's key. Both stay
 * valid until their own expiry, so a wrapper draining through the issuer flip can finish on the
 * handle it already holds. The owning session still checks the handle's grant fence before use.
 */
export async function verifyRuntimeCredentialProxyHandle(
  env: UtsLocalCredentialsEnv,
  value: string,
  ctx?: SecretsExecutionContext
): Promise<RuntimeProxyHandleClaims | null> {
  if (isUtsRuntimeHandle(value)) return verifyUtsRuntimeHandle(env, value, ctx);
  return verifyRuntimeCredentialProxyHandleWithSecretReader(value, () =>
    readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null)
  );
}

async function verifyUtsRuntimeHandle(
  env: UtsLocalCredentialsEnv,
  value: string,
  ctx: SecretsExecutionContext | undefined,
  expiryOnly = false
): Promise<RuntimeHandleClaims | null> {
  if (!isUtsRuntimeHandle(value)) return null;
  const environment = utsRuntimeHandleEnvironmentKey(env);
  const key = utsRuntimeHandleVerificationKey(environment, expiryOnly, value);
  const now = Date.now();
  const cached = utsRuntimeHandleVerificationCache.get(key);
  if (cached) {
    if (cached.expiresAt > now && (expiryOnly || cached.claims.exp * 1000 > now)) {
      // Refresh recency for LRU eviction.
      utsRuntimeHandleVerificationCache.delete(key);
      utsRuntimeHandleVerificationCache.set(key, cached);
      return cached.claims;
    }
    utsRuntimeHandleVerificationCache.delete(key);
  }
  sweepUtsRuntimeHandleVerificationInflight(now);
  const epoch = utsRuntimeHandleVerificationInvalidationEpoch;
  const inflightKey =
    ctx === undefined ? undefined : utsRuntimeHandleVerificationInflightKey(ctx, key);
  const inflight =
    inflightKey === undefined ? undefined : utsRuntimeHandleVerificationInflight.get(inflightKey);
  if (inflight !== undefined) {
    if (
      inflight.epoch === epoch &&
      now - inflight.createdAt < UTS_RUNTIME_HANDLE_VERIFY_INFLIGHT_TTL_MS
    )
      return inflight.promise;
    if (inflightKey !== undefined) utsRuntimeHandleVerificationInflight.delete(inflightKey);
  }
  const entry: UtsRuntimeHandleVerificationInflightEntry = {
    promise: Promise.resolve(null),
    handle: value,
    epoch,
    createdAt: now,
  };
  const promise = (async (): Promise<RuntimeHandleClaims | null> => {
    const result = await requestUtsLocalCredential(
      env,
      UTS_RUNTIME_HANDLE_VERIFY_PATH,
      UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
      { credential: value, ...(expiryOnly ? { expiryOnly: true } : {}) },
      ctx
    );
    if (result.status === 'unavailable') {
      throw new RuntimeHandleVerificationUnavailable('Runtime handle verification unavailable');
    }
    if (result.status !== 'ok') return null;
    const claims = RuntimeHandleClaimsSchema.safeParse(result.body);
    if (!claims.success) {
      throw new RuntimeHandleVerificationUnavailable('Invalid runtime verifier response');
    }
    const verifiedAt = Date.now();
    if (!expiryOnly && claims.data.exp * 1000 <= verifiedAt) return null;
    if (utsRuntimeHandleVerificationInvalidationEpoch === epoch) {
      const expiresAt = expiryOnly
        ? verifiedAt + UTS_RUNTIME_HANDLE_VERIFY_EXPIRY_ONLY_CACHE_TTL_MS
        : Math.min(
            verifiedAt + UTS_RUNTIME_HANDLE_VERIFY_FULL_CACHE_TTL_MS,
            claims.data.exp * 1000
          );
      if (expiresAt > verifiedAt) {
        utsRuntimeHandleVerificationCache.delete(key);
        utsRuntimeHandleVerificationCache.set(key, {
          claims: claims.data,
          expiresAt,
          handle: value,
          sessionId: claims.data.sessionId,
        });
        while (
          utsRuntimeHandleVerificationCache.size > UTS_RUNTIME_HANDLE_VERIFY_CACHE_MAX_ENTRIES
        ) {
          const oldest = utsRuntimeHandleVerificationCache.keys().next().value;
          if (oldest === undefined) break;
          utsRuntimeHandleVerificationCache.delete(oldest);
        }
      }
    }
    return claims.data;
  })();
  entry.promise = promise;
  entry.sessionId = decodedUtsRuntimeHandleSessionId(value) ?? undefined;
  if (inflightKey !== undefined) trackUtsRuntimeHandleVerificationInflight(inflightKey, entry, now);
  try {
    return await promise;
  } finally {
    if (
      inflightKey !== undefined &&
      utsRuntimeHandleVerificationInflight.get(inflightKey)?.promise === promise
    )
      utsRuntimeHandleVerificationInflight.delete(inflightKey);
  }
}

export async function verifyRuntimeCredentialProxyHandleWithSecretReader(
  value: string,
  readSecret: () => Promise<string | null>
): Promise<RuntimeProxyHandleClaims | null> {
  if (value.length > 4096) return null;
  try {
    // Only reject by the unauthenticated header; a runtime handle still needs signature verification.
    if (decodeProtectedHeader(value).alg !== 'HS256') return null;
  } catch {
    return null;
  }
  return verifyRuntimeCredentialProxyHandleWithSecret(await readSecret(), value);
}

export function verifyRuntimeCredentialProxyHandleWithSecret(
  secret: string | null,
  value: string
): RuntimeProxyHandleClaims | null {
  if (!secret || value.length > 4096) return null;
  try {
    const verified = jwt.verify(value, secret, { algorithms: ['HS256'] });
    const claims = sessionClaimsSchema.safeParse(verified);
    return claims.success ? claims.data : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a handle's signature while tolerating an expired `exp`, so a caller
 * can tell a genuinely expired handle from an unreadable one and fail only on
 * proven expiry. Returns the expiry in milliseconds, or null when the value is
 * not a signed handle.
 */
export async function verifyRuntimeCredentialProxyHandleExpiresAt(
  env: UtsLocalCredentialsEnv,
  value: string,
  ctx?: SecretsExecutionContext
): Promise<number | null> {
  if (isUtsRuntimeHandle(value)) {
    const claims = await verifyUtsRuntimeHandle(env, value, ctx, true);
    return claims === null ? null : claims.exp * 1000;
  }
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
  if (!secret || value.length > 4096) return null;
  try {
    const verified = jwt.verify(value, secret, { algorithms: ['HS256'], ignoreExpiration: true });
    const claims = sessionClaimsSchema.safeParse(verified);
    return claims.success ? claims.data.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * The grant id a handle was minted for, or null when the value is not a readable
 * handle. Lets a caller tell whether a stored handle still belongs to the current
 * allocation fence: the Session DO reuses a grant only while the fence matches,
 * so a changed grant id means a changed fence (and a superseded handle).
 */
export function runtimeProxyHandleGrantId(handle: string): string | null {
  const decoded = jwt.decode(handle);
  const claims = sessionClaimsSchema.safeParse(decoded);
  if (!claims.success) {
    const uts = RuntimeHandleClaimsSchema.safeParse(decoded);
    if (uts.success) return uts.data.grantId;
  }
  return claims.success ? claims.data.grantId : null;
}

export function runtimeProxyClaimsMatchFence(
  claims: RuntimeProxyHandleClaims,
  fence: RuntimeProxyFence
): boolean {
  if (!('fence' in claims)) return true;
  if (claims.allocationId !== fence.allocationId) return false;
  const issued = claims.fence;
  return issued.plane === 'legacy'
    ? fence.plane === 'legacy' && issued.instanceGeneration === fence.instanceGeneration
    : fence.plane === 'control' &&
        issued.connectionId === fence.connectionId &&
        issued.providerInstanceId === fence.providerInstanceId &&
        issued.wrapperInstanceId === fence.wrapperInstanceId;
}

export function matchesRuntimeProxyGrantHandle(
  grant: RuntimeProxyGrant,
  handle: RuntimeProxyHandleClaims
): boolean {
  return (
    Math.floor(grant.leaseExpiresAt / 1000) === handle.exp &&
    grant.grantId === handle.grantId &&
    grant.authorizationId === handle.authorizationId &&
    grant.sessionId === handle.sessionId &&
    grant.kiloSessionId === handle.kiloSessionId &&
    grant.userId === handle.userId &&
    grant.nonce === handle.nonce &&
    (!('fence' in handle) || (grant.orgId === handle.orgId && grant.mode === handle.mode))
  );
}

export function matchesRuntimeProxyGrant(
  value: unknown,
  handle: RuntimeProxyHandleClaims,
  context: {
    authorizationId: string;
    sessionId: string;
    kiloSessionId: string;
    userId: string;
    orgId?: string;
    fence: RuntimeProxyFence;
    now: number;
  }
): value is RuntimeProxyGrant {
  const grant = runtimeProxyGrantSchema.safeParse(value);
  if (!grant.success) return false;
  const current = grant.data;
  return (
    current.state === 'active' &&
    current.leaseExpiresAt > context.now &&
    matchesRuntimeProxyGrantHandle(current, handle) &&
    runtimeProxyClaimsMatchFence(handle, context.fence) &&
    current.authorizationId === context.authorizationId &&
    current.sessionId === context.sessionId &&
    current.kiloSessionId === context.kiloSessionId &&
    current.userId === context.userId &&
    current.orgId === context.orgId &&
    current.plane === context.fence.plane &&
    (current.plane === 'legacy' && context.fence.plane === 'legacy'
      ? sameRuntimeProxyPhysicalBinding(current, context.fence)
      : current.plane === 'control' &&
        context.fence.plane === 'control' &&
        sameRuntimeProxyControlBinding(current, context.fence))
  );
}

export async function resolveRuntimeProxyCredential(input: {
  claims: RuntimeProxyHandleClaims;
  grant: unknown;
  authorization: { id: string; state: string; delegationExpiresAt: string } | null;
  context: {
    sessionId: string;
    kiloSessionId: string;
    userId: string;
    orgId?: string;
    fence: RuntimeProxyFence;
  };
  now?: number;
  token: string;
  renew: () => Promise<string>;
}): Promise<{ token: string; transportProofRequired: boolean } | null> {
  const { claims } = input;
  const now = input.now ?? Date.now();
  const parsedGrant = runtimeProxyGrantSchema.safeParse(input.grant);
  if (
    !input.authorization ||
    input.authorization.state !== 'active' ||
    Date.parse(input.authorization.delegationExpiresAt) <= now ||
    !parsedGrant.success ||
    parsedGrant.data.leaseExpiresAt > Date.parse(input.authorization.delegationExpiresAt) ||
    !matchesRuntimeProxyGrant(input.grant, claims, {
      ...input.context,
      authorizationId: input.authorization.id,
      now,
    })
  ) {
    return null;
  }
  const decoded = jwt.decode(input.token);
  const exp =
    typeof decoded === 'object' && decoded !== null && typeof decoded.exp === 'number'
      ? decoded.exp * 1000
      : 0;
  const token = exp > now + 5 * 60_000 ? input.token : await input.renew();
  return {
    token,
    transportProofRequired: true,
  };
}

export function runtimeCredentialProxyBaseUrl(workerUrl: string): string | null {
  try {
    const url = new URL(workerUrl);
    if (url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}/api/runtime-credential-proxy`;
  } catch {
    return null;
  }
}

/**
 * The backwards-compatible facade is deliberately an origin (with an optional
 * deployment prefix), never an API route. Older Kilo releases append their own
 * `/api/...` paths while newer releases normalize configured bases first.
 */
const LOCAL_FACADE_HOSTNAMES = new Set(['localhost', '127.0.0.1', 'host.docker.internal']);

export function isLocalFacadeUrl(url: URL): boolean {
  return LOCAL_FACADE_HOSTNAMES.has(url.hostname);
}

export function runtimeCredentialProxyFacadeBaseUrl(workerUrl: string): string | null {
  if (hasUnsafeFacadePathEncoding(workerUrl)) return null;
  try {
    const url = new URL(workerUrl);
    const prefix = url.pathname.replace(/\/+$/, '');
    const segments = prefix.split('/').filter(Boolean);
    const local = isLocalFacadeUrl(url);
    if (
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      (url.port && !local) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      prefix.includes('\\') ||
      prefix.includes('//') ||
      segments.some(segment => segment === 'api' || segment === '.' || segment === '..')
    ) {
      return null;
    }
    return `${url.origin}${prefix}`;
  } catch {
    return null;
  }
}

/** Where the sandbox posts commit bytes for personal signing, or null without a facade. */
export function gitCommitSigningFacadeUrl(workerUrl: string | undefined): string | null {
  if (!workerUrl) return null;
  const facade = runtimeCredentialProxyFacadeBaseUrl(workerUrl);
  return facade === null ? null : `${facade}/api/git-sign`;
}

function hasUnsafeFacadePathEncoding(value: string): boolean {
  let decoded = value;
  for (let depth = 0; depth < 8; depth++) {
    if (
      decoded.includes('\\') ||
      /%(?:2f|5c)/i.test(decoded) ||
      /(?:^|\/)(?:\.|%2e){1,2}(?=\/|[?#]|$)/i.test(decoded) ||
      [...decoded].some(
        character => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f
      )
    ) {
      return true;
    }
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) return false;
      decoded = next;
    } catch {
      return true;
    }
  }
  return true;
}

export function runtimeCredentialProxyUpstream(
  targets: { backendBaseUrl: string; providerBaseUrl: string; sessionIngestBaseUrl: string },
  route: RuntimeCredentialProxyRoute,
  method: string,
  pathname: string,
  search: string,
  kiloSessionId: string,
  organizationId?: string,
  contentType?: string | null,
  bodyText?: string
): URL | null {
  return resolveRuntimeCredentialProxyRoute({
    targets,
    route,
    method,
    pathname: `/${pathname.replace(/^\/+/, '')}`,
    search,
    kiloSessionId,
    organizationId,
    contentType,
    bodyText,
  });
}
