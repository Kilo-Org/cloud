/**
 * Queue a user message on an existing control-plane session.
 *
 * Shared by current follow-up admission and the retained split public
 * endpoints. Prepared initial replay is isolated in
 * `prepared-session-admission`.
 *
 * Returns the explicitly compatibility-projected public acknowledgment shape.
 */
import { TRPCError } from '@trpc/server';
import { createDOReplayBudget, type DOReplayBudget } from '../utils/do-replay-budget.js';

import type {
  QueueExecutionTurnCommand,
  SessionMessageAdmissionResult,
} from '../execution/types.js';
import {
  isRetryableResultCode,
  type RetryableResultCode,
} from '../shared/retryable-result-codes.js';
import type { SessionId } from '../types/ids.js';
import type { Env } from '../types.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { QueueAckResponse } from '../router/schemas.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { SessionRuntimeAuthorizationStatus } from '../control-plane/session/session-do.js';
import { QUEUED_MESSAGE_LIMIT } from '../control-plane/session/messages.js';
import {
  buildControlPlaneMessagePayload,
  ControlPlaneMessageInputError,
} from './control-plane-session-input.js';
import type { ControlPlanePromptPayload } from '../shared/control-plane-protocol.js';
import {
  assertPrefetchedMetadataIdentity,
  preflightExistingPromptModel,
  preflightSessionRuntime,
} from './model-preflight.js';
import { sendSessionDO } from './session-send-rpc.js';
import { readSessionDO } from './session-read-rpc.js';
import {
  createRuntimeAuthorization,
  RuntimeAuthorizationRevokedError,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import { readCloudAgentNextSecret, secretReadFailure } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { fetchSessionMetadata } from './metadata.js';
import jwt from 'jsonwebtoken';
import { logRuntimeAuthorizationDiagnostic } from './runtime-authorization-diagnostics.js';
import { runtimeAuthorizationLifetime } from './runtime-authorization-lifetime.js';
import {
  invalidateWorkspaceAuthorityStatus,
  renewWorkspaceAuthorityForUserSend,
} from './workspace-authority-renewal.js';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { assertSandboxV1Enabled, assertWorkspaceEntitled } from '../v1/admission.js';
import { V1Failure, invalid } from '../v1/errors.js';
import { requireSandbox } from '../v1/workspaces.js';
import { ISOLATED_REPOSITORY_MODEL } from '../kilo/isolated-repository-gateway.js';

export { assertPrefetchedMetadataIdentity } from './model-preflight.js';

type AdmissionFailureCode = Extract<SessionMessageAdmissionResult, { success: false }>['code'];
type NonTransientExecutionCode = Exclude<AdmissionFailureCode, RetryableResultCode>;

type TRPCCodeName = ConstructorParameters<typeof TRPCError>[0]['code'];

const ADMISSION_CODE_TO_TRPC: Record<NonTransientExecutionCode, TRPCCodeName> = {
  NOT_FOUND: 'NOT_FOUND',
  BAD_REQUEST: 'BAD_REQUEST',
  FORBIDDEN: 'FORBIDDEN',
  MODEL_VALIDATION_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  PAYMENT_REQUIRED: 'PAYMENT_REQUIRED',
  COMPUTE_STOPPING: 'CONFLICT',
  BILLING_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  PENDING_QUEUE_FULL: 'TOO_MANY_REQUESTS',
  INTERNAL: 'INTERNAL_SERVER_ERROR',
};

function isAdmissionFailureRetryable(code: AdmissionFailureCode): boolean {
  return (
    isRetryableResultCode(code) ||
    code === 'PENDING_QUEUE_FULL' ||
    code === 'INTERNAL' ||
    code === 'COMPUTE_STOPPING' ||
    code === 'BILLING_UNAVAILABLE' ||
    code === 'MODEL_VALIDATION_UNAVAILABLE'
  );
}

export function throwAdmissionError(
  result: Extract<SessionMessageAdmissionResult, { success: false }>
): never {
  const explicitlyRetryable = isAdmissionFailureRetryable(result.code);
  const code = isRetryableResultCode(result.code)
    ? 'SERVICE_UNAVAILABLE'
    : (ADMISSION_CODE_TO_TRPC[result.code] ?? 'INTERNAL_SERVER_ERROR');
  throw new TRPCError({
    code,
    message: result.error,
    cause: {
      error: result.code,
      message: result.error,
      retryable: explicitlyRetryable,
      ...(result.billingFailure ? { billingFailure: result.billingFailure } : {}),
    },
  });
}

/**
 * The public queue-full admission failure. One owner for the code and message:
 * the tRPC paths pass it to `throwAdmissionError` (429 `PENDING_QUEUE_FULL`),
 * and the Kilo facade returns it directly. The public queue-capacity limit and
 * error are kept by the execution brief's queue-capacity decision, recorded in
 * the ledger.
 */
export function pendingQueueFullAdmissionFailure(): Extract<
  SessionMessageAdmissionResult,
  { success: false }
> {
  return {
    success: false,
    code: 'PENDING_QUEUE_FULL',
    error: `Pending message queue is full (${QUEUED_MESSAGE_LIMIT})`,
  };
}

export type QueueMessageInput = {
  cloudAgentSessionId: string;
  unattendedMode?: 'pause' | 'fail';
} & QueueExecutionTurnCommand;

export type QueueMessageContext = {
  env: Env;
  replayBudget?: DOReplayBudget;
  /** The invocation's context, for a secret read's bundle revalidation. */
  executionCtx?: SecretsExecutionContext;
  userId: string;
  botId?: string;
  authToken?: string;
  botModelAuthorized?: boolean;
  utsWrite?: true | 'personal-runtime-control';
  /**
   * Verify the target Session DO's stored runtime authorization even when the
   * caller has no authToken or utsWrite (for example queue callbacks). Active and
   * legacy authorizations are admitted; revoked or expired ones are refused.
   */
  requireRuntimeAuthorization?: boolean;
  /** Already-fetched session metadata for this chat, reused by preflight and admission. */
  prefetchedMetadata?: SessionMetadata | null;
  /** The request's cancellation signal, when the caller has one. */
  signal?: AbortSignal;
  /**
   * Bot authorization already validated locally and still in flight. Prompt
   * admission overlaps it with the Wave A reads and checks it before any write.
   */
  pendingAuthorization?: Promise<void>;
  /**
   * Set only by `/v1` admission paths that already enforced sandbox-v1 rollout,
   * workspace entitlement, and the isolated-repository model policy.
   */
  sandboxV1AdmissionVerified?: boolean;
};

const V1_FAILURE_STATUS_TO_TRPC: Record<number, TRPCCodeName> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  402: 'PAYMENT_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  429: 'TOO_MANY_REQUESTS',
  503: 'SERVICE_UNAVAILABLE',
};

