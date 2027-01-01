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
import { TRPCError } from '@trpc/server';
import { protectedProcedure, cloudAgentManagedProcedure } from '../auth.js';
import { logger, withLogTags } from '../../logger.js';
import {
  InitiateFromPreparedSessionInput,
  SendMessageV2Input,
  LegacyExecutionResponse,
} from '../schemas.js';
import type { SessionId } from '../../types/ids.js';
import {
  completeRuntimeAuthorizationRecovery,
  inspectRuntimeAuthorizationStatus,
  preflightAndQueuePromptMessage,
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
import { createDOReplayBudget } from '../../utils/do-replay-budget.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { sameOrganizationId } from '../../shared/organization-id.js';
import {
  authorizeBotSession,
  botDependencyUnavailable,
  botGrantDenied,
} from '../../bot-work-grant.js';
import { fetchSessionMetadata, parseFetchedSessionMetadata } from '../../session/metadata.js';
import { retiredRuntimeMessage, type SessionMetadata } from '../../persistence/session-metadata.js';
import { renewWorkspaceAuthorityForUserSend } from '../../session/workspace-authority-renewal.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { dispatchedKilocodeModelId } from '../../persistence/model-utils.js';
import type { TRPCContext } from '../../types.js';
import { readBotRuntimeCheck } from '../../sandbox-session/session-rpc.js';

export async function startBotExecutionAuthorization(
  ctx: TRPCContext,
  sessionId: string,
  phase: 'initiate' | 'continue' | 'health',
  agent?: AgentSelectionOverride,
  command?: boolean
): Promise<{ metadata: SessionMetadata | undefined; authorization: Promise<void> | undefined }> {
  const grant = ctx.botWorkGrant;
  if (!grant) return { metadata: undefined, authorization: undefined };
  let runtime: Awaited<ReturnType<typeof readBotRuntimeCheck>>;
  try {
    runtime = await readBotRuntimeCheck(
      getSandboxSessionStub(ctx.env, ctx.userId, sessionId),
      grant.binding
    );
  } catch {
    throw botDependencyUnavailable();
  }
  if (!runtime.live && !('requestId' in grant.binding && grant.launch?.sessionId !== sessionId))
    throw botGrantDenied();
  const metadata = parseFetchedSessionMetadata(ctx.userId, sessionId, runtime.metadata);
  if (!metadata || !sameOrganizationId(metadata.identity.orgId, grant.binding.organizationId))
    throw botGrantDenied();
  const modelId =
    command || phase === 'health'
      ? undefined
      : dispatchedKilocodeModelId(agent?.model ?? metadata.agent?.model);
  if (!command && phase !== 'health' && !modelId) throw botGrantDenied();
  const authorization = authorizeBotSession({
    env: ctx.env,
    ctx: ctx.executionCtx,
    binding: grant.binding,
    sessionId,
    phase,
    modelId,
  });
  void authorization.catch(() => undefined);
  return { metadata, authorization };
}

export async function authorizeBotExecution(
  ctx: TRPCContext,
  sessionId: string,
  phase: 'initiate' | 'continue' | 'health',
  agent?: AgentSelectionOverride,
  command?: boolean
) {
  const { metadata, authorization } = await startBotExecutionAuthorization(
    ctx,
    sessionId,
    phase,
    agent,
    command
  );
  await authorization;
  return metadata;
}

function validatePreparedInitiateMetadata(
  userId: string,
  sessionId: string,
  metadata: SessionMetadata | null
): SessionMetadata {
  if (!metadata) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
  }
  if (metadata.identity.userId !== userId || metadata.identity.sessionId !== sessionId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session metadata identity mismatch' });
  }
  const retiredReason = retiredRuntimeMessage(metadata);
  if (retiredReason !== null) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: retiredReason });
  }
  return metadata;
}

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
      .mutation(async ({ input, ctx, signal }) => {
        return withLogTags({ source: 'initiateFromKilocodeSessionV2' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          if (ctx.botWorkGrant && ctx.botWorkGrant.launch?.sessionId !== sessionId) {
            throw botGrantDenied();
          }
          const grant = ctx.botWorkGrant;
          if (input.discordRunStream && grant?.platform !== 'discord') {
            throw botGrantDenied();
          }
          logger.setTags({ userId: ctx.userId, sessionId, preparedSession: true });
          logger.info('Initiating V2 session from prepared session');
          const replayBudget = createDOReplayBudget(signal);
          const metadataRead = ctx.botWorkGrant
            ? undefined
            : fetchSessionMetadata(ctx.env, ctx.userId, sessionId, replayBudget).then(
                metadata => ({ ok: true as const, metadata }),
                (error: unknown) => ({ ok: false as const, error })
              );
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            expectedOrganizationId: ctx.botWorkGrant
              ? ctx.botWorkGrant.binding.organizationId
              : expectedSessionOrganizationId(ctx),
            validatedSessionAccess: ctx.validatedSessionAccess,
          });
          let prefetchedMetadata: SessionMetadata | null;
          let pendingBotAuthorization: Promise<void> | undefined;
          if (metadataRead) {
            const result = await metadataRead;
            if (!result.ok) throw result.error;
            prefetchedMetadata = result.metadata;
          } else if (input.discordRunStream) {
            const botMetadata = await authorizeBotExecution(ctx, sessionId, 'initiate');
            prefetchedMetadata =
              botMetadata ??
              (await fetchSessionMetadata(ctx.env, ctx.userId, sessionId, replayBudget));
          } else {
            const { metadata: botMetadata, authorization } = await startBotExecutionAuthorization(
              ctx,
              sessionId,
              'initiate'
            );
            prefetchedMetadata =
              botMetadata ??
              (await fetchSessionMetadata(ctx.env, ctx.userId, sessionId, replayBudget));
            pendingBotAuthorization = authorization;
          }
          const admissionInput = { cloudAgentSessionId: input.cloudAgentSessionId };
          const admissionContext = {
            env: ctx.env,
            executionCtx: ctx.executionCtx,
            userId: ctx.userId,
            botId: ctx.botId,
            authToken: ctx.authToken,
            replayBudget,
            prefetchedMetadata,
            signal,
            ...(ctx.utsWriteBearer !== undefined && { utsWrite: true }),
          } satisfies QueueMessageContext;
          const admitDiscordRunStream = async (): Promise<string | undefined> => {
            if (!input.discordRunStream || !grant) return undefined;
            const initialMessageId = prefetchedMetadata?.initialMessage?.id;
            if (!initialMessageId) throw botGrantDenied();
            return getSandboxSessionStub(ctx.env, ctx.userId, sessionId).admitDiscordRunStream(
              initialMessageId,
              grant.binding
            );
          };
          // Start runtime inspection alongside replay, but a replay hit does not
          // wait for it or read its result.
          const inspectionOutcome = inspectRuntimeAuthorizationStatus(
            input.cloudAgentSessionId,
            admissionContext
          ).then(
            inspection => ({ ok: true as const, inspection }),
            (error: unknown) => ({ ok: false as const, error })
          );
          const [botAuthorizationResult, replayResult] = await Promise.allSettled([
            pendingBotAuthorization ?? Promise.resolve(),
            replayPreparedInitialMessageIfAlreadyAdmitted(admissionInput, admissionContext),
          ]);
          if (botAuthorizationResult.status === 'rejected') throw botAuthorizationResult.reason;
          if (replayResult.status === 'rejected') throw replayResult.reason;
          const replay = replayResult.value;
          if (replay) {
            return {
              ...withLegacyExecutionId(replay),
              discordRunStreamReference: await admitDiscordRunStream(),
            };
          }
          validatePreparedInitiateMetadata(ctx.userId, sessionId, prefetchedMetadata);
          if (input.discordRunStream && grant && !prefetchedMetadata?.initialMessage?.id) {
            throw botGrantDenied();
          }
          const inspectionResult = await inspectionOutcome;
          if (!inspectionResult.ok) throw inspectionResult.error;
          const inspection = inspectionResult.inspection;

          await completeRuntimeAuthorizationRecovery(
            input.cloudAgentSessionId,
            admissionContext,
            inspection,
            prefetchedMetadata
          );

          const renewal = renewWorkspaceAuthorityForUserSend({
            env: ctx.env,
            ctx: ctx.executionCtx,
            userId: ctx.userId,
            authToken: admissionContext.authToken,
            decodedClaims: inspection.decodedClaims,
            workspaceSessionId: inspection.workspaceSessionId,
            signal,
          });
          const modelPreflight = ctx.botWorkGrant
            ? Promise.resolve()
            : preflightPreparedInitialPromptModel({
                env: ctx.env,
                ctx: ctx.executionCtx,
                userId: ctx.userId,
                cloudAgentSessionId: input.cloudAgentSessionId,
                procedure: 'initiateFromKilocodeSessionV2',
                replayBudget: admissionContext.replayBudget,
                metadata: prefetchedMetadata,
              });
          const [renewalResult, modelResult] = await Promise.allSettled([renewal, modelPreflight]);
          if (renewalResult.status === 'rejected') throw renewalResult.reason;
          if (modelResult.status === 'rejected') throw modelResult.reason;

          const discordRunStreamReference = await admitDiscordRunStream();
          const ack = await admitPreparedInitialMessage(admissionInput, admissionContext);
          return { ...withLegacyExecutionId(ack), discordRunStreamReference };
        });
      }),

    sendMessageV2: cloudAgentManagedProcedure
      .input(SendMessageV2Input)
      .output(LegacyExecutionResponse)
      .mutation(async ({ input, ctx, signal }) => {
        return withLogTags({ source: 'sendMessageV2' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          logger.setTags({ userId: ctx.userId, sessionId });
          logger.info('Sending V2 message to existing session');
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            expectedOrganizationId: ctx.botWorkGrant
              ? ctx.botWorkGrant.binding.organizationId
              : expectedSessionOrganizationId(ctx),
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
          const { metadata: botMetadata, authorization: botAuthorization } =
            await startBotExecutionAuthorization(
              ctx,
              sessionId,
              'continue',
              agent,
              turn.type === 'command'
            );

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
            botModelAuthorized: ctx.botWorkGrant !== undefined,
            replayBudget: createDOReplayBudget(signal),
            signal,
            ...(botMetadata === undefined ? {} : { prefetchedMetadata: botMetadata }),
            ...(botAuthorization === undefined ? {} : { botAuthorization }),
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
