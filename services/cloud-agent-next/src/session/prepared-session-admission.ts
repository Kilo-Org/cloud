import { TRPCError } from '@trpc/server';
import type { QueueAckResponse } from '../router/schemas.js';
import type { Env } from '../types.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { SessionId } from '../types/ids.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';
import {
  buildControlPlaneMessagePayload,
  ControlPlaneMessageInputError,
} from './control-plane-session-input.js';
import { fetchSessionMetadata } from './metadata.js';
import { classifyStoredInitialTurn, initialTurnTerminalFailure } from './initial-turn-outcome.js';
import type {} from '../control-plane/session/session-do.js';
import type { MessageResultRPCResponse } from './message-result.js';
import { readSessionDO } from './session-read-rpc.js';
import { sendSessionDO } from './session-send-rpc.js';
import {
  pendingQueueFullAdmissionFailure,
  projectAdmissionToPublicAck,
  throwAdmissionError,
} from './queue-message.js';

export type PreparedInitialAdmissionInput = {
  cloudAgentSessionId: string;
};

type PreparedAdmissionContext = {
  env: Env;
  userId: string;
  botId?: string;
  executionCtx?: SecretsExecutionContext;
  replayBudget: DOReplayBudget;
  /** Already-fetched session metadata, or null when the session is known to be missing. */
  prefetchedMetadata?: SessionMetadata | null;
};

async function resolvePreparedMetadata(
  input: PreparedInitialAdmissionInput,
  ctx: PreparedAdmissionContext
): Promise<SessionMetadata | null> {
  const prefetched = ctx.prefetchedMetadata;
  if (prefetched !== undefined) {
    if (
      prefetched !== null &&
      (prefetched.identity.userId !== ctx.userId ||
        prefetched.identity.sessionId !== input.cloudAgentSessionId)
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session metadata identity mismatch' });
    }
    return prefetched;
  }
  return fetchSessionMetadata(ctx.env, ctx.userId, input.cloudAgentSessionId, ctx.replayBudget);
}

export async function replayPreparedInitialMessageIfAlreadyAdmitted(
  input: PreparedInitialAdmissionInput,
  ctx: PreparedAdmissionContext
): Promise<QueueAckResponse | undefined> {
  const sessionId = input.cloudAgentSessionId as SessionId;
  const metadata = await resolvePreparedMetadata(input, ctx);
  const messageId = metadata?.initialMessage?.id;
  if (!messageId) return undefined;
  const result = await readSessionDO(
    ctx.env,
    ctx.userId,
    sessionId,
    'getMessageResult',
    async (stub): Promise<MessageResultRPCResponse> => stub.getMessageResult(messageId),
    ctx.replayBudget
  );
  if (result.type !== 'found') return undefined;
  const outcome = classifyStoredInitialTurn(result.result);
  if (outcome.type === 'terminal-failure') {
    throw initialTurnTerminalFailure();
  }
  return projectAdmissionToPublicAck(sessionId, {
    success: true,
    outcome: 'queued',
    compatibilityDelivery: outcome.delivery,
    messageId,
  });
}

export async function admitPreparedInitialMessage(
  input: PreparedInitialAdmissionInput,
  ctx: PreparedAdmissionContext
): Promise<QueueAckResponse> {
  const sessionId = input.cloudAgentSessionId as SessionId;
  const metadata = await resolvePreparedMetadata(input, ctx);
  if (!metadata) {
    throwAdmissionError({ success: false, code: 'NOT_FOUND', error: 'Session not found' });
  }
  const initialMessage = metadata.initialMessage;
  const messageId = initialMessage?.id;
  if (!initialMessage || !messageId) {
    throwAdmissionError({ success: false, code: 'BAD_REQUEST', error: 'No prompt provided' });
  }
  const storedTurn = initialMessage.turn;
  const turn =
    storedTurn ??
    (initialMessage.prompt === undefined
      ? undefined
      : {
          type: 'prompt' as const,
          prompt: initialMessage.prompt,
          attachments: initialMessage.attachments,
        });
  if (!turn) {
    throwAdmissionError({ success: false, code: 'BAD_REQUEST', error: 'No prompt provided' });
  }
  if (!metadata.agent?.mode || !metadata.agent.model) {
    throwAdmissionError({
      success: false,
      code: 'BAD_REQUEST',
      error: 'No model specified and session has no default model',
    });
  }
  let payload;
  try {
    payload = await buildControlPlaneMessagePayload({
      env: ctx.env,
      ctx: ctx.executionCtx,
      userId: ctx.userId,
      sessionId,
      metadata,
      turn,
      messageId,
      ...(metadata.finalization === undefined ? {} : { finalization: metadata.finalization }),
    });
  } catch (error) {
    throwAdmissionError({
      success: false,
      code: 'BAD_REQUEST',
      error: error instanceof ControlPlaneMessageInputError ? error.detail : 'No prompt provided',
    });
  }
  const sendResult = await sendSessionDO(ctx.env, ctx.userId, sessionId, payload, ctx.replayBudget);
  if (sendResult.type === 'session-not-found') {
    throwAdmissionError({ success: false, code: 'NOT_FOUND', error: 'Session not found' });
  }
  if (sendResult.type === 'queue-full') {
    throwAdmissionError(pendingQueueFullAdmissionFailure());
  }
  if (sendResult.type === 'bot-runtime-stopped') {
    throwAdmissionError({ success: false, code: 'FORBIDDEN', error: 'Bot runtime stopped' });
  }
  return projectAdmissionToPublicAck(sessionId, {
    success: true,
    outcome: 'queued',
    compatibilityDelivery: 'queued',
    messageId: payload.messageId,
  });
}
