import { stsBrokerProof, type StsBrokerEnv } from '../secrets.js';
import {
  ServiceTokenError,
  workerServiceTokensFor,
  type BrokerProofOptions,
  type MintBinding,
} from '@kilocode/service-token-client';
import { z } from 'zod';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  TokenExchangeResponseSchema,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_RUNTIME_DELEGATION_MAX_SECONDS,
  UTS_RUNTIME_DELEGATION_PATHS,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_TOKEN_PATH,
  RuntimeDelegationRequestSchema,
  resourceOriginOf,
  UtsEnvironmentSchema,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { runtimeAuthorizationMaximumLifetimeMs } from '@kilocode/worker-utils/runtime-authorization-contract';
import { runtimeAuthorizationLifetime } from '../session/runtime-authorization-lifetime.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';

export const RUNTIME_DELEGATION_KEY = 'uts_runtime_delegation';
export const runtimeDelegationCustodySchema = RuntimeDelegationRequestSchema.extend({
  proxyAuthorizationId: z.uuid(),
  deadlineSeconds: z.int().positive(),
  sessionId: z.string().min(1),
  kiloSessionId: z.string().min(1),
  sandboxId: z.string().min(1),
  userId: z.string().min(1),
  orgId: z.string().optional(),
  revoked: z.boolean().optional(),
});
export const runtimeDelegationReservationSchema = runtimeDelegationCustodySchema
  .pick({
    deadlineSeconds: true,
    sessionId: true,
    kiloSessionId: true,
    sandboxId: true,
    userId: true,
    orgId: true,
  })
  .extend({ retryable: z.literal(true).optional() });
export type RuntimeDelegationCustody = z.infer<typeof runtimeDelegationCustodySchema>;

export function runtimeDelegationIdentity(metadata: SessionMetadata) {
  const { kiloSessionId } = metadata.auth;
  const sandboxId = metadata.workspace?.sandboxId;
  if (!kiloSessionId || !sandboxId) return null;
  const { sessionId, userId, orgId } = metadata.identity;
  return { sessionId, userId, orgId, kiloSessionId, sandboxId };
}

export function delegationMatchesMetadata(
  custody: Pick<
    RuntimeDelegationCustody,
    'sessionId' | 'kiloSessionId' | 'sandboxId' | 'userId' | 'orgId'
  >,
  metadata: SessionMetadata | null
): boolean {
  const identity = metadata && runtimeDelegationIdentity(metadata);
  return (
    identity !== null &&
    identity.sessionId === custody.sessionId &&
    identity.userId === custody.userId &&
    identity.orgId === custody.orgId &&
    identity.kiloSessionId === custody.kiloSessionId &&
    identity.sandboxId === custody.sandboxId
  );
}

export function runtimeDelegationCall(
  env: RuntimeDelegationEnv,
  action: 'exchange' | 'lifecycle',
  waitUntil?: (promise: Promise<unknown>) => void
): RuntimeDelegationCall {
  const environment = UtsEnvironmentSchema.parse(env.ENVIRONMENT);
  return {
    environment,
    callerToken:
      action === 'exchange'
        ? exchangeCallerToken(env.STS, waitUntil, stsBrokerProof(env))
        : delegationCallerToken(env.STS, waitUntil, stsBrokerProof(env)),
  };
}

export function runtimeDelegationSignal(): AbortSignal {
  return AbortSignal.timeout(5_000);
}

/** A token answer is far smaller; anything larger is not the issuer's contract. */
const DELEGATION_RESPONSE_MAX_BYTES = 16_384;
const DEFAULT_RETRY_AFTER_SECONDS = 5;

export type RuntimeDelegationEnv = StsBrokerEnv & {
  ENVIRONMENT?: string;
  STS?: MintBinding;
};

export type DelegationCallerTokenAnswer =
  | { status: 'ok'; token: string }
  | { status: 'denied' }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type DelegationCallerToken = (signal: AbortSignal) => Promise<DelegationCallerTokenAnswer>;

