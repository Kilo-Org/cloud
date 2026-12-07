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
import { TRPCError } from '@trpc/server';
import { protectedProcedure } from '../auth.js';
import { logger, withLogTags } from '../../logger.js';
import { SendMessageInput, ExecutionResponse } from '../schemas.js';
import { preflightAndQueuePromptMessage } from '../../session/queue-message.js';
import type { SessionId } from '../../types/ids.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { assertHostedTenant } from '../../hosted-tenant.js';
import { createDOReplayBudget } from '../../utils/do-replay-budget.js';

type SessionSendHandlers = {
  send: typeof sendMessageHandler;
};

export function createSessionSendHandlers(): SessionSendHandlers {
  return { send: sendMessageHandler };
}

/**
 * A hosted CLI send is a personal write. Its refusal or lookup failure is counted in
 * Axiom, and the event names no user, session or organization.
 */
function logHostedSendNotAdmitted(error: unknown): void {
  const refused = error instanceof TRPCError && error.code === 'FORBIDDEN';
  logger
    .withFields({
      event: refused
        ? 'cloud_agent_next_hosted_cli_send_refused'
        : 'cloud_agent_next_hosted_cli_send_failed',
      reason: refused ? 'session_access_denied' : 'session_access_unavailable',
    })
    .warn('Hosted CLI send was not admitted');
}

const UNAVAILABLE_ADMISSION_CODES = new Set([
  'INTERNAL_SERVER_ERROR',
  'SERVICE_UNAVAILABLE',
  'TIMEOUT',
]);

/** A queue admission refusal or outage after the session access check, without identifiers. */
function logHostedSendAdmission(error: unknown): void {
  const code = error instanceof TRPCError ? error.code : undefined;
  const unavailable = code === undefined || UNAVAILABLE_ADMISSION_CODES.has(code);
  logger
    .withFields({
      event: unavailable
        ? 'cloud_agent_next_hosted_cli_send_failed'
        : 'cloud_agent_next_hosted_cli_send_refused',
      reason: unavailable ? 'queue_admission_unavailable' : 'queue_admission_refused',
    })
    .warn('Hosted CLI send admission did not complete');
}

const sendMessageHandler = protectedProcedure
  .input(SendMessageInput)
  .output(ExecutionResponse)
  .mutation(async ({ input, ctx, signal }) => {
    return withLogTags({ source: 'send' }, async () => {
      const sessionId = input.cloudAgentSessionId as SessionId;
      // Hosted admission events must not inherit identifiers; legacy logging keeps them.
      if (ctx.hostedTenant === undefined) logger.setTags({ userId: ctx.userId, sessionId });
      logger.info('Sending message via unified send endpoint');
      try {
        const session = await requireCurrentSessionAccess({
          env: ctx.env,
          kiloUserId: ctx.userId,
          cloudAgentSessionId: input.cloudAgentSessionId,
          validatedSessionAccess: ctx.validatedSessionAccess,
        });
        // Personal hosted CLI write: another owner or a same-owner organization session is
        // refused before any preflight or queue admission.
        assertHostedTenant(ctx.hostedTenant, session.organizationId);
      } catch (error) {
        if (ctx.hostedTenant !== undefined) logHostedSendNotAdmitted(error);
        throw error;
      }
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
        ...(ctx.hostedTenant === undefined
          ? {}
          : { runtimeAuthorizationDiagnostics: 'identifier-free' as const }),
      };
      try {
        return await preflightAndQueuePromptMessage(queuedMessage, admissionContext, 'send');
      } catch (error) {
        if (ctx.hostedTenant !== undefined) logHostedSendAdmission(error);
        throw error;
      }
    });
  });