function withCallerReplayBudget(ctx: QueueMessageContext): QueueMessageContext {
  if (ctx.replayBudget !== undefined) return ctx;
  return { ...ctx, replayBudget: createDOReplayBudget(ctx.signal) };
}

function isSandboxV1Session(metadata: SessionMetadata): boolean {
  return (
    metadata.identity.createdOnPlatform === 'sandbox-v1' ||
    metadata.identity.billingOrigin === 'sandbox-v1'
  );
}

async function assertSandboxV1MessageAdmission(input: {
  env: Env;
  metadata: SessionMetadata;
  requestedModel: string | undefined;
}): Promise<void> {
  const principal = {
    userId: input.metadata.identity.userId,
    orgId: input.metadata.identity.orgId ?? null,
  };
  try {
    assertSandboxV1Enabled(input.env, principal);
    const worktreeId = input.metadata.workspace?.worktreeId;
    if (worktreeId === undefined) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'The workspace has no adopted placement',
      });
    }
    const handle = await requireSandbox(input.env, { principal }, worktreeId);
    const effectiveModel = input.requestedModel ?? input.metadata.agent?.model;
    if (
      handle.runtime?.workspace?.spec.repositoryPolicy === 'isolated-read-only' &&
      effectiveModel !== ISOLATED_REPOSITORY_MODEL
    ) {
      throw invalid(
        'unsupported_model',
        `Isolated repository sandboxes require ${ISOLATED_REPOSITORY_MODEL}`
      );
    }
    await assertWorkspaceEntitled(input.env, principal, handle.runtime?.workspace ?? null);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof V1Failure) {
      throw new TRPCError({
        code: V1_FAILURE_STATUS_TO_TRPC[error.status] ?? 'INTERNAL_SERVER_ERROR',
        message: error.message,
        cause: error,
      });
    }
    throw error;
  }
}

