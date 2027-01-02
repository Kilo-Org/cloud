import { TRPCError } from '@trpc/server';
import {
  isDurableObjectRetryDeadline,
  isTransientDurableObjectFailure,
  withCallScope,
} from '@kilocode/worker-utils';
import { assertKiloModelAvailable } from '../model-validation.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { modelValidationAudience } from '../model-validation-audience.js';
import type { CloudAgentSessionState, PersistenceEnv } from '../persistence/types.js';
import type { RuntimeTokenPreflightOutcome } from '../control-plane/session/session-do.js';
import { fetchSessionMetadata } from './metadata.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';
import { hasModernRuntimeAuthorization } from './runtime-authorization-persistence.js';
import { retiredRuntimeMessage } from '../persistence/session-metadata.js';
import { secretReadFailure } from '../secrets.js';

export const MODEL_PREFLIGHT_RPC_TIMEOUT_MS = 5_000;

type StoredSessionPreflightInput = {
  env: PersistenceEnv;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  cloudAgentSessionId: string;
  procedure: string;
  replayBudget?: DOReplayBudget;
  /** The request's cancellation signal, when the caller has one. */
  signal?: AbortSignal;
  /** Already-fetched session metadata to reuse; null means the session is known to be missing. */
  metadata?: CloudAgentSessionState | null;
};

function modelAvailabilityUnavailable(cause?: unknown): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Could not check model availability for this session',
    ...(cause === undefined ? {} : { cause }),
  });
}

function combinedPreflightSignal(input: StoredSessionPreflightInput): AbortSignal | undefined {
  const signals = [...new Set([input.signal, input.replayBudget?.signal])].filter(
    (candidate): candidate is AbortSignal => candidate !== undefined
  );
  return signals.length === 0
    ? undefined
    : signals.length === 1
      ? signals[0]
      : AbortSignal.any(signals);
}

function preflightCallSignal(input: StoredSessionPreflightInput): {
  signal?: AbortSignal;
  deadlineAt: number;
} {
  const signal = combinedPreflightSignal(input);
  return {
    ...(signal === undefined ? {} : { signal }),
    deadlineAt: Math.min(
      Date.now() + MODEL_PREFLIGHT_RPC_TIMEOUT_MS,
      input.replayBudget?.callerDeadlineAt ?? Number.POSITIVE_INFINITY
    ),
  };
}

type ExistingPromptModelPreflightInput = StoredSessionPreflightInput & {
  requestedModel?: string;
};

export function assertPrefetchedMetadataIdentity(
  metadata: CloudAgentSessionState | null | undefined,
  userId: string,
  sessionId: string
): void {
  if (metadata == null) return;
  if (metadata.identity.userId !== userId || metadata.identity.sessionId !== sessionId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session metadata identity mismatch' });
  }
}

async function fetchSessionMetadataWithSignal(
  input: StoredSessionPreflightInput
): Promise<CloudAgentSessionState | null> {
  const read = () =>
    fetchSessionMetadata(input.env, input.userId, input.cloudAgentSessionId, input.replayBudget);
  const signal = combinedPreflightSignal(input);
  if (signal === undefined) return await read();
  // The metadata RPC already honors the replay budget's signal, which is the
  // combined signal whenever the caller shares it with the budget.
  if (signal === input.replayBudget?.signal) return await read();
  if (signal.aborted) throw modelAvailabilityUnavailable(signal.reason);
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([read(), cancelled.promise]);
  } catch (error: unknown) {
    if (signal.aborted) throw modelAvailabilityUnavailable(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function validateSessionMetadata(
  metadata: CloudAgentSessionState | null,
  input: { userId: string; cloudAgentSessionId: string }
): CloudAgentSessionState {
  if (!metadata) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
  }
  assertPrefetchedMetadataIdentity(metadata, input.userId, input.cloudAgentSessionId);
  const retiredReason = retiredRuntimeMessage(metadata);
  if (retiredReason !== null) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: retiredReason });
  }
  return metadata;
}

