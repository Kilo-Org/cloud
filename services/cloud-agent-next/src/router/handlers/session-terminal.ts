import { TRPCError } from '@trpc/server';
import { logger, withLogTags } from '../../logger.js';
import type { OperationResult } from '../../persistence/types.js';
import type { SessionId } from '../../types/ids.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { protectedProcedure } from '../auth.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import {
  TERMINAL_ERROR_CODES,
  classifyTerminalLegacyError,
  isTerminalErrorCode,
  terminalErrorCause,
  terminalErrorMetadata,
} from '../../shared/terminal-errors.js';
import {
  CloseTerminalInput,
  CloseTerminalOutput,
  CreateTerminalInput,
  CreateTerminalOutput,
  ResizeTerminalInput,
  ResizeTerminalOutput,
} from '../schemas.js';

const DEFAULT_TERMINAL_ERROR_MESSAGE = 'Terminal is unavailable';

function throwTerminalError(result: OperationResult<unknown>): never {
  const message = result.error ?? DEFAULT_TERMINAL_ERROR_MESSAGE;
  const errorCode =
    (isTerminalErrorCode(result.errorCode) ? result.errorCode : undefined) ??
    classifyTerminalLegacyError({ message, answeredByServer: true }) ??
    TERMINAL_ERROR_CODES.REQUEST_FAILED;

  throw new TRPCError({
    code: terminalErrorMetadata(errorCode).trpcCode,
    message,
    cause: terminalErrorCause(errorCode),
  });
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
            expectedOrganizationId: expectedSessionOrganizationId(ctx),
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
            expectedOrganizationId: expectedSessionOrganizationId(ctx),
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
            expectedOrganizationId: expectedSessionOrganizationId(ctx),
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
