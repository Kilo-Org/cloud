import jwt from 'jsonwebtoken';
import { decodeProtectedHeader } from 'jose';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  RuntimeHandleClaimsSchema,
  UTS_ENDPOINTS,
  UtsEnvironmentSchema,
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

/** How long a positive UTS handle verification is reusable, both in the cache and as an RPC proof. */
export const VERIFIED_UTS_RUNTIME_HANDLE_TTL_MS = 15_000;
export const UTS_RUNTIME_HANDLE_VERIFICATION_CACHE_MAX = 1_024;

const UTS_VERIFICATION_TTL_MS = VERIFIED_UTS_RUNTIME_HANDLE_TTL_MS;
const UTS_FLIGHT_MAX = 256;
const UTS_FLIGHT_POLL_MS = 25;
const UTS_FLIGHT_FAST_POLL_MS = 1;
const UTS_FLIGHT_FAST_POLL_WINDOW_MS = 25;
const UTS_FLIGHT_HEARTBEAT_MS = 250;
const UTS_FLIGHT_ABANDON_MS = 1_500;
const UTS_FLIGHT_MAX_WAIT_MS = 10_000;
const UTS_INVALIDATION_RETENTION_MS = 60_000;
const UTS_INVALIDATION_MAX = 1_024;
const UTS_VERIFICATION_SCOPE_MAX = 8;
const UTS_PROOF_FUTURE_SKEW_MS = 1_000;

export const verifiedUtsRuntimeHandleSchema = z.strictObject({
  handle: z.string().min(1).max(4096),
  claims: RuntimeHandleClaimsSchema,
  verifiedAt: z.number().int().nonnegative(),
  /** Local ordering metadata for same-isolate invalidation rejection; absent across isolates. */
  isolateId: z.string().min(1).optional(),
  invalidationSeq: z.number().int().nonnegative().optional(),
});
export type VerifiedUtsRuntimeHandle = z.infer<typeof verifiedUtsRuntimeHandleSchema>;

const UTS_VERIFICATION_ISOLATE_ID = crypto.randomUUID();

export type UtsRuntimeHandleVerificationTarget = {
  handle?: string;
  sandboxSessionKey?: string;
  sessionId?: string;
  grantId?: string;
  allocationId?: string;
  authorizationId?: string;
};

type UtsCacheEntry = {
  handle: string;
  claims: RuntimeHandleClaims;
  verifiedAt: number;
  invalidationSeq: number;
  expiresAt: number;
  expiryOnly: boolean;
};

type UtsVerificationOutcome =
  | { kind: 'claims'; claims: RuntimeHandleClaims; verifiedAt: number }
  | { kind: 'null' }
  | { kind: 'unavailable'; message: string }
  | { kind: 'error'; name: string; message: string };

type UtsFlightOutcome =
  | {
      kind: 'claims';
      claims: RuntimeHandleClaims;
      verifiedAt: number;
      invalidationSeq: number;
    }
  | { kind: 'null' }
  | { kind: 'unavailable'; message: string }
  | { kind: 'error'; name: string; message: string };

/**
 * Plain-data owner-and-poller state. workerd ties a Promise to the request that created it, so a
 * concurrent request may only observe this state and poll it, never await another request's Promise.
 */
type UtsFlight = {
  key: string;
  handle: string;
  ownerToken: number;
  startedAt: number;
  heartbeatAt: number;
  settled: boolean;
  outcome?: UtsFlightOutcome;
};

type UtsVerificationState = {
  cache: Map<string, UtsCacheEntry>;
  flights: Map<string, UtsFlight>;
};

type UtsInvalidationRecord = {
  seq: number;
  at: number;
  target: UtsRuntimeHandleVerificationTarget;
};

const utsVerificationStates = new Map<string, UtsVerificationState>();
let utsFlightOwnerSequence = 0;
let utsInvalidationSequence = 0;
let utsInvalidationEvictedSeq = 0;
let utsInvalidationEvictedAt = 0;
const utsInvalidations: UtsInvalidationRecord[] = [];

/**
 * Cache state is keyed by the bounded set of UTS origins rather than by the env object identity,
 * so per-request env wrappers still share coalescing/caching without leaking a strong reference to
 * every env instance ever seen.
 */
