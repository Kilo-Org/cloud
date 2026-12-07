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
import type { DOReplayBudget } from '../utils/do-replay-budget.js';

import type {
  QueueExecutionTurnCommand,
  SessionMessageAdmissionResult,
  RetryableResultCode,
} from '../execution/types.js';
import type { SessionId } from '../types/ids.js';
import type { Env } from '../types.js';
import type { QueueAckResponse } from '../router/schemas.js';
import { withDORetry } from '../utils/do-retry.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type {
  ControlPlaneSendResult,
  SandboxSessionV2,
} from '../control-plane/session/session-do.js';
import { QUEUED_MESSAGE_LIMIT } from '../control-plane/session/messages.js';
import {
  buildControlPlaneMessagePayload,
  ControlPlaneMessageInputError,
} from './control-plane-session-input.js';
import type { ControlPlanePromptPayload } from '../shared/control-plane-protocol.js';
import { preflightExistingPromptModel, preflightSessionRuntime } from './model-preflight.js';
import {
  createRuntimeAuthorization,
  RuntimeAuthorizationRevokedError,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import { readCloudAgentNextSecret } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { fetchSessionMetadata } from './metadata.js';
import jwt from 'jsonwebtoken';
import {
  logRuntimeAuthorizationDiagnostic,
  type RuntimeAuthorizationDiagnosticPolicy,
} from './runtime-authorization-diagnostics.js';
import { runtimeAuthorizationLifetime } from './runtime-authorization-lifetime.js';
import { runtimeTokenAudienceMode } from './runtime-authorization-persistence.js';
import { renewWorkspaceAuthorityForUserSend } from './workspace-authority-renewal.js';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';

/** Retryable error codes that should map to 503 Service Unavailable. */
const RETRYABLE_CODES: readonly RetryableResultCode[] = [
  'SANDBOX_CONNECT_FAILED',
  'WORKSPACE_SETUP_FAILED',
  'KILO_SERVER_FAILED',
  'WRAPPER_START_FAILED',
  'WRAPPER_FINALIZING',
] as const;

function isRetryableCode(code: string): code is RetryableResultCode {
  return RETRYABLE_CODES.includes(code as RetryableResultCode);
}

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
    isRetryableCode(code) ||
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
  const code = isRetryableCode(result.code)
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
  /** A hosted CLI send logs runtime-authorization diagnostics without identifiers. */
  runtimeAuthorizationDiagnostics?: RuntimeAuthorizationDiagnosticPolicy;
};

/**
 * Checks this chat's own runtime authorization and recovers it when it has
 * expired. A user send then also renews its workspace's expired Cloud Agent
 * authority; the chat's authorization never stands in for the workspace's.
 */
export async function preflightRuntimeAuthorizationRecovery(
  cloudAgentSessionId: string,
  ctx: QueueMessageContext
): Promise<void> {
  const workspaceSessionId = await preflightChatRuntimeAuthorization(cloudAgentSessionId, ctx);
  await renewWorkspaceAuthorityForUserSend({
    env: ctx.env,
    ctx: ctx.executionCtx,
    userId: ctx.userId,
    authToken: ctx.authToken,
    workspaceSessionId,
    diagnosticPolicy: ctx.runtimeAuthorizationDiagnostics,
  });
}