export type RuntimeAuthorizationInspection = {
  workspaceSessionId: string | undefined;
  decodedClaims: unknown;
  /** The active stored authorization id the Session DO confirmed, when any. */
  activeAuthorizationId?: string;
  /** Set when an expired stored authorization still carries the id to replace. */
  expectedOldId?: string;
};

export type RuntimeAuthorizationInspectionResolution =
  | { needsStatus: false; inspection: RuntimeAuthorizationInspection }
  | {
      needsStatus: true;
      claims: unknown;
      cloudAgentScoped: boolean;
      authToken: string | undefined;
    };

/**
 * Decides locally whether the caller's runtime-authorization status must be
 * read, so Wave A can start the single Session DO read only when it is needed.
 */
export function resolveRuntimeAuthorizationInspection(
  ctx: QueueMessageContext
): RuntimeAuthorizationInspectionResolution {
  const authToken = ctx.authToken;
  if (!authToken && !ctx.utsWrite && !ctx.requireRuntimeAuthorization) {
    return {
      needsStatus: false,
      inspection: { workspaceSessionId: undefined, decodedClaims: null },
    };
  }
  const claims = authToken ? jwt.decode(authToken) : null;
  const scoped = claims !== null && typeof claims === 'object';
  if (
    !ctx.utsWrite &&
    !ctx.requireRuntimeAuthorization &&
    (!scoped || !('aud' in claims || 'tokenPurpose' in claims || 'credentialExchange' in claims))
  ) {
    return {
      needsStatus: false,
      inspection: { workspaceSessionId: undefined, decodedClaims: claims },
    };
  }
  const cloudAgentScoped = scoped && 'cloudAgentAuthority' in claims;
  return { needsStatus: true, claims, cloudAgentScoped, authToken };
}

/**
 * Turns one stored runtime-authorization status into the inspection the send
 * stages consume, preserving the refusal and expiry rules in one place.
 */
export function interpretRuntimeAuthorizationStatus(
  cloudAgentSessionId: string,
  ctx: QueueMessageContext,
  state: SessionRuntimeAuthorizationStatus,
  resolution: Extract<RuntimeAuthorizationInspectionResolution, { needsStatus: true }>
): RuntimeAuthorizationInspection {
  const claims = resolution.claims;
  // `legacy` is a credential-compatibility status for a stored authorization,
  // not the retired `agent_*` session plane.
  if (state.state === 'legacy' || state.state === 'active') {
    return {
      workspaceSessionId: state.workspaceSessionId,
      decodedClaims: claims,
      ...(state.state === 'active' && state.id !== undefined
        ? { activeAuthorizationId: state.id }
        : {}),
    };
  }
  if (state.state === 'revoked') {
    logRuntimeAuthorizationDiagnostic(
      cloudAgentSessionId,
      'preflight',
      'stored_authorization_revoked'
    );
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
  }
  if (resolution.cloudAgentScoped || !resolution.authToken) {
    logRuntimeAuthorizationDiagnostic(cloudAgentSessionId, 'preflight', 'delegation_expired');
    if (ctx.utsWrite === 'personal-runtime-control') {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Runtime access expired. Your reply was not sent.',
      });
    }
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization expired' });
  }
  if (!state.id) return { workspaceSessionId: state.workspaceSessionId, decodedClaims: claims };
  return {
    workspaceSessionId: state.workspaceSessionId,
    decodedClaims: claims,
    expectedOldId: state.id,
  };
}

/**
 * Read-only half of runtime-authorization preflight: decides whether the send
 * may proceed on its current authorization, must recover an expired one, or is
 * refused. Performs no writes so it can run alongside the other Wave A reads.
 */
export async function inspectRuntimeAuthorizationStatus(
  cloudAgentSessionId: string,
  ctx: QueueMessageContext
): Promise<RuntimeAuthorizationInspection> {
  const resolution = resolveRuntimeAuthorizationInspection(ctx);
  if (!resolution.needsStatus) return resolution.inspection;
  const sessionId = cloudAgentSessionId as SessionId;
  const budget = ctx.replayBudget ?? createDOReplayBudget(ctx.signal);
  const state = await readSessionDO(
    ctx.env,
    ctx.userId,
    sessionId,
    'getRuntimeAuthorizationStatus',
    async stub => stub.getRuntimeAuthorizationStatus(),
    budget
  );
  return interpretRuntimeAuthorizationStatus(cloudAgentSessionId, ctx, state, resolution);
}

