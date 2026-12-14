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
import { getSandboxSessionStub, type SessionStubEnv } from '../sandbox-session/session-stub.js';
import type { ControlPlanePromptPayload } from '../shared/control-plane-protocol.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';

/** The answer when neither the send nor its replay reached a definite outcome. */
export const UNCONFIRMED_MESSAGE_SEND_MESSAGE = 'Message delivery could not be confirmed';

function unconfirmedMessageSend(cause: unknown): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
    cause: { error: 'SERVICE_UNAVAILABLE', retryable: true, cause },
  });
}

export async function sendSessionDO(
  env: SessionStubEnv,
  userId: string,
  sessionId: string,
  intent: ControlPlanePromptPayload,
  budget: DOReplayBudget
): Promise<ControlPlaneSendResult> {
  // A stub that threw may stay broken, so every attempt gets a fresh one.
  const send = (): Promise<ControlPlaneSendResult> =>
    getSandboxSessionStub(env, userId, sessionId).send(intent);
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
