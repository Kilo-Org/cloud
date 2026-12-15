/**
 * `getHostedTurnResult` — the hosted CLI status and result read.
 *
 * One read accepts either a `ses_` web session ID or a `workspace_` Cloud Agent
 * session ID and returns the exact submitted turn when a message ID is given,
 * otherwise the latest durably submitted turn. A queued turn is already a turn:
 * the selection reads the Session Durable Object's durable message store, never
 * transcript order, workspace activity or the currently running execution.
 */
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { sessionIdSchema as kiloSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { logger, withLogTags } from '../../logger.js';
import {
  resolveHostedRootSessionForKiloSession,
  type HostedRootSessionResolution,
} from '../../session-sync-root-sessions.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import type { TurnResultRPCResponse } from '../../session/message-result.js';
import { readSessionDO } from '../../session/session-read-rpc.js';
import { isControlSession } from '../../session-identity.js';
import type { TRPCContext } from '../../types.js';
import { createDOReplayBudget } from '../../utils/do-replay-budget.js';
import { protectedProcedure } from '../auth.js';
import { GetMessageResultOutput, MessageIdSchema, sessionIdSchema } from '../schemas.js';

export const GetHostedTurnResultInput = z
  .object({
    sessionId: z
      .union([kiloSessionIdSchema, sessionIdSchema])
      .describe('A ses_ web session ID or a workspace_ Cloud Agent session ID'),
    messageId: MessageIdSchema.optional().describe('Exact submitted message to read'),
  })
  .strict();

export const GetHostedTurnResultOutput = z
  .object({
    cloudAgentSessionId: sessionIdSchema,
    turn: GetMessageResultOutput.nullable(),
  })
  .strict();

const REFUSED_EVENT = 'cloud_agent_next_hosted_turn_result_refused';
const FAILED_EVENT = 'cloud_agent_next_hosted_turn_result_failed';
const EMPTY_EVENT = 'cloud_agent_next_hosted_turn_result_empty';

/** A countable refusal with no user, session or organization value. */
function logRefusal(reason: string): void {
  logger.withFields({ event: REFUSED_EVENT, reason }).warn('Hosted turn result refused');
}

/**
 * Resolve the public session ID to the one Session Durable Object, under the
 * caller's verified personal tenant. A `ses_` web ID is resolved by the session
 * store, which narrows the lookup by owner and tenant in SQL.
 */
async function resolveCloudAgentSessionId(
  ctx: TRPCContext,
  sessionId: string,
  organizationId: string | null
): Promise<string> {
  if (isControlSession(sessionId)) return sessionId;
  let resolved: HostedRootSessionResolution;
  try {
    resolved = await resolveHostedRootSessionForKiloSession(ctx.env, undefined, {
      userId: ctx.userId,
      kiloSessionId: sessionId,
      organizationId,
    });
  } catch {
    logger
      .withFields({ event: FAILED_EVENT, reason: 'session_resolution_unavailable' })
      .warn('Hosted turn result could not resolve its session');
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Turn result is temporarily unavailable',
    });
  }
  if (resolved.kind === 'unavailable') {
    logger
      .withFields({
        event: FAILED_EVENT,
        reason: 'session_resolution_unavailable',
        code: resolved.code,
      })
      .warn('Hosted turn result could not resolve its session');
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Turn result is temporarily unavailable',
    });
  }
  if (resolved.kind === 'missing') {
    logRefusal('session_not_found');
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
  }
  return resolved.cloudAgentSessionId;
}

export const getHostedTurnResult = protectedProcedure
  .input(GetHostedTurnResultInput)
  .output(GetHostedTurnResultOutput)
  .query(async ({ input, ctx, signal }) => {
    return withLogTags({ source: 'getHostedTurnResult' }, async () => {
      const tenant = ctx.hostedTenant;
      if (tenant === undefined) {
        logRefusal('hosted_credential_required');
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Hosted CLI credential required' });
      }
      const cloudAgentSessionId = await resolveCloudAgentSessionId(
        ctx,
        input.sessionId,
        tenant.organizationId
      );
      try {
        // Owner and verified tenant are both required before the Durable Object is read.
        await requireCurrentSessionAccess({
          env: ctx.env,
          kiloUserId: ctx.userId,
          cloudAgentSessionId,
          expectedOrganizationId: tenant.organizationId,
        });
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'FORBIDDEN') {
          logRefusal('session_access_denied');
        } else {
          logger
            .withFields({ event: FAILED_EVENT, reason: 'session_access_unavailable' })
            .warn('Hosted turn result could not read session access');
        }
        throw error;
      }

      let response: TurnResultRPCResponse;
      try {
        response = await readSessionDO(
          ctx.env,
          ctx.userId,
          cloudAgentSessionId,
          'getTurnResult',
          async (stub): Promise<TurnResultRPCResponse> => stub.getTurnResult(input.messageId),
          createDOReplayBudget(signal)
        );
      } catch (error) {
        const unavailable = error instanceof TRPCError && error.code === 'SERVICE_UNAVAILABLE';
        logger
          .withFields({
            event: FAILED_EVENT,
            reason: unavailable ? 'session_read_unavailable' : 'session_read_failed',
          })
          .warn('Hosted turn result could not read its session');
        throw error;
      }
      if (response.type === 'session-not-found') {
        logRefusal('session_not_found');
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
      }
      if (response.type === 'message-not-found') {
        logRefusal('message_not_found');
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Message not found' });
      }
      if (response.type === 'state-invalid') {
        logger
          .withFields({ event: FAILED_EVENT, reason: 'state_invalid' })
          .error('Hosted turn result state is invalid');
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Turn result unavailable',
        });
      }
      if (response.type === 'no-turn') {
        logger.withFields({ event: EMPTY_EVENT }).info('Hosted turn result is empty');
        return { cloudAgentSessionId, turn: null };
      }
      return { cloudAgentSessionId, turn: response.result };
    });
  });