/**
 * Write half of runtime-authorization preflight: when inspection found an
 * expired stored authorization, mints and commits its replacement. Reuses the
 * metadata already validated by the Wave A read instead of fetching it again.
 */
export async function completeRuntimeAuthorizationRecovery(
  cloudAgentSessionId: string,
  ctx: QueueMessageContext,
  inspection: RuntimeAuthorizationInspection,
  validatedMetadata?: SessionMetadata | null
): Promise<void> {
  if (inspection.expectedOldId === undefined) return;
  const metadata =
    validatedMetadata !== undefined
      ? validatedMetadata
      : ctx.prefetchedMetadata !== undefined
        ? ctx.prefetchedMetadata
        : await fetchSessionMetadata(ctx.env, ctx.userId, cloudAgentSessionId);
  if (!metadata || metadata.identity.userId !== ctx.userId) return;
  const authToken = ctx.authToken;
  if (!authToken) return;
  const sessionId = cloudAgentSessionId as SessionId;
  const secret = await readCloudAgentNextSecret(ctx.env, 'NEXTAUTH_SECRET', ctx.executionCtx).catch(
    (error: unknown) => {
      if (secretReadFailure(error)?.retryable) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Authentication temporarily unavailable',
        });
      }
      return null;
    }
  );
  if (!secret)
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Authentication unavailable' });
  const created = await createRuntimeAuthorization({
    token: authToken,
    secret,
    connectionString: ctx.env.HYPERDRIVE.connectionString,
    resourceKind: 'cloud-agent-next',
    resourceId: metadata.identity.sessionId,
    environment: resolveRuntimeEnvironment(ctx.env.ENVIRONMENT),
    ...runtimeAuthorizationLifetime(ctx.env),
    audienceMode: 'per-destination',
    onAdmissionRejected: reason =>
      logRuntimeAuthorizationDiagnostic(cloudAgentSessionId, 'admission', reason),
    ...(metadata.identity.orgId ? { organizationId: metadata.identity.orgId } : {}),
    onBindingRejected: reason =>
      logRuntimeAuthorizationDiagnostic(cloudAgentSessionId, 'preflight', reason),
  }).catch((error: unknown) => {
    if (error instanceof RuntimeAuthorizationRevokedError) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
    }
    throw error;
  });
  const runtimeAuthorizationSeal = await sealRuntimeAuthorization(created.authorization, secret);
  const result = await getSandboxSessionStub(
    ctx.env,
    ctx.userId,
    sessionId
  ).recoverExpiredRuntimeAuthorization({
    ownerId: ctx.userId,
    expectedOldId: inspection.expectedOldId,
    runtimeAuthorizationSeal,
    runtimeToken: created.tokens['kilo-api'],
    runtimeTokens: created.tokens,
  });
  if (result.status === 'denied') {
    logRuntimeAuthorizationDiagnostic(cloudAgentSessionId, 'preflight', 'recovery_denied');
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
  }
  if (result.status === 'unavailable') {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Authentication temporarily unavailable',
    });
  }
  if (result.status === 'busy' || result.status === 'retry') {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Runtime authorization recovery is waiting for the session runtime to become idle',
    });
  }
  // Recovering the chat's authorization may let its workspace renew, so a cached
  // workspace description must not suppress that fresh check.
  if (inspection.workspaceSessionId !== undefined) {
    invalidateWorkspaceAuthorityStatus(ctx.userId, inspection.workspaceSessionId);
  }
}

/**
 * Checks this chat's own runtime authorization and recovers it when it has
 * expired. A user send then also renews its workspace's expired Cloud Agent
 * authority; the chat's authorization never stands in for the workspace's.
 */