function utsVerificationScope(env: UtsLocalCredentialsEnv): string {
  const environment = UtsEnvironmentSchema.safeParse(env.ENVIRONMENT);
  return environment.success
    ? UTS_ENDPOINTS[environment.data].issuer
    : `env:${String(env.ENVIRONMENT ?? '')}`;
}

function utsVerificationStateFor(env: UtsLocalCredentialsEnv): UtsVerificationState {
  const scope = utsVerificationScope(env);
  let state = utsVerificationStates.get(scope);
  if (state === undefined) {
    state = { cache: new Map(), flights: new Map() };
  } else {
    utsVerificationStates.delete(scope);
  }
  utsVerificationStates.set(scope, state);
  while (utsVerificationStates.size > UTS_VERIFICATION_SCOPE_MAX) {
    const oldest = utsVerificationStates.keys().next().value;
    if (oldest === undefined) break;
    utsVerificationStates.delete(oldest);
  }
  return state;
}

function targetHasSelector(target: UtsRuntimeHandleVerificationTarget): boolean {
  return (
    target.handle !== undefined ||
    target.sandboxSessionKey !== undefined ||
    target.sessionId !== undefined ||
    target.grantId !== undefined ||
    target.allocationId !== undefined ||
    target.authorizationId !== undefined
  );
}

function targetMatchesClaims(
  target: UtsRuntimeHandleVerificationTarget,
  handle: string,
  claims: RuntimeHandleClaims
): boolean {
  if (target.handle !== undefined && target.handle === handle) return true;
  if (
    target.sandboxSessionKey !== undefined &&
    claims.sandboxSessionKey === target.sandboxSessionKey
  )
    return true;
  if (target.sessionId !== undefined && claims.sessionId === target.sessionId) return true;
  if (target.grantId !== undefined && claims.grantId === target.grantId) return true;
  if (target.allocationId !== undefined && claims.allocationId === target.allocationId) return true;
  if (target.authorizationId !== undefined && claims.authorizationId === target.authorizationId)
    return true;
  return false;
}

function pruneUtsInvalidations(now: number): void {
  while (
    utsInvalidations.length > 0 &&
    now - utsInvalidations[0].at > UTS_INVALIDATION_RETENTION_MS
  ) {
    utsInvalidations.shift();
  }
  // Records evicted for capacity may still be within the retention window, so keep a fail-closed
  // floor instead of silently forgetting that an invalidation happened.
  while (utsInvalidations.length > UTS_INVALIDATION_MAX) {
    const evicted = utsInvalidations.shift();
    if (evicted === undefined) break;
    if (evicted.seq > utsInvalidationEvictedSeq) utsInvalidationEvictedSeq = evicted.seq;
    if (evicted.at > utsInvalidationEvictedAt) utsInvalidationEvictedAt = evicted.at;
  }
}

/**
 * Immediately evicts matching cached UTS verification results and records the invalidation so a
 * concurrent pre-invalidation verification cannot repopulate the cache and a stale RPC proof is
 * refused in this isolate.
 */
export function invalidateUtsRuntimeHandleVerification(
  target: string | UtsRuntimeHandleVerificationTarget
): void {
  const normalized: UtsRuntimeHandleVerificationTarget =
    typeof target === 'string' ? { handle: target } : target;
  if (!targetHasSelector(normalized)) return;
  const now = Date.now();
  pruneUtsInvalidations(now);
  utsInvalidations.push({ seq: ++utsInvalidationSequence, at: now, target: normalized });
  for (const state of utsVerificationStates.values()) {
    for (const [key, entry] of state.cache) {
      if (targetMatchesClaims(normalized, entry.handle, entry.claims)) state.cache.delete(key);
    }
    // Detach matching in-flight verifications so a post-invalidation caller starts a fresh UTS
    // verification instead of joining a pre-invalidation flight.
    for (const [key, flight] of state.flights) {
      const claims = decodeUtsRuntimeHandleClaims(flight.handle);
      if (
        normalized.handle === flight.handle ||
        (claims !== null && targetMatchesClaims(normalized, flight.handle, claims))
      ) {
        state.flights.delete(key);
      }
    }
  }
}

