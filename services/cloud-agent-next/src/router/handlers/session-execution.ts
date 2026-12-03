/**
 * Legacy V2 execution handlers — thin proxies over the shared
 * `preflightAndQueuePromptMessage` admission helper.
 *
 * `initiateFromKilocodeSessionV2` queues the first message on a session that
 * was registered via `prepareSession`. Callers do not pass a prompt, so the
 * handler calls the retained prepared-initial admission adapter, which resolves
 * the stored initial turn before invoking current durable admission.
 *
 * `sendMessageV2` queues follow-up messages with full configuration
 * overrides (mode, model, variant, autoCommit, etc.).
 *
 * New callers should prefer the unified `start` / `send` endpoints.
 */
import { protectedProcedure, cloudAgentManagedProcedure } from '../auth.js';
import { logger, withLogTags } from '../../logger.js';
import {
  InitiateFromPreparedSessionInput,
  SendMessageV2Input,
  LegacyExecutionResponse,
} from '../schemas.js';
import type { SessionId } from '../../types/ids.js';
import {
  preflightAndQueuePromptMessage,
  preflightRuntimeAuthorizationRecovery,
  type QueueMessageContext,
} from '../../session/queue-message.js';
import {
  admitPreparedInitialMessage,
  replayPreparedInitialMessageIfAlreadyAdmitted,
} from '../../session/prepared-session-admission.js';
import type {
  AgentSelectionOverride,
  ExecutionTurnSubmission,
  TurnFinalization,
} from '../../execution/types.js';
import type { QueueAckResponse } from '../schemas.js';
import { preflightPreparedInitialPromptModel } from '../../session/model-preflight.js';
import { requireCurrentSessionAccess } from '../../session-access.js';

function withLegacyExecutionId(ack: QueueAckResponse): LegacyExecutionResponse {
  return {
    ...ack,
    executionId: ack.messageId,
  };
}

export function createSessionExecutionV2Handlers() {
  return {
    initiateFromKilocodeSessionV2: protectedProcedure
      .input(InitiateFromPreparedSessionInput)
      .output(LegacyExecutionResponse)
      .mutation(async ({ input, ctx }) => {
        return withLogTags({ source: 'initiateFromKilocodeSessionV2' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          logger.setTags({ userId: ctx.userId, sessionId, preparedSession: true });
          logger.info('Initiating V2 session from prepared session');
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            expectedOrganizationId: ctx.utsSessionReaderOrganizationId,
            validatedSessionAccess: ctx.validatedSessionAccess,
          });
          const admissionInput = { cloudAgentSessionId: input.cloudAgentSessionId };
          const admissionContext: QueueMessageContext = {
            env: ctx.env,
            executionCtx: ctx.executionCtx,
            userId: ctx.userId,
            botId: ctx.botId,
            authToken: ctx.authToken,
            ...(ctx.utsWriteBearer !== undefined && { utsWrite: true }),
          };
          const replay = await replayPreparedInitialMessageIfAlreadyAdmitted(
            admissionInput,
            admissionContext
          );
          if (replay) return withLegacyExecutionId(replay);

          await preflightRuntimeAuthorizationRecovery(input.cloudAgentSessionId, admissionContext);

          await preflightPreparedInitialPromptModel({
            env: ctx.env,
            ctx: ctx.executionCtx,
            userId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            procedure: 'initiateFromKilocodeSessionV2',
          });

          const ack = await admitPreparedInitialMessage(admissionInput, admissionContext);
          return withLegacyExecutionId(ack);
        });
      }),

    sendMessageV2: cloudAgentManagedProcedure
      .input(SendMessageV2Input)
      .output(LegacyExecutionResponse)
      .mutation(async ({ input, ctx }) => {
        return withLogTags({ source: 'sendMessageV2' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          logger.setTags({ userId: ctx.userId, sessionId });
          logger.info('Sending V2 message to existing session');
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            expectedOrganizationId: ctx.utsSessionReaderOrganizationId,
            validatedSessionAccess: ctx.validatedSessionAccess,
          });

          const commandPayload =
            'payload' in input && input.payload.type === 'command' ? input.payload : undefined;
          const promptPayload =
            'prompt' in input
              ? {
                  prompt: input.prompt,
                  mode: input.mode,
                  model: input.model,
                  variant: input.variant,
                }
              : 'payload' in input && input.payload.type === 'prompt'
                ? input.payload
                : undefined;
          let turn: ExecutionTurnSubmission;
          let agent: AgentSelectionOverride | undefined;
          if (commandPayload) {
            turn = {
              type: 'command',
              id: input.messageId ?? undefined,
              command: commandPayload.command,
              arguments: commandPayload.arguments,
              attachments: input.attachments,
            };
            agent = {
              mode: commandPayload.mode,
              model: ctx.utsAdmittedModelId ?? commandPayload.model,
              variant: commandPayload.variant,
            };
          } else if (promptPayload) {
            turn = {
              type: 'prompt',
              id: input.messageId ?? undefined,
              prompt: promptPayload.prompt,
              attachments: input.attachments,
            };
            agent = {
              mode: promptPayload.mode,
              model: ctx.utsAdmittedModelId ?? promptPayload.model,
              variant: promptPayload.variant,
            };
          } else {
            throw new Error('sendMessageV2 payload is missing a prompt or command turn');
          }

          const queuedMessage = {
            cloudAgentSessionId: input.cloudAgentSessionId,
            turn,
            agent,
            finalization: {
              autoCommit: input.autoCommit,
              condenseOnComplete: input.condenseOnComplete,
            } satisfies TurnFinalization,
          };
          const admissionContext: QueueMessageContext = {
            env: ctx.env,
            executionCtx: ctx.executionCtx,
            userId: ctx.userId,
            botId: ctx.botId,
            authToken: ctx.authToken,
            ...(ctx.utsWriteBearer !== undefined && { utsWrite: true }),
          };
          const ack = await preflightAndQueuePromptMessage(
            queuedMessage,
            admissionContext,
            'sendMessageV2'
          );
          return withLegacyExecutionId(ack);
        });
      }),
  };
}