/** Returns the chat's workspace when the send may proceed on its authorization. */
async function preflightChatRuntimeAuthorization(
  cloudAgentSessionId: string,
  ctx: QueueMessageContext
): Promise<string | undefined> {
  const authToken = ctx.authToken;
  if (!authToken && !ctx.utsWrite) return;
  const claims = authToken ? jwt.decode(authToken) : null;
  const scoped = claims !== null && typeof claims === 'object';
  if (
    !ctx.utsWrite &&
    (!scoped || !('aud' in claims || 'tokenPurpose' in claims || 'credentialExchange' in claims))
  ) {
    return;
  }
  const cloudAgentScoped = scoped && 'cloudAgentAuthority' in claims;
  const sessionId = cloudAgentSessionId as SessionId;
  const state = await withDORetry(
    () => getSandboxSessionStub(ctx.env, ctx.userId, sessionId),
    target => target.getRuntimeAuthorizationStatus(),
    'getRuntimeAuthorizationStatus'
  );
  // `legacy` is a credential-compatibility status for a stored authorization,
  // not the retired `agent_*` session plane.
  if (state.state === 'legacy' || state.state === 'active') return state.workspaceSessionId;
  if (state.state === 'revoked') {
    logRuntimeAuthorizationDiagnostic(
      cloudAgentSessionId,
      'preflight',
      'stored_authorization_revoked',
      ctx.runtimeAuthorizationDiagnostics
    );
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
  }
  if (cloudAgentScoped || !authToken) {
    logRuntimeAuthorizationDiagnostic(
      cloudAgentSessionId,
      'preflight',
      'delegation_expired',
      ctx.runtimeAuthorizationDiagnostics
    );
    if (ctx.utsWrite === 'personal-runtime-control') {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Runtime access expired. Your reply was not sent.',
      });
    }
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization expired' });
  }
  if (!state.id) return state.workspaceSessionId;
  const expectedOldId = state.id;
  const metadata = await fetchSessionMetadata(ctx.env, ctx.userId, cloudAgentSessionId);
  if (!metadata || metadata.identity.userId !== ctx.userId) return state.workspaceSessionId;
  const secret = await readCloudAgentNextSecret(ctx.env, 'NEXTAUTH_SECRET', ctx.executionCtx).catch(
    () => null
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
    audienceMode: runtimeTokenAudienceMode(ctx.env),
    onAdmissionRejected: reason =>
      logRuntimeAuthorizationDiagnostic(
        cloudAgentSessionId,
        'admission',
        reason,
        ctx.runtimeAuthorizationDiagnostics
      ),
    ...(metadata.identity.orgId ? { organizationId: metadata.identity.orgId } : {}),
    onBindingRejected: reason =>
      logRuntimeAuthorizationDiagnostic(
        cloudAgentSessionId,
        'preflight',
        reason,
        ctx.runtimeAuthorizationDiagnostics
      ),
  }).catch((error: unknown) => {
    if (error instanceof RuntimeAuthorizationRevokedError) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
    }
    throw error;
  });
  const runtimeAuthorizationSeal = await sealRuntimeAuthorization(created.authorization, secret);
  const result = await withDORetry(
    () => getSandboxSessionStub(ctx.env, ctx.userId, sessionId),
    target =>
      target.recoverExpiredRuntimeAuthorization({
        ownerId: ctx.userId,
        expectedOldId,
        runtimeAuthorizationSeal,
        runtimeToken: created.tokens['kilo-api'],
        runtimeTokens: created.tokens,
      }),
    'recoverExpiredRuntimeAuthorization'
  );
  if (result.status === 'denied') {
    logRuntimeAuthorizationDiagnostic(
      cloudAgentSessionId,
      'preflight',
      'recovery_denied',
      ctx.runtimeAuthorizationDiagnostics
    );
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
  }
  if (result.status === 'busy' || result.status === 'retry') {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Runtime authorization recovery is waiting for the session runtime to become idle',
    });
  }
  return state.workspaceSessionId;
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

export async function preflightAndAdmitPromptMessage<T>(
  input: QueueMessageInput,
  ctx: QueueMessageContext,
  procedure: string,
  admit: (input: QueueMessageInput, ctx: QueueMessageContext) => Promise<T>
): Promise<T> {
  await preflightSessionRuntime({
    env: ctx.env,
    ctx: ctx.executionCtx,
    userId: ctx.userId,
    cloudAgentSessionId: input.cloudAgentSessionId,
    procedure,
    replayBudget: ctx.replayBudget,
  });
  await preflightRuntimeAuthorizationRecovery(input.cloudAgentSessionId, ctx);
  if (!ctx.botModelAuthorized) {
    await preflightExistingPromptModel({
      env: ctx.env,
      ctx: ctx.executionCtx,
      userId: ctx.userId,
      cloudAgentSessionId: input.cloudAgentSessionId,
      requestedModel: input.agent?.model,
      procedure,
      replayBudget: ctx.replayBudget,
    });
  }
  return admit(input, ctx);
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
  const metadata = await fetchSessionMetadata(ctx.env, ctx.userId, sessionId);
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
  const result = await withDORetry<DurableObjectStub<SandboxSessionV2>, ControlPlaneSendResult>(
    () => getSandboxSessionStub(ctx.env, ctx.userId, sessionId),
    stub => stub.send(payload),
    'send'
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