/**
 * Returns an ingress proof only when this isolate still accepts it, so a proof this isolate rejected
 * as stale is not forwarded to a peer whose invalidation ledger cannot see that rejection.
 */
export function forwardableUtsRuntimeHandleProof(input: {
  handle: string;
  proof: VerifiedUtsRuntimeHandle | undefined;
  issuer: 'legacy' | 'uts';
  now?: number;
}): VerifiedUtsRuntimeHandle | undefined {
  if (input.proof === undefined) return undefined;
  return verifyUtsRuntimeHandleProof({
    handle: input.handle,
    proof: input.proof,
    issuer: input.issuer,
    ...(input.now === undefined ? {} : { now: input.now }),
  }) === null
    ? undefined
    : input.proof;
}

function hasInvalidationAfter(
  latestSeq: number,
  handle: string,
  claims: RuntimeHandleClaims
): boolean {
  if (utsInvalidationEvictedSeq > latestSeq) return true;
  return utsInvalidations.some(
    record => record.seq > latestSeq && targetMatchesClaims(record.target, handle, claims)
  );
}

function hasStaleInvalidation(
  handle: string,
  claims: RuntimeHandleClaims,
  verifiedAt: number,
  isolateId: string | undefined,
  invalidationSeq: number | undefined
): boolean {
  const sameIsolate = isolateId === UTS_VERIFICATION_ISOLATE_ID && invalidationSeq !== undefined;
  if (
    sameIsolate
      ? invalidationSeq !== undefined && utsInvalidationEvictedSeq > invalidationSeq
      : utsInvalidationEvictedAt >= verifiedAt
  ) {
    return true;
  }
  return utsInvalidations.some(
    record =>
      targetMatchesClaims(record.target, handle, claims) &&
      (sameIsolate ? record.seq > invalidationSeq : record.at >= verifiedAt)
  );
}

function utsCacheKey(handle: string, expiryOnly: boolean): string {
  return `${expiryOnly ? 'e' : 'f'}:${handle}`;
}

function readCachedUtsVerification(
  state: UtsVerificationState,
  handle: string,
  expiryOnly: boolean,
  now: number
): UtsCacheEntry | undefined {
  const keys = expiryOnly
    ? [utsCacheKey(handle, true), utsCacheKey(handle, false)]
    : [utsCacheKey(handle, false)];
  for (const key of keys) {
    const entry = state.cache.get(key);
    if (entry === undefined) continue;
    if (entry.expiresAt > now) {
      state.cache.delete(key);
      state.cache.set(key, entry);
      return entry;
    }
    state.cache.delete(key);
  }
  return undefined;
}

function writeCachedUtsVerification(state: UtsVerificationState, entry: UtsCacheEntry): void {
  if (entry.expiresAt <= Date.now()) return;
  const key = utsCacheKey(entry.handle, entry.expiryOnly);
  state.cache.delete(key);
  state.cache.set(key, entry);
  while (state.cache.size > UTS_RUNTIME_HANDLE_VERIFICATION_CACHE_MAX) {
    const oldest = state.cache.keys().next().value;
    if (oldest === undefined) break;
    state.cache.delete(oldest);
  }
}

function utsFlightOutcomeResult(
  outcome: UtsFlightOutcome,
  expiryOnly: boolean
): { claims: RuntimeHandleClaims; verifiedAt: number; invalidationSeq: number } | null {
  if (outcome.kind === 'null') return null;
  if (outcome.kind === 'unavailable') {
    throw new RuntimeHandleVerificationUnavailable(outcome.message);
  }
  if (outcome.kind === 'error') {
    const error = new Error(outcome.message);
    error.name = outcome.name;
    throw error;
  }
  return expiryOnly || outcome.claims.exp * 1000 > Date.now()
    ? {
        claims: outcome.claims,
        verifiedAt: outcome.verifiedAt,
        invalidationSeq: outcome.invalidationSeq,
      }
    : null;
}