export type RuntimeDelegationRefusal =
  | 'caller_denied'
  | 'caller_unavailable'
  | 'invalid_grant'
  | 'invalid_client'
  | 'invalid_request'
  | 'slow_down'
  | 'unavailable'
  | 'invalid_response';

export type RuntimeDelegationResult =
  | {
      status: 'issued';
      accessToken: string;
      expiresInSeconds: number;
      /** Present on a fresh exchange only; a renewal keeps the original handle. */
      delegationId?: string;
    }
  | { status: 'refused'; reason: RuntimeDelegationRefusal; retryAfterSeconds?: number };

export type RuntimeDelegationCall = {
  environment: UtsEnvironment;
  callerToken: DelegationCallerToken;
  fetch?: typeof fetch;
};

/**
 * The absolute end of the renewable custody: the Worker's own ceiling (the resource maximum unless
 * a development deployment sets the shorter local-test override), capped at the issuer's delegation
 * maximum so custody cannot outlive the issuer's delegation if the constants drift. Never from a
 * request.
 */
export function runtimeDelegationDeadlineSeconds(
  env: { ENVIRONMENT?: string },
  nowMs: number = Date.now()
): number {
  const lifetimeMs =
    runtimeAuthorizationLifetime(env).lifetimeMs ??
    runtimeAuthorizationMaximumLifetimeMs('cloud-agent-next');
  const cappedLifetimeMs = Math.min(lifetimeMs, UTS_RUNTIME_DELEGATION_MAX_SECONDS * 1000);
  return Math.floor((nowMs + cappedLifetimeMs) / 1000);
}

function workerCallerToken(
  binding: MintBinding | undefined,
  scope: typeof UTS_TOKEN_EXCHANGE_STS_SCOPE | typeof UTS_RUNTIME_DELEGATION_STS_SCOPE,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  brokerProof: BrokerProofOptions
): DelegationCallerToken {
  return async signal => {
    if (binding === undefined) return { status: 'denied' };
    try {
      const token = await workerServiceTokensFor(binding, { brokerProof }).get(
        { audience: 'uts', scope },
        waitUntil === undefined ? undefined : { waitUntil },
        { signal }
      );
      signal.throwIfAborted();
      return { status: 'ok', token };
    } catch (error) {
      if (error instanceof ServiceTokenError && error.reason === 'denied') {
        return { status: 'denied' };
      }
      return {
        status: 'unavailable',
        retryAfterSeconds: error instanceof ServiceTokenError ? (error.retryAfterSeconds ?? 5) : 5,
      };
    }
  };
}

/** The STS caller token the broker exchange admits (`uts:token-exchange`). */
export function exchangeCallerToken(
  binding: MintBinding | undefined,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  brokerProof: BrokerProofOptions
): DelegationCallerToken {
  return workerCallerToken(binding, UTS_TOKEN_EXCHANGE_STS_SCOPE, waitUntil, brokerProof);
}

