import { TRPCError } from '@trpc/server';
import { logger, withLogTags } from '../../logger.js';
import type { OperationResult } from '../../persistence/types.js';
import type { SessionId } from '../../types/ids.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { protectedProcedure } from '../auth.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { SANDBOX_STATUS_DETAIL_MESSAGES } from '../../shared/sandbox-status.js';
import {
  CloseTerminalInput,
  CloseTerminalOutput,
  CreateTerminalInput,
  CreateTerminalOutput,
  ResizeTerminalInput,
  ResizeTerminalOutput,
} from '../schemas.js';
import type { TRPCContext } from '../../types.js';

/**
 * The organization a terminal call must stay inside, from whichever
 * credential bound it: a Cloud Agent authority, a hosted tenant, or a legacy
 * control token's signed organization. Personal runtime control is personal.
 */
function terminalExpectedOrganization(
  ctx: TRPCContext
): { expectedOrganizationId: string | null } | Record<string, never> {
  if (ctx.personalRuntimeControl) return { expectedOrganizationId: null };
  const organizationId =
    ctx.cloudAgentAuthority?.organizationId ??
    ctx.hostedTenant?.organizationId ??
    ctx.legacyTokenOrganizationId;
  return organizationId === undefined ? {} : { expectedOrganizationId: organizationId };
}

function throwTerminalError(result: OperationResult<unknown>): never {
  const message = result.error ?? 'Terminal is unavailable';
  const code =
    message === 'Session not found'
      ? 'NOT_FOUND'
      : message.startsWith('Terminal access denied:') || message.includes('interactive Cloud Agent')
        ? 'FORBIDDEN'
        : message.includes('workspace is prepared') ||
            message.includes('session wrapper is not running') ||
            message === SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped
          ? 'PRECONDITION_FAILED'
          : 'SERVICE_UNAVAILABLE';

  throw new TRPCError({ code, message });
}

export function createSessionTerminalHandlers() {
  return {
    createTerminal: protectedProcedure
      .input(CreateTerminalInput)
      .output(CreateTerminalOutput)
      .mutation(async ({ input, ctx }) => {
        return withLogTags({ source: 'createTerminal' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          logger.setTags({ userId: ctx.userId, sessionId });
          logger.withFields({ cols: input.cols, rows: input.rows }).info('Creating terminal');
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: sessionId,
            ...terminalExpectedOrganization(ctx),
          });

          // Generate once so a retry reuses the same creation identity.
          const operationId = crypto.randomUUID();
          const result = await getSandboxSessionStub(ctx.env, ctx.userId, sessionId).terminalCreate(
            {
              operationId,
              cols: input.cols,
              rows: input.rows,
            }
          );

          if (!result.success || !result.data) {
            throwTerminalError(result);
          }

          logger.withFields({ ptyId: result.data.pty.id }).info('Terminal created');
          return { pty: result.data.pty };
        });
      }),

    resizeTerminal: protectedProcedure
      .input(ResizeTerminalInput)
      .output(ResizeTerminalOutput)
      .mutation(async ({ input, ctx }) => {
        return withLogTags({ source: 'resizeTerminal' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          logger.setTags({ userId: ctx.userId, sessionId, ptyId: input.ptyId });
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: sessionId,
            ...terminalExpectedOrganization(ctx),
          });
          const result = await getSandboxSessionStub(ctx.env, ctx.userId, sessionId).terminalResize(
            {
              ptyId: input.ptyId,
              cols: input.cols,
              rows: input.rows,
            }
          );

          if (!result.success || !result.data) {
            throwTerminalError(result);
          }

          return { pty: result.data.pty };
        });
      }),

    closeTerminal: protectedProcedure
      .input(CloseTerminalInput)
      .output(CloseTerminalOutput)
      .mutation(async ({ input, ctx }) => {
        return withLogTags({ source: 'closeTerminal' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          logger.setTags({ userId: ctx.userId, sessionId, ptyId: input.ptyId });
          logger.info('Closing terminal');
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: sessionId,
            ...terminalExpectedOrganization(ctx),
          });

          const result = await getSandboxSessionStub(ctx.env, ctx.userId, sessionId).terminalClose({
            ptyId: input.ptyId,
          });

          if (!result.success || !result.data) {
            throwTerminalError(result);
          }

          logger.withFields({ success: result.data.success }).info('Terminal close completed');
          return { success: result.data.success };
        });
      }),
  };
}