function interpretUtsVerificationResult(
  result: Awaited<ReturnType<typeof requestUtsLocalCredential>>,
  expiryOnly: boolean,
  verifiedAt: number
): UtsVerificationOutcome {
  if (result.status === 'unavailable') {
    return { kind: 'unavailable', message: 'Runtime handle verification unavailable' };
  }
  if (result.status !== 'ok') return { kind: 'null' };
  const claims = RuntimeHandleClaimsSchema.safeParse(result.body);
  if (!claims.success) {
    return { kind: 'unavailable', message: 'Invalid runtime verifier response' };
  }
  if (!expiryOnly && claims.data.exp * 1000 <= verifiedAt) return { kind: 'null' };
  return { kind: 'claims', claims: claims.data, verifiedAt };
}

function cacheUtsOutcome(
  state: UtsVerificationState,
  handle: string,
  outcome: UtsFlightOutcome,
  expiryOnly: boolean,
  startedAtInvalidationSeq: number
): void {
  if (outcome.kind !== 'claims') return;
  if (hasInvalidationAfter(startedAtInvalidationSeq, handle, outcome.claims)) return;
  const expiresAt = expiryOnly
    ? outcome.verifiedAt + UTS_VERIFICATION_TTL_MS
    : Math.min(outcome.verifiedAt + UTS_VERIFICATION_TTL_MS, outcome.claims.exp * 1000);
  writeCachedUtsVerification(state, {
    handle,
    claims: outcome.claims,
    verifiedAt: outcome.verifiedAt,
    invalidationSeq: outcome.invalidationSeq,
    expiresAt,
    expiryOnly,
  });
}

async function runUtsFlightOwner(input: {
  state: UtsVerificationState;
  env: UtsLocalCredentialsEnv;
  value: string;
  ctx: SecretsExecutionContext | undefined;
  expiryOnly: boolean;
  flight: UtsFlight;
  key: string;
  ownerToken: number;
  startedAtInvalidationSeq: number;
}): Promise<{ claims: RuntimeHandleClaims; verifiedAt: number; invalidationSeq: number } | null> {
  const { state, env, value, ctx, expiryOnly, flight, key, ownerToken } = input;
  const startedAt = flight.startedAt;
  const heartbeat = setInterval(() => {
    if (flight.ownerToken === ownerToken && !flight.settled) flight.heartbeatAt = Date.now();
  }, UTS_FLIGHT_HEARTBEAT_MS);
  let outcome!: UtsFlightOutcome;
  try {
    try {
      const result = await requestUtsLocalCredential(
        env,
        UTS_RUNTIME_HANDLE_VERIFY_PATH,
        UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
        { credential: value, ...(expiryOnly ? { expiryOnly: true } : {}) },
        ctx
      );
      // Stamp verification at dispatch, never at completion, so an invalidation that lands while
      // the UTS call is in flight still invalidates the resulting proof across isolates.
      const interpreted = interpretUtsVerificationResult(result, expiryOnly, startedAt);
      outcome =
        interpreted.kind === 'claims'
          ? {
              ...interpreted,
              invalidationSeq: input.startedAtInvalidationSeq,
            }
          : interpreted;
    } catch (error) {
      if (error instanceof RuntimeHandleVerificationUnavailable) {
        outcome = { kind: 'unavailable', message: error.message };
      } else {
        outcome = {
          kind: 'error',
          name: error instanceof Error ? error.name : 'error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
  } finally {
    clearInterval(heartbeat);
    if (flight.ownerToken === ownerToken && !flight.settled) {
      try {
        cacheUtsOutcome(state, value, outcome, expiryOnly, input.startedAtInvalidationSeq);
      } catch {
        // A cache write failure must not strand waiters or leave an unsettled flight behind.
      }
      flight.outcome = outcome;
      flight.settled = true;
    }
    if (flight.ownerToken === ownerToken && state.flights.get(key) === flight) {
      state.flights.delete(key);
    }
  }
  return utsFlightOutcomeResult(outcome, expiryOnly);
}

function waitForUtsFlight(input: {
  state: UtsVerificationState;
  env: UtsLocalCredentialsEnv;
  value: string;
  ctx: SecretsExecutionContext | undefined;
  expiryOnly: boolean;
  flight: UtsFlight;
  key: string;
}): Promise<{ claims: RuntimeHandleClaims; verifiedAt: number; invalidationSeq: number } | null> {
  const { state, env, value, ctx, expiryOnly, flight, key } = input;
  const waitStarted = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      try {
        if (flight.settled && flight.outcome !== undefined) {
          resolve(utsFlightOutcomeResult(flight.outcome, expiryOnly));
          return;
        }
        const now = Date.now();
        if (now - waitStarted > UTS_FLIGHT_MAX_WAIT_MS) {
          reject(new RuntimeHandleVerificationUnavailable('Runtime handle verification timed out'));
          return;
        }
        if (now - flight.heartbeatAt > UTS_FLIGHT_ABANDON_MS) {
          const remaining = UTS_FLIGHT_MAX_WAIT_MS - (now - waitStarted);
          const ownerToken = ++utsFlightOwnerSequence;
          flight.ownerToken = ownerToken;
          flight.heartbeatAt = now;
          flight.startedAt = now;
          const timer = setTimeout(() => {
            reject(
              new RuntimeHandleVerificationUnavailable('Runtime handle verification timed out')
            );
          }, remaining);
          runUtsFlightOwner({
            state,
            env,
            value,
            ctx,
            expiryOnly,
            flight,
            key,
            ownerToken,
            startedAtInvalidationSeq: utsInvalidationSequence,
          }).then(
            result => {
              clearTimeout(timer);
              resolve(result);
            },
            error => {
              clearTimeout(timer);
              reject(error);
            }
          );
          return;
        }
        // Poll briskly at first so a waiter is not held for a full backoff interval after a fast
        // verification settles, then fall back to the steady interval for slow UTS round trips.
        const delay =
          now - waitStarted < UTS_FLIGHT_FAST_POLL_WINDOW_MS
            ? UTS_FLIGHT_FAST_POLL_MS
            : UTS_FLIGHT_POLL_MS;
        setTimeout(poll, delay);
      } catch (error) {
        reject(error);
      }
    };
    poll();
  });
}