export async function preflightRuntimeAuthorizationRecovery(
  cloudAgentSessionId: string,
  ctx: QueueMessageContext
): Promise<void> {
  assertPrefetchedMetadataIdentity(ctx.prefetchedMetadata, ctx.userId, cloudAgentSessionId);
  const inspection = await inspectRuntimeAuthorizationStatus(cloudAgentSessionId, ctx);
  await completeRuntimeAuthorizationRecovery(cloudAgentSessionId, ctx, inspection);
  await renewWorkspaceAuthorityForUserSend({
    env: ctx.env,
    ctx: ctx.executionCtx,
    userId: ctx.userId,
    authToken: ctx.authToken,
    decodedClaims: inspection.decodedClaims,
    workspaceSessionId: inspection.workspaceSessionId,
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
  });
}

/**
 * Projects durable admission into the public compatibility response, including
 * `delivery: 'sent'` for accepted replays.
 */
export function projectAdmissionToPublicAck(
  sessionId: SessionId,
  result: Extract<SessionMessageAdmissionResult, { success: true }>
): QueueAckResponse {
  return {
    cloudAgentSessionId: sessionId,
    status: 'started',
    streamUrl: `/stream?cloudAgentSessionId=${sessionId}`,
    messageId: result.messageId,
    delivery: result.compatibilityDelivery,
  };
}

export type ContinuationPreflightReads = {
  metadata: SessionMetadata | null | undefined;
  runtimeAuthorization: RuntimeAuthorizationInspection;
};

/**
 * Runs the continuation's write and validation stages after the read-only
 * Wave A checks have all settled: recovers an expired runtime authorization,
 * then overlaps optional workspace authority renewal with model preflight
 * before admitting the turn.
 */
export async function preflightAndAdmitContinuation<T>(
  input: QueueMessageInput,
  ctx: QueueMessageContext,
  procedure: string,
  admit: (input: QueueMessageInput, ctx: QueueMessageContext) => Promise<T>,
  reads: ContinuationPreflightReads
): Promise<T> {
  const effectiveCtx = withCallerReplayBudget(ctx);
  const metadata = reads.metadata !== undefined ? reads.metadata : effectiveCtx.prefetchedMetadata;
  if (!ctx.sandboxV1AdmissionVerified && metadata != null && isSandboxV1Session(metadata)) {
    await assertSandboxV1MessageAdmission({
      env: ctx.env,
      metadata,
      requestedModel: input.agent?.model,
    });
  }
  await completeRuntimeAuthorizationRecovery(
    input.cloudAgentSessionId,
    effectiveCtx,
    reads.runtimeAuthorization,
    metadata
  );
  const renewal = renewWorkspaceAuthorityForUserSend({
    env: effectiveCtx.env,
    ctx: effectiveCtx.executionCtx,
    userId: effectiveCtx.userId,
    authToken: effectiveCtx.authToken,
    decodedClaims: reads.runtimeAuthorization.decodedClaims,
    workspaceSessionId: reads.runtimeAuthorization.workspaceSessionId,
    ...(effectiveCtx.signal === undefined ? {} : { signal: effectiveCtx.signal }),
  });
  const modelPreflight = effectiveCtx.botModelAuthorized
    ? Promise.resolve()
    : preflightExistingPromptModel({
        env: effectiveCtx.env,
        ctx: effectiveCtx.executionCtx,
        userId: effectiveCtx.userId,
        cloudAgentSessionId: input.cloudAgentSessionId,
        requestedModel: input.agent?.model,
        procedure,
        replayBudget: effectiveCtx.replayBudget,
        ...(metadata === undefined ? {} : { metadata }),
        ...(reads.runtimeAuthorization.activeAuthorizationId === undefined
          ? {}
          : { activeRuntimeAuthorizationId: reads.runtimeAuthorization.activeAuthorizationId }),
      });
  const [renewalResult, modelResult] = await Promise.allSettled([renewal, modelPreflight]);
  // Preserve serial precedence: a workspace-authority renewal failure ran
  // before model validation, so it still wins when both reject.
  if (renewalResult.status === 'rejected') throw renewalResult.reason;
  if (modelResult.status === 'rejected') throw modelResult.reason;
  return admit(
    input,
    metadata === undefined ? effectiveCtx : { ...effectiveCtx, prefetchedMetadata: metadata }
  );
}

