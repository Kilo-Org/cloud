/**
 * New primary public surface for sending a message to an existing
 * cloud-agent session.
 *
 * `send` always enqueues through the shared `preflightAndQueuePromptMessage`
 * helper, which runs session-runtime, runtime-authorization and model preflight
 * before admission. The alarm-driven flusher handles cold-start runtime
 * restoration and delivery.
 *
 * Auth: user-protected (same as `sendMessageV2`).
 */
import { protectedProcedure } from '../auth.js';
import { logger, withLogTags } from '../../logger.js';
import { SendMessageInput, ExecutionResponse } from '../schemas.js';
import { preflightAndQueuePromptMessage } from '../../session/queue-message.js';
import type { SessionId } from '../../types/ids.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { createDOReplayBudget } from '../../utils/do-replay-budget.js';

type SessionSendHandlers = {
  send: typeof sendMessageHandler;
};

export function createSessionSendHandlers(): SessionSendHandlers {
  return { send: sendMessageHandler };
}

const sendMessageHandler = protectedProcedure
  .input(SendMessageInput)
  .output(ExecutionResponse)
  .mutation(async ({ input, ctx, signal }) => {
    return withLogTags({ source: 'send' }, async () => {
      const sessionId = input.cloudAgentSessionId as SessionId;
      logger.setTags({ userId: ctx.userId, sessionId });
      logger.info('Sending message via unified send endpoint');
      await requireCurrentSessionAccess({
        env: ctx.env,
        kiloUserId: ctx.userId,
        cloudAgentSessionId: input.cloudAgentSessionId,
        validatedSessionAccess: ctx.validatedSessionAccess,
      });
      const queuedMessage = {
        cloudAgentSessionId: input.cloudAgentSessionId,
        turn: {
          type: 'prompt' as const,
          id: input.message.id ?? undefined,
          prompt: input.message.prompt,
          attachments: input.message.attachments,
        },
        agent: input.agent,
        finalization: input.finalization,
      };
      const admissionContext = {
        env: ctx.env,
        replayBudget: createDOReplayBudget(signal),
        userId: ctx.userId,
        botId: ctx.botId,
        authToken: ctx.authToken,
      };
      return preflightAndQueuePromptMessage(queuedMessage, admissionContext, 'send');
    });
  });