async function verifyUtsRuntimeHandleVerification(
  env: UtsLocalCredentialsEnv,
  value: string,
  ctx: SecretsExecutionContext | undefined,
  expiryOnly = false
): Promise<{ claims: RuntimeHandleClaims; verifiedAt: number; invalidationSeq: number } | null> {
  // Callers classify the handle before dispatching so a Worker-signed handle never reaches UTS.
  const now = Date.now();
  const state = utsVerificationStateFor(env);
  const cached = readCachedUtsVerification(state, value, expiryOnly, now);
  if (cached !== undefined) {
    return {
      claims: cached.claims,
      verifiedAt: cached.verifiedAt,
      invalidationSeq: cached.invalidationSeq,
    };
  }
  const key = utsCacheKey(value, expiryOnly);
  const existing = state.flights.get(key);
  if (existing !== undefined) {
    return waitForUtsFlight({ state, env, value, ctx, expiryOnly, flight: existing, key });
  }
  const ownerToken = ++utsFlightOwnerSequence;
  const flight: UtsFlight = {
    key,
    handle: value,
    ownerToken,
    startedAt: now,
    heartbeatAt: now,
    settled: false,
  };
  state.flights.set(key, flight);
  if (state.flights.size > UTS_FLIGHT_MAX) {
    const oldest = state.flights.keys().next().value;
    if (oldest !== undefined && oldest !== key) state.flights.delete(oldest);
  }
  return runUtsFlightOwner({
    state,
    env,
    value,
    ctx,
    expiryOnly,
    flight,
    key,
    ownerToken,
    startedAtInvalidationSeq: utsInvalidationSequence,
  });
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
  if (isUtsRuntimeHandle(value)) return (await verifyUtsRuntimeHandle(env, value, ctx)) ?? null;
  return verifyRuntimeCredentialProxyHandleWithSecretReader(value, () =>
    readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null)
  );
}

