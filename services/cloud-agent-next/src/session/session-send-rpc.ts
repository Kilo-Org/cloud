/**
 * One Session DO `send` call, with at most one replay of a confirmed platform
 * failure. A Durable Object reset that reaches the caller leaves the write
 * outcome unknown: the message may already be queued. `send` admits a message
 * idempotently, so repeating the same payload rewrites nothing and returns the
 * stored result. The replay runs only inside the caller's added-wait budget.
 */
import { TRPCError } from '@trpc/server';
import type { ControlPlaneSendResult } from '../control-plane/session/session-do.js';
import { logger } from '../logger.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { ControlPlanePromptPayload } from '../shared/control-plane-protocol.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import type { Env } from '../types.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';

/** The answer when neither the send nor its replay reached a definite outcome. */
export const UNCONFIRMED_MESSAGE_SEND_MESSAGE = 'Message delivery could not be confirmed';

export type SessionSendEnv = Pick<
  Env,
  'SANDBOX_SESSION' | 'ENVIRONMENT' | 'DEV_FAULT_SESSION_SEND_RESET'
>;

function unconfirmedMessageSend(cause: unknown): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
    cause: { error: 'SERVICE_UNAVAILABLE', retryable: true, cause },
  });
}

export async function sendSessionDO(
  env: SessionSendEnv,
  userId: string,
  sessionId: string,
  intent: ControlPlanePromptPayload,
  budget: DOReplayBudget
): Promise<ControlPlaneSendResult> {
  // Development-only fault seam: raise the platform reset at the caller boundary
  // after a real send resolves, so the replay and the refusal can be exercised
  // locally. A fault thrown inside the DO arrives `remote` and is not replayed.
  const forcedResets =
    env.ENVIRONMENT === 'development'
      ? env.DEV_FAULT_SESSION_SEND_RESET === 'twice'
        ? 2
        : env.DEV_FAULT_SESSION_SEND_RESET === 'once'
          ? 1
          : 0
      : 0;
  let sent = 0;
  // A stub that threw may stay broken, so every attempt gets a fresh one.
  const send = async (): Promise<ControlPlaneSendResult> => {
    const result = await getSandboxSessionStub(env, userId, sessionId).send(intent);
    if (sent++ < forcedResets) {
      throw new Error('Durable Object reset because its code was updated.');
    }
    return result;
  };
  try {
    return await send();
  } catch (error) {
    const rejectedAt = Date.now();
    const cfKind = confirmedTransientCloudflareErrorKind(error);
    if (!cfKind) throw error;

    const replay = await budget.replay(send, rejectedAt);
    const log = logger.withFields({
      event: 'session_send_rpc_replay',
      rpcMethod: 'send',
      cfKind,
      outcome: replay.outcome,
      addedWaitMs: replay.addedWaitMs,
    });
    if (replay.outcome === 'recovered') {
      log.info('Session send replay recovered');
      return replay.value;
    }
    log.warn('Session send replay did not recover');
    throw unconfirmedMessageSend(replay.cause ?? error);
  }
}