async function requireSessionMetadata(
  input: StoredSessionPreflightInput
): Promise<CloudAgentSessionState> {
  const raw =
    input.metadata !== undefined ? input.metadata : await fetchSessionMetadataWithSignal(input);
  return validateSessionMetadata(raw, input);
}

export async function preflightSessionRuntime(
  input: StoredSessionPreflightInput
): Promise<CloudAgentSessionState | undefined> {
  return await requireSessionMetadata(input);
}

async function assertModelFromStoredContext(
  input: StoredSessionPreflightInput,
  metadata: CloudAgentSessionState,
  submittedModel: string | undefined
): Promise<void> {
  // A stored UTS delegation or bot runtime lease permits inference only. The gateway checks
  // model policy on every inference; neither may be presented to the model-catalog path.
  if (metadata.auth.runtimeCredentialKind === 'uts-inference' || metadata.auth.botRuntime === true)
    return;
  let token = metadata.auth.kilocodeToken;
  if (metadata.auth.factoryGrantId !== undefined || hasModernRuntimeAuthorization(metadata)) {
    // The owning DO renews short-lived backing tokens within the existing delegation.
    const destination = modelValidationAudience(input.env, metadata.identity.orgId);
    const callScope = preflightCallSignal(input);
    let outcome: RuntimeTokenPreflightOutcome;
    try {
      outcome = await withCallScope<RuntimeTokenPreflightOutcome>(callScope, async () =>
        getSandboxSessionStub(input.env, input.userId, input.cloudAgentSessionId).getRuntimeToken(
          destination,
          'return-revoked'
        )
      );
    } catch (error: unknown) {
      if (callScope.signal?.aborted || isDurableObjectRetryDeadline(error)) {
        throw modelAvailabilityUnavailable(error);
      }
      if (secretReadFailure(error)?.retryable) {
        throw modelAvailabilityUnavailable(error);
      }
      if (!isTransientDurableObjectFailure(error)) throw error;
      throw modelAvailabilityUnavailable(error);
    }
    if (typeof outcome === 'object' && outcome?.type === 'unavailable') {
      throw modelAvailabilityUnavailable();
    }
    if (!outcome || typeof outcome !== 'string') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          typeof outcome === 'object' && outcome?.type === 'revoked'
            ? 'Runtime authorization denied'
            : 'Model catalog authentication unavailable',
      });
    }
    token = outcome;
  }
  await assertKiloModelAvailable({
    env: input.env,
    ctx: input.ctx,
    submittedModel,
    originalToken: token,
    originalOrganizationId: metadata.identity.orgId,
    createdOnPlatform: metadata.identity.createdOnPlatform,
    procedure: input.procedure,
  });
}

export async function preflightExistingPromptModel(
  input: ExistingPromptModelPreflightInput
): Promise<void> {
  const metadata = await requireSessionMetadata(input);
  await assertModelFromStoredContext(
    input,
    metadata,
    input.requestedModel ?? metadata.agent?.model
  );
}

export async function preflightPreparedInitialPromptModel(
  input: StoredSessionPreflightInput
): Promise<void> {
  const metadata = await requireSessionMetadata(input);
  const turn = metadata.initialMessage?.turn;
  // Only a model the caller's organization catalogue makes available may serve a
  // session. A command turn generates nothing at create time, so no model check
  // applies here; the AI gateway enforces the requirement for the session at
  // inference time (`resolveProviderAndPolicy` -> `getEffectiveModelDecision`).
  if (turn?.type === 'command') return;
  // Admission retains the existing `No prompt provided` error for incomplete legacy metadata.
  if (turn?.type !== 'prompt' && metadata.initialMessage?.prompt === undefined) return;
  await assertModelFromStoredContext(input, metadata, metadata.agent?.model);
}
