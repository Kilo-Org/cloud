import { TRPCError } from '@trpc/server';
import { withCallScope } from '@kilocode/worker-utils';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import {
  runtimeProxyAuthorizationDenial,
  type RuntimeProxyAuthorizationDenial,
} from '../../runtime-credential-proxy-rpc.js';
import { logger } from '../../logger.js';
import type {
  ControlRuntimeCredentialProxyFence,
  ControlRuntimeCredentialProxyFenceScope,
  RuntimeProxyScopeViewUnavailableReason,
} from '../sandbox/session-peers.js';
import type { ScopeGrantView } from '../sandbox/scope-view.js';
import { RuntimeTokenDestinationRequiredError } from '../../session/runtime-authorization-persistence.js';
import { SessionIngestRuntimeDeniedError } from '../../session-ingest-runtime-token.js';

/** Stable searchable tag for one failed runtime credential proxy fence read. */
export const RUNTIME_PROXY_FENCE_LOG_TAG = 'runtime_proxy_fence_failed';

/** Default bound for one Sandbox DO runtime credential proxy fence read. */
export const DEFAULT_RUNTIME_PROXY_FENCE_TIMEOUT_MS =
  CONTROL_PLANE_TIMERS.session.scopeResolutionMs;

/** The exact branch that failed: a stale accepted handle, or the Sandbox DO RPC. */
export type RuntimeProxyFenceFailureStage =
  | RuntimeProxyScopeViewUnavailableReason
  | 'sandbox_rpc_failed';

export type RuntimeProxyFenceCorrelation = {
  sessionId?: string;
  kiloSessionId?: string;
  sandboxId?: string;
  allocationId?: string;
};

type RuntimeProxyFencePeer = {
  getRuntimeCredentialProxyFence(input: {
    ownerId: string;
    sessionId: string;
    kiloSessionId: string;
    directory: string;
    handle: string;
    originProof?: string;
    purpose?: 'presence-runner';
  }): Promise<ControlRuntimeCredentialProxyFenceScope | null>;
};

/**
 * An expected stale accepted handle: the handle is not valid for the caller's
 * grant. The caller maps this to a 401 denial and never serves the scope view.
 */
export class RuntimeProxyScopeViewDenialError extends Error {
  constructor(readonly reason: RuntimeProxyScopeViewUnavailableReason) {
    super('Runtime credential proxy scope view unavailable');
    this.name = 'RuntimeProxyScopeViewDenialError';
  }
}

export function isRuntimeProxyScopeViewDenialError(
  error: unknown
): error is RuntimeProxyScopeViewDenialError {
  return error instanceof RuntimeProxyScopeViewDenialError;
}

/**
 * A Sandbox DO transport failure. SERVICE_UNAVAILABLE keeps the facade's
 * retryable 503 while shouldCaptureCloudAgentException drops it, so an expected
 * transport failure is not reported as an unhandled internal DO exception.
 */
export class RuntimeProxyFenceTransportError extends TRPCError {
  constructor(cause: unknown) {
    super({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Runtime credential proxy fence unavailable',
      cause,
    });
    this.name = 'RuntimeProxyFenceTransportError';
  }
}

/**
 * How the Session DO answers a failed local grant resolution.
 *
 * - `deny`: a 401. The handle is not valid for the caller's grant, or the
 *   caller omitted the token destination that the configured issuer mode
 *   requires, so neither the scope view nor a shared-scope fallback is served.
 * - `retry`: rethrow, and the facade answers its retryable 503
 *   `Credential unavailable`.
 * - A typed denial: only a revoked or expired local runtime authorization, which a
 *   surviving member of the canonical scope may still serve with its own
 *   backing credential.
 */
export type RuntimeProxyFenceErrorOutcome = 'deny' | 'retry' | RuntimeProxyAuthorizationDenial;

export function classifyRuntimeProxyFenceError(error: unknown): RuntimeProxyFenceErrorOutcome {
  if (
    isRuntimeProxyScopeViewDenialError(error) ||
    error instanceof RuntimeTokenDestinationRequiredError ||
    // A runtime lease's refused parent: terminal, never served through another scope member.
    error instanceof SessionIngestRuntimeDeniedError
  )
    return 'deny';
  return runtimeProxyAuthorizationDenial(error) ?? 'retry';
}

export function logRuntimeProxyFenceFailure(
  input: RuntimeProxyFenceCorrelation & { stage: RuntimeProxyFenceFailureStage }
): void {
  logger
    .withFields({
      logTag: RUNTIME_PROXY_FENCE_LOG_TAG,
      stage: input.stage,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.kiloSessionId ? { kiloSessionId: input.kiloSessionId } : {}),
      ...(input.sandboxId ? { sandboxId: input.sandboxId } : {}),
      ...(input.allocationId ? { allocationId: input.allocationId } : {}),
    })
    .warn('Runtime credential proxy fence resolution failed');
}

/**
 * Reads the caller's runtime credential proxy fence from the Sandbox DO within
 * one bounded call scope. A stale accepted handle throws a denial; a transport
 * failure or expired call scope throws a retryable error. Neither is an
 * unhandled internal exception. Null means no fence is available and the caller
 * keeps its existing fallback.
 */
export async function readRuntimeProxyFence(input: {
  getPeer: () => RuntimeProxyFencePeer | null;
  request: {
    ownerId: string;
    sessionId: string;
    kiloSessionId: string;
    directory: string;
    handle: string;
    originProof?: string;
    purpose?: 'presence-runner';
  };
  correlation: RuntimeProxyFenceCorrelation;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  fence: ControlRuntimeCredentialProxyFence;
  scopeView?: ScopeGrantView;
  verifiedAllocationId?: string;
} | null> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_RUNTIME_PROXY_FENCE_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('Runtime proxy fence timeoutMs must be a non-negative finite number');
  }
  const peer = input.getPeer();
  if (peer === null) return null;
  let resolution: ControlRuntimeCredentialProxyFenceScope | null;
  try {
    resolution = await withCallScope(
      {
        deadlineAt: Date.now() + timeoutMs,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
      () => (input.getPeer() ?? peer).getRuntimeCredentialProxyFence(input.request)
    );
  } catch (error) {
    logRuntimeProxyFenceFailure({ ...input.correlation, stage: 'sandbox_rpc_failed' });
    throw new RuntimeProxyFenceTransportError(error);
  }
  if (resolution === null) return null;
  if (resolution.scopeViewUnavailable !== undefined) {
    // Security: a mismatched or missing canonical grant must never serve the scope view.
    logRuntimeProxyFenceFailure({
      ...input.correlation,
      allocationId: resolution.allocationId,
      stage: resolution.scopeViewUnavailable,
    });
    throw new RuntimeProxyScopeViewDenialError(resolution.scopeViewUnavailable);
  }
  const { scopeView, verifiedAllocationId, ...fence } = resolution;
  return {
    fence,
    ...(scopeView === undefined ? {} : { scopeView }),
    ...(verifiedAllocationId === fence.allocationId ? { verifiedAllocationId } : {}),
  };
}
