import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { cloudAgentManagedProcedure, cloudAgentSessionHistoryHydrateProcedure } from '../auth.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { withDORetry } from '../../utils/do-retry.js';
import {
  decodeSessionHistoryCursor,
  sessionHistoryPageInputSchema,
} from '../../control-plane/session/history.js';
import {
  toolPartDetailInputSchema,
  type ToolPartDetail,
} from '../../control-plane/session/tool-detail.js';
import type { TRPCContext } from '../../types.js';

/**
 * The tenant a history read must match. A legacy bearer bound to an organization must not name
 * another one, and reaches only sessions of its own organization.
 */
function historyTenant(
  ctx: Pick<TRPCContext, 'legacyTokenOrganizationId'>,
  requestedOrganizationId: string | undefined,
  scopedPersonal: boolean
): { expectedOrganizationId?: string | null } {
  if (scopedPersonal) return { expectedOrganizationId: null };
  const tokenOrganizationId = ctx.legacyTokenOrganizationId;
  if (tokenOrganizationId === undefined) return {};
  if (requestedOrganizationId !== undefined && requestedOrganizationId !== tokenOrganizationId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  return { expectedOrganizationId: tokenOrganizationId };
}

export const getSessionMessagesPage = cloudAgentSessionHistoryHydrateProcedure
  .input(
    sessionHistoryPageInputSchema.omit({ expectedRootKiloSessionId: true }).extend({
      sessionId: z.templateLiteral(['workspace_', z.uuid()]),
      organizationId: z.string().optional(),
    })
  )
  .query(async ({ input, ctx }) => {
    // Both reads may import stored history, so the session must match the caller's tenant: a
    // scoped personal caller names none, and a legacy bearer bound to an organization only reaches
    // that organization's sessions. A scoped personal caller reads the root session only.
    const scopedPersonal = ctx.utsSessionReaderUserId !== undefined;
    if (scopedPersonal && input.organizationId !== undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
    const access = await requireCurrentSessionAccess({
      env: ctx.env,
      kiloUserId: ctx.userId,
      cloudAgentSessionId: input.sessionId,
      validatedSessionAccess: ctx.validatedSessionAccess,
      ...historyTenant(ctx, input.organizationId, scopedPersonal),
    });
    if (
      scopedPersonal &&
      input.kiloSessionId !== undefined &&
      input.kiloSessionId !== access.kiloSessionId
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
    if (input.cursor !== undefined) {
      let cursor: ReturnType<typeof decodeSessionHistoryCursor>;
      try {
        cursor = decodeSessionHistoryCursor(input.cursor);
      } catch {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid session history cursor' });
      }
      if (
        cursor.sessionId !== input.sessionId ||
        cursor.rootKiloSessionId !== access.kiloSessionId ||
        cursor.kiloSessionId !== (input.kiloSessionId ?? access.kiloSessionId)
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Session history cursor belongs to another session',
        });
      }
    }
    try {
      return await withDORetry(
        () => getSandboxSessionStub(ctx.env, ctx.userId, input.sessionId),
        stub =>
          stub.getSessionMessagesPage({
            cursor: input.cursor,
            limit: input.limit,
            kiloSessionId: input.kiloSessionId,
            expectedRootKiloSessionId: access.kiloSessionId,
            toolDisplay: input.toolDisplay,
          }),
        'getSessionMessagesPage'
      );
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session history is temporarily unavailable',
      });
    }
  });

/**
 * Complete stored details for one tool call shown as a preview. Authorized on
 * every read like a history page; a client's cached marker is only a lookup hint.
 */
export const getSessionToolPartDetail = cloudAgentManagedProcedure
  .input(
    toolPartDetailInputSchema.omit({ expectedRootKiloSessionId: true }).extend({
      sessionId: z.templateLiteral(['workspace_', z.uuid()]),
      organizationId: z.string().optional(),
    })
  )
  .query(async ({ input, ctx }) => {
    const access = await requireCurrentSessionAccess({
      env: ctx.env,
      kiloUserId: ctx.userId,
      cloudAgentSessionId: input.sessionId,
      validatedSessionAccess: ctx.validatedSessionAccess,
      ...historyTenant(ctx, input.organizationId, false),
    });
    let detail: ToolPartDetail | null;
    try {
      // Stored JSON values do not narrow through the RPC stub's serializable types.
      detail = await withDORetry(
        () => getSandboxSessionStub(ctx.env, ctx.userId, input.sessionId),
        async stub => {
          const result: unknown = await stub.getSessionToolPartDetail({
            kiloSessionId: input.kiloSessionId,
            expectedRootKiloSessionId: access.kiloSessionId,
            messageId: input.messageId,
            partId: input.partId,
            callId: input.callId,
          });
          return result as ToolPartDetail | null;
        },
        'getSessionToolPartDetail'
      );
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Tool details are temporarily unavailable',
      });
    }
    if (detail === null) throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
    return detail;
  });