/** Verifies a handle and, for a fresh UTS handle, returns a proof internal RPCs may reuse. */
export async function verifyRuntimeCredentialProxyHandleWithProof(
  env: UtsLocalCredentialsEnv,
  value: string,
  ctx?: SecretsExecutionContext
): Promise<{ claims: RuntimeProxyHandleClaims; proof?: VerifiedUtsRuntimeHandle } | null> {
  if (isUtsRuntimeHandle(value)) {
    const verified = await verifyUtsRuntimeHandleVerification(env, value, ctx);
    if (verified === null) return null;
    return {
      claims: verified.claims,
      proof: {
        handle: value,
        claims: verified.claims,
        verifiedAt: verified.verifiedAt,
        isolateId: UTS_VERIFICATION_ISOLATE_ID,
        invalidationSeq: verified.invalidationSeq,
      },
    };
  }
  const claims = await verifyRuntimeCredentialProxyHandleWithSecretReader(value, () =>
    readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null)
  );
  return claims === null ? null : { claims };
}

async function verifyUtsRuntimeHandle(
  env: UtsLocalCredentialsEnv,
  value: string,
  ctx: SecretsExecutionContext | undefined,
  expiryOnly = false
): Promise<RuntimeHandleClaims | null> {
  return (await verifyUtsRuntimeHandleVerification(env, value, ctx, expiryOnly))?.claims ?? null;
}

function decodeUtsRuntimeHandleClaims(handle: string): RuntimeHandleClaims | null {
  try {
    const decoded = jwt.decode(handle);
    const parsed = RuntimeHandleClaimsSchema.safeParse(decoded);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function sameRuntimeHandleClaimProjection(
  left: RuntimeHandleClaims,
  right: RuntimeHandleClaims
): boolean {
  return (
    left.aud === right.aud &&
    left.grantId === right.grantId &&
    left.sessionId === right.sessionId &&
    left.sandboxSessionKey === right.sandboxSessionKey &&
    left.authorizationId === right.authorizationId &&
    left.allocationId === right.allocationId &&
    left.kiloSessionId === right.kiloSessionId &&
    left.nonce === right.nonce &&
    left.mode === right.mode &&
    left.iat === right.iat &&
    left.exp === right.exp &&
    left.userId === right.userId &&
    left.orgId === right.orgId &&
    left.fence.plane === right.fence.plane &&
    (left.fence.plane === 'legacy' && right.fence.plane === 'legacy'
      ? left.fence.instanceGeneration === right.fence.instanceGeneration
      : left.fence.plane === 'control' && right.fence.plane === 'control'
        ? left.fence.providerInstanceId === right.fence.providerInstanceId &&
          left.fence.wrapperInstanceId === right.fence.wrapperInstanceId &&
          left.fence.connectionId === right.fence.connectionId &&
          left.fence.connectionOrdinal === right.fence.connectionOrdinal
        : false)
  );
}

/**
 * Accepts an ingress verification proof only when it is fresh, unexpired, names the exact handle
 * payload, matches the session's UTS issuer mode, and was not invalidated in this isolate.
 */
export function verifyUtsRuntimeHandleProof(input: {
  handle: string;
  proof: unknown;
  issuer: 'legacy' | 'uts' | null;
  now?: number;
}): RuntimeHandleClaims | null {
  if (input.issuer !== 'uts' || !isUtsRuntimeHandle(input.handle)) return null;
  const parsed = verifiedUtsRuntimeHandleSchema.safeParse(input.proof);
  if (!parsed.success) return null;
  const proof = parsed.data;
  if (proof.handle !== input.handle) return null;
  const now = input.now ?? Date.now();
  if (
    proof.verifiedAt > now + UTS_PROOF_FUTURE_SKEW_MS ||
    now - proof.verifiedAt > VERIFIED_UTS_RUNTIME_HANDLE_TTL_MS ||
    proof.claims.exp * 1000 <= now
  ) {
    return null;
  }
  const decoded = decodeUtsRuntimeHandleClaims(input.handle);
  if (decoded === null || !sameRuntimeHandleClaimProjection(decoded, proof.claims)) return null;
  pruneUtsInvalidations(now);
  if (
    hasStaleInvalidation(
      input.handle,
      proof.claims,
      proof.verifiedAt,
      proof.isolateId,
      proof.invalidationSeq
    )
  )
    return null;
  return proof.claims;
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