/** The STS caller token both delegation routes admit (`uts:delegation-renew`). */
export function delegationCallerToken(
  binding: MintBinding | undefined,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  brokerProof: BrokerProofOptions
): DelegationCallerToken {
  return workerCallerToken(binding, UTS_RUNTIME_DELEGATION_STS_SCOPE, waitUntil, brokerProof);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The parsed body of a bounded answer: null when the body is larger than the delegation contract
 * allows, empty, or not JSON. Callers treat null as the contract's `invalid_response`.
 */
export async function readBoundedJson(response: Response): Promise<unknown> {
  const text = await boundedText(response);
  return text === null ? null : parseJson(text);
}

async function boundedText(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > DELEGATION_RESPONSE_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) return text + decoder.decode();
      const chunk: unknown = read.value;
      if (
        !(chunk instanceof Uint8Array) ||
        (bytes += chunk.byteLength) > DELEGATION_RESPONSE_MAX_BYTES
      ) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(chunk, { stream: true });
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function retryAfterSeconds(header: string | null): number {
  return header !== null && /^\d{1,9}$/.test(header)
    ? Math.max(Number(header), 1)
    : DEFAULT_RETRY_AFTER_SECONDS;
}

/**
 * The refusal for one non-2xx answer: the contract's OAuth code when it is one, `unavailable` for
 * a 5xx, `invalid_response` otherwise. No body or description ever leaves this function.
 */
function refusalFor(status: number, body: unknown): RuntimeDelegationResult {
  const error =
    typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
  if (status === 429 && error === 'slow_down') {
    return { status: 'refused', reason: 'slow_down' };
  }
  if (status === 400 && (error === 'invalid_grant' || error === 'invalid_request')) {
    return { status: 'refused', reason: error };
  }
  if (status === 401) return { status: 'refused', reason: 'invalid_client' };
  if (status >= 500) return { status: 'refused', reason: 'unavailable' };
  return { status: 'refused', reason: 'invalid_response' };
}

function refusalForFailedCaller(caller: DelegationCallerTokenAnswer): RuntimeDelegationResult {
  return caller.status === 'denied'
    ? { status: 'refused', reason: 'caller_denied' }
    : {
        status: 'refused',
        reason: 'caller_unavailable',
        retryAfterSeconds: caller.status === 'unavailable' ? caller.retryAfterSeconds : 5,
      };
}

/**
 * One settlement for both delegation routes. A 429 is the limiter's definite non-issuance and is
 * answered before any body read, so an empty body still carries its Retry-After. Every other
 * non-200 maps through the contract refusals (slow_down only at 429); an unreadable body or an
 * answer outside the one renewable scope stays ambiguous, never a definite refusal. A fresh
 * exchange carries the delegation handle; a renewal keeps the original one.
 */
async function settleDelegationAnswer(
  response: Response,
  options: { requireDelegationId: boolean }
): Promise<RuntimeDelegationResult> {
  if (response.status === 429) {
    void response.body?.cancel().catch(() => undefined);
    return {
      status: 'refused',
      reason: 'slow_down',
      retryAfterSeconds: retryAfterSeconds(response.headers.get('retry-after')),
    };
  }
  const text = await boundedText(response);
  if (text === null) return { status: 'refused', reason: 'invalid_response' };
  const body = parseJson(text);
  if (response.status !== 200) return refusalFor(response.status, body);

  const parsed = TokenExchangeResponseSchema.safeParse(body);
  if (!parsed.success || parsed.data.scope !== KILO_GATEWAY_INFERENCE_SCOPE) {
    return { status: 'refused', reason: 'invalid_response' };
  }
  if (!options.requireDelegationId) {
    if (parsed.data.delegation_id !== undefined) {
      return { status: 'refused', reason: 'invalid_response' };
    }
    return {
      status: 'issued',
      accessToken: parsed.data.access_token,
      expiresInSeconds: parsed.data.expires_in,
    };
  }
  if (parsed.data.delegation_id === undefined) {
    return { status: 'refused', reason: 'invalid_response' };
  }
  return {
    status: 'issued',
    accessToken: parsed.data.access_token,
    expiresInSeconds: parsed.data.expires_in,
    delegationId: parsed.data.delegation_id,
  };
}

/**
 * Exchange the caller's `kilo-api` grant for the renewable runtime inference custody, capped at the
 * Worker-derived session deadline. The issuer binds the delegation to this Worker as its actor.
 */
export async function createRuntimeDelegation(
  call: RuntimeDelegationCall,
  input: { subjectToken: string; deadlineSeconds: number; signal: AbortSignal }
): Promise<RuntimeDelegationResult> {
  const resource = resourceOriginOf(call.environment, 'kilo-gateway');
  if (resource === null) return { status: 'refused', reason: 'invalid_request' };
  const caller = await call.callerToken(input.signal).catch(() => ({
    status: 'unavailable' as const,
    retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
  }));
  if (caller.status !== 'ok') return refusalForFailedCaller(caller);
  if (input.signal.aborted) {
    return {
      status: 'refused',
      reason: 'caller_unavailable',
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
    };
  }

  const form = new URLSearchParams([
    ['grant_type', UTS_GRANT_TYPES.tokenExchange],
    ['subject_token', input.subjectToken],
    ['subject_token_type', UTS_ACCESS_TOKEN_TYPE_URN],
    ['requested_token_type', UTS_ACCESS_TOKEN_TYPE_URN],
    ['resource', resource],
    ['scope', KILO_GATEWAY_INFERENCE_SCOPE],
    ['session_deadline', String(input.deadlineSeconds)],
  ]);
  const response = await (call.fetch ?? fetch)(
    `${UTS_ENDPOINTS[call.environment].issuer}${UTS_TOKEN_PATH}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${caller.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      redirect: 'manual',
      signal: input.signal,
    }
  ).catch(() => null);

  if (response === null) return { status: 'refused', reason: 'unavailable' };
  return settleDelegationAnswer(response, { requireDelegationId: true });
}

type DelegationOperationInput =
  | { delegationId: string; signal: AbortSignal; fetchTimeoutMs?: undefined }
  | { delegationId: string; signal?: AbortSignal; fetchTimeoutMs: number };

function fetchSignalFor(input: DelegationOperationInput): AbortSignal {
  if (input.fetchTimeoutMs === undefined) return input.signal;
  const timeout = AbortSignal.timeout(input.fetchTimeoutMs);
  return input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
}

/**
 * Renew one stored delegation. The issuer keeps the original deadline and rechecks the live grant;
 * the answer is a fresh inference token and never a new delegation handle.
 */
export async function renewRuntimeDelegation(
  call: RuntimeDelegationCall,
  input: DelegationOperationInput
): Promise<RuntimeDelegationResult> {
  const signal = fetchSignalFor(input);
  const caller = await call.callerToken(signal).catch(() => ({
    status: 'unavailable' as const,
    retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
  }));
  if (caller.status !== 'ok') return refusalForFailedCaller(caller);
  if (signal.aborted) {
    return {
      status: 'refused',
      reason: 'caller_unavailable',
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
    };
  }

  const response = await (call.fetch ?? fetch)(
    `${UTS_ENDPOINTS[call.environment].issuer}${UTS_RUNTIME_DELEGATION_PATHS.renew}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${caller.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(
        RuntimeDelegationRequestSchema.parse({ delegation_id: input.delegationId })
      ),
      redirect: 'manual',
      signal,
    }
  ).catch(() => null);

  if (response === null) return { status: 'refused', reason: 'unavailable' };
  return settleDelegationAnswer(response, { requireDelegationId: false });
}

/** Revoke one stored delegation at a session's end; the issuer answers 204 even when already gone. */
export async function revokeRuntimeDelegation(
  call: RuntimeDelegationCall,
  input: DelegationOperationInput
): Promise<{ status: 'revoked' | 'refused'; retryAfterSeconds?: number }> {
  const signal = fetchSignalFor(input);
  const caller = await call.callerToken(signal).catch(() => ({
    status: 'unavailable' as const,
    retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
  }));
  if (caller.status !== 'ok') {
    return caller.status === 'unavailable'
      ? { status: 'refused', retryAfterSeconds: caller.retryAfterSeconds }
      : { status: 'refused' };
  }
  if (signal.aborted) {
    return { status: 'refused', retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS };
  }
  const response = await (call.fetch ?? fetch)(
    `${UTS_ENDPOINTS[call.environment].issuer}${UTS_RUNTIME_DELEGATION_PATHS.revoke}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${caller.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(
        RuntimeDelegationRequestSchema.parse({ delegation_id: input.delegationId })
      ),
      redirect: 'manual',
      signal,
    }
  ).catch(() => null);
  if (response?.status === 204) return { status: 'revoked' };
  if (response === null) return { status: 'refused' };
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 400) {
    return { status: 'refused' };
  }
  return response.status === 429
    ? {
        status: 'refused',
        retryAfterSeconds: retryAfterSeconds(response.headers.get('retry-after')),
      }
    : { status: 'refused' };
}