export async function preflightAndAdmitPromptMessage<T>(
  input: QueueMessageInput,
  ctx: QueueMessageContext,
  procedure: string,
  admit: (input: QueueMessageInput, ctx: QueueMessageContext) => Promise<T>
): Promise<T> {
  const effectiveCtx = withCallerReplayBudget(ctx);
  const prefetched = effectiveCtx.prefetchedMetadata;
  const authorizationResult = effectiveCtx.pendingAuthorization?.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error })
  );
  assertPrefetchedMetadataIdentity(prefetched, effectiveCtx.userId, input.cloudAgentSessionId);
  const [metadataResult, statusResult, authResult] = await Promise.allSettled([
    preflightSessionRuntime({
      env: effectiveCtx.env,
      ctx: effectiveCtx.executionCtx,
      userId: effectiveCtx.userId,
      cloudAgentSessionId: input.cloudAgentSessionId,
      procedure,
      replayBudget: effectiveCtx.replayBudget,
      ...(prefetched === undefined ? {} : { metadata: prefetched }),
    }),
    inspectRuntimeAuthorizationStatus(input.cloudAgentSessionId, effectiveCtx),
    authorizationResult ?? Promise.resolve({ ok: true as const }),
  ]);
  if (authResult.status === 'rejected') throw authResult.reason;
  if (!authResult.value.ok) throw authResult.value.error;
  if (metadataResult.status === 'rejected') throw metadataResult.reason;
  if (statusResult.status === 'rejected') throw statusResult.reason;
  return preflightAndAdmitContinuation(input, effectiveCtx, procedure, admit, {
    metadata: metadataResult.value,
    runtimeAuthorization: statusResult.value,
  });
}

export function preflightAndQueuePromptMessage(
  input: QueueMessageInput,
  ctx: QueueMessageContext,
  procedure: string
): Promise<QueueAckResponse> {
  return preflightAndAdmitPromptMessage(input, ctx, procedure, queueControlPlaneMessage);
}

/**
 * Admits a control-plane message through the V2 Session DO `send` RPC. The
 * Worker owns resolving the effective agent and materializing attachments,
 * because the V2 protocol admits a fully-resolved intent. The public
 * acknowledgment keeps its compatibility shape: durable admission is `queued`.
 */
async function queueControlPlaneMessage(
  input: QueueMessageInput,
  ctx: QueueMessageContext
): Promise<QueueAckResponse> {
  const sessionId = input.cloudAgentSessionId as SessionId;
  const metadata =
    ctx.prefetchedMetadata !== undefined
      ? ctx.prefetchedMetadata
      : await fetchSessionMetadata(
          ctx.env,
          ctx.userId,
          sessionId,
          ctx.replayBudget ?? createDOReplayBudget(ctx.signal)
        );
  if (!metadata) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
  }
  let payload: ControlPlanePromptPayload;
  try {
    payload = await buildControlPlaneMessagePayload({
      env: ctx.env,
      ctx: ctx.executionCtx,
      userId: ctx.userId,
      sessionId,
      metadata,
      turn: input.turn,
      ...(input.finalization === undefined ? {} : { finalization: input.finalization }),
      ...(input.agent === undefined ? {} : { agentOverride: input.agent }),
      ...(input.turn.id === undefined || input.turn.id === null
        ? {}
        : { messageId: input.turn.id }),
    });
  } catch (error) {
    if (error instanceof ControlPlaneMessageInputError) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: error.detail });
    }
    throw error;
  }
  // Callers that bypass prompt or continuation preflight still get a budget
  // here, so the send keeps its default call deadline and idempotent replay.
  const result = await sendSessionDO(
    ctx.env,
    ctx.userId,
    sessionId,
    {
      ...payload,
      ...(input.unattendedMode === undefined ? {} : { unattendedMode: input.unattendedMode }),
    },
    ctx.replayBudget ?? createDOReplayBudget(ctx.signal)
  );
  if (result.type === 'session-not-found') {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
  }
  if (result.type === 'queue-full') {
    throwAdmissionError(pendingQueueFullAdmissionFailure());
  }
  if (result.type === 'bot-runtime-stopped') {
    throwAdmissionError({ success: false, code: 'FORBIDDEN', error: 'Bot runtime stopped' });
  }
  return {
    cloudAgentSessionId: sessionId,
    status: 'started',
    streamUrl: `/stream?cloudAgentSessionId=${sessionId}`,
    messageId: payload.messageId,
    delivery: 'queued',
  };
}
