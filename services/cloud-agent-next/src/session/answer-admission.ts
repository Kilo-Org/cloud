/**
 * Admission for an answer to a question or permission the session no longer
 * runs. A settled answer becomes a new Cloud Agent turn, so it must pass the
 * same payer balance and model preflight every prompt and command mutation
 * passes before it is queued. A session whose queue is already full reports the
 * same retryable capacity refusal a prompt reports, before any balance read.
 *
 * The Session DO decides whether the answer reaches a live turn or becomes a
 * continuation, and it owns the pending-interaction set. It therefore returns
 * the continuation intent instead of admitting it; this module runs the
 * preflight on the caller's identity and hands the preflighted intent back for
 * admission, where the DO rebuilds it and refuses if the session moved on.
 */
import type { BalanceOnlyResult } from '../balance-validation.js';
import { validateUtsWriteAdmission } from '../uts-write-admission.js';
import {
  validatePersonalRuntimeControlBalance,
  type PersonalRuntimeControlAuthority,
} from '../personal-runtime-control.js';
import {
  defaultValidatePromptBalance,
  type PromptBalanceParams,
  type ResolvedPayer,
} from './prompt-balance.js';
import type {} from '../control-plane/session/session-do.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { Env } from '../types.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { ControlPlaneAnswerReply } from '../shared/control-plane-protocol.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import { preflightSessionRuntime } from './model-preflight.js';
import {
  assertPrefetchedMetadataIdentity,
  inspectRuntimeAuthorizationStatus,
  preflightAndAdmitContinuation,
  type QueueMessageContext,
  type QueueMessageInput,
} from './queue-message.js';

type BalanceCheckResult =
  | { outcome: 'ok' }
  | { outcome: 'balance'; status: 402 | 404 | 500 | 503; message: string };

/** The payer balance preflight, injectable in tests exactly like the prompt route. */
export type AnswerBalancePreflight = (params: PromptBalanceParams) => Promise<BalanceOnlyResult>;

export type AnswerAdmissionDeps = {
  validatePromptBalance?: AnswerBalancePreflight;
};

export type AnswerAdmissionOutcome =
  | { outcome: 'sent' }
  /** Nothing waited on this interaction, or the session moved past it. */
  | { outcome: 'not_pending' }
  /** The pending queue cannot take the new turn; the interaction stays pending. */
  | { outcome: 'queue-full' }
  /** The payer balance refused the new turn; the interaction stays pending. */
  | { outcome: 'balance'; status: 402 | 404 | 500 | 503; message: string }
  /**
   * The interaction still waits, but this reply could not be taken: the live
   * route refused it, or the preflighted turn no longer matches the session. The
   * same reply succeeds once the route is back or the session settles again.
   * Clients must keep the interaction and offer a retry.
   */
  | { outcome: 'retryable' }
  /** The reply carries no text, so the interaction still waits for a real one. */
  | { outcome: 'invalid' }
  /** The caller holds no verified bearer, so the preflight cannot run. */
  | { outcome: 'unavailable' };

/**
 * Answers a question or permission. A live turn takes the answer directly in
 * the DO, with no preflight, because that turn is already paid for. A live
 * reply the route could not take, while the interaction still waits, comes back
 * retryable rather than terminal. A settled turn admits its continuation only
 * after the balance and model preflight, so a refusal leaves the interaction
 * pending and the user can retry it. A reply that carries no text returns
 * `invalid` before any preflight, because it would queue no turn.
 *
 * A preflight failure thrown by `preflightAndAdmitPromptMessage` propagates as
 * its `TRPCError`, so each caller projects it with the mapper it already uses
 * for prompts.
 */
export async function answerWithAdmission(params: {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken?: string;
  utsWriteBearer?: string;
  personalRuntimeControl?: PersonalRuntimeControlAuthority;
  cloudAgentSessionId: string;
  /**
   * The payer the caller resolved at its own session access gate. Omitted when
   * the caller runs no gate, so the preflight reads the payer itself.
   */
  resolvedPayer?: ResolvedPayer;
  /** Already-fetched session metadata for this chat, reused by preflight. */
  prefetchedMetadata?: SessionMetadata | null;
  reply: ControlPlaneAnswerReply;
  /**
   * Runs only when the reply would become a new billable turn. A surface uses it to require the
   * compute entitlement a billed turn needs, while a live answer stays available after the
   * entitlement ends because it queues nothing.
   */
  beforeContinuation?: () => Promise<void>;
  deps?: AnswerAdmissionDeps;
}): Promise<AnswerAdmissionOutcome> {
  const dispatch = await getSandboxSessionStub(
    params.env,
    params.userId,
    params.cloudAgentSessionId
  ).answer({ sessionId: params.cloudAgentSessionId, reply: params.reply });
  if (dispatch === 'sent') return { outcome: 'sent' };
  if (dispatch === 'retry') return { outcome: 'retryable' };
  if (dispatch === 'invalid') return { outcome: 'invalid' };
  if (dispatch === 'not_connected') return { outcome: 'not_pending' };
  if (dispatch.result === 'queue-full') return { outcome: 'queue-full' };
  await params.beforeContinuation?.();
  const { authToken, utsWriteBearer, resolvedPayer, personalRuntimeControl } = params;
  if (!personalRuntimeControl && !(utsWriteBearer && resolvedPayer) && !authToken) {
    return { outcome: 'unavailable' };
  }
  assertPrefetchedMetadataIdentity(
    params.prefetchedMetadata,
    params.userId,
    params.cloudAgentSessionId
  );
  const continuationCtx: QueueMessageContext = {
    env: params.env,
    executionCtx: params.ctx,
    userId: params.userId,
    authToken,
    ...(personalRuntimeControl
      ? { utsWrite: 'personal-runtime-control' }
      : utsWriteBearer !== undefined
        ? { utsWrite: true }
        : {}),
    ...(params.prefetchedMetadata === undefined
      ? {}
      : { prefetchedMetadata: params.prefetchedMetadata }),
  };

  let balancePreflight: Promise<BalanceCheckResult>;
  if (personalRuntimeControl) {
    balancePreflight = validatePersonalRuntimeControlBalance(
      params.env,
      personalRuntimeControl
    ).then((balance): BalanceCheckResult =>
      balance.success
        ? { outcome: 'ok' }
        : { outcome: 'balance', status: balance.status, message: balance.message }
    );
  } else if (utsWriteBearer && resolvedPayer) {
    balancePreflight = validateUtsWriteAdmission({
      env: params.env,
      bearer: utsWriteBearer,
      cloudAgentSessionId: params.cloudAgentSessionId,
      organizationId: resolvedPayer.organizationId,
      requiresBalance: true,
      modelId: dispatch.intent.agent?.model,
    }).then((admission): BalanceCheckResult =>
      admission.success
        ? { outcome: 'ok' }
        : {
            outcome: 'balance',
            status: admission.status === 403 ? 404 : admission.status,
            message: admission.message,
          }
    );
  } else if (authToken) {
    balancePreflight = (params.deps?.validatePromptBalance ?? defaultValidatePromptBalance)({
      env: params.env,
      ctx: params.ctx,
      authToken,
      userId: params.userId,
      cloudAgentSessionId: params.cloudAgentSessionId,
      resolvedPayer,
    }).then((balance): BalanceCheckResult =>
      balance.success
        ? { outcome: 'ok' }
        : { outcome: 'balance', status: balance.status, message: balance.message }
    );
  } else {
    return { outcome: 'unavailable' };
  }

  const [balanceResult, metadataResult, statusResult] = await Promise.allSettled([
    balancePreflight,
    preflightSessionRuntime({
      env: params.env,
      ctx: params.ctx,
      userId: params.userId,
      cloudAgentSessionId: params.cloudAgentSessionId,
      procedure: 'kilo.answer',
      ...(params.prefetchedMetadata === undefined ? {} : { metadata: params.prefetchedMetadata }),
    }),
    inspectRuntimeAuthorizationStatus(params.cloudAgentSessionId, continuationCtx),
  ]);
  // Preserve serial precedence: balance refusal wins, then metadata errors,
  // then read-only runtime-authorization refusals.
  if (balanceResult.status === 'rejected') throw balanceResult.reason;
  if (balanceResult.value.outcome === 'balance') return balanceResult.value;
  if (metadataResult.status === 'rejected') throw metadataResult.reason;
  if (statusResult.status === 'rejected') throw statusResult.reason;

  const intent = dispatch.intent;
  const input: QueueMessageInput = {
    cloudAgentSessionId: params.cloudAgentSessionId,
    turn: { type: 'prompt', prompt: intent.turn.prompt },
    agent: intent.agent,
    ...(intent.finalization === undefined ? {} : { finalization: intent.finalization }),
  };
  const admitted = await preflightAndAdmitContinuation(
    input,
    continuationCtx,
    'kilo.answer',
    () =>
      getSandboxSessionStub(
        params.env,
        params.userId,
        params.cloudAgentSessionId
      ).admitAnswerContinuation({
        sessionId: params.cloudAgentSessionId,
        reply: params.reply,
        intent,
      }),
    {
      metadata: metadataResult.value,
      runtimeAuthorization: statusResult.value,
    }
  );
  if (admitted === 'sent') return { outcome: 'sent' };
  if (admitted === 'queue-full') return { outcome: 'queue-full' };
  // The interaction still waits, but the preflighted turn no longer matches the
  // session: the same reply can be admitted after the session settles again.
  if (admitted === 'retry') return { outcome: 'retryable' };
  return { outcome: 'not_pending' };
}
