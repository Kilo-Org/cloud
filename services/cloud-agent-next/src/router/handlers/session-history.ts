import { TRPCError } from '@trpc/server';
import {
  cloudAgentSessionIdSchema,
  toolPartDetailRequestSchema,
} from '@kilocode/session-ingest-contracts';
import { cloudAgentManagedProcedure, cloudAgentSessionHistoryHydrateProcedure } from '../auth.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { canonicalOrganizationIdSchema, sameOrganizationId } from '../../shared/organization-id.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { logger } from '../../logger.js';
import { errorDetails } from '../../telemetry/error-diagnostics.js';
import {
  decodeSessionHistoryCursor,
  sessionHistoryPageInputSchema,
} from '../../control-plane/session/history.js';
import type { ToolPartDetail } from '../../control-plane/session/tool-detail.js';
import type { TRPCContext } from '../../types.js';

function historyTenant(ctx: TRPCContext, requestedOrganizationId: string | undefined) {
  const expectedOrganizationId = expectedSessionOrganizationId(ctx);
  if (
    requestedOrganizationId !== undefined &&
    expectedOrganizationId !== undefined &&
    !sameOrganizationId(requestedOrganizationId, expectedOrganizationId)
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  return expectedOrganizationId;
}

export const getSessionMessagesPage = cloudAgentSessionHistoryHydrateProcedure
  .input(
    sessionHistoryPageInputSchema.omit({ expectedRootKiloSessionId: true }).extend({
      sessionId: cloudAgentSessionIdSchema,
      organizationId: canonicalOrganizationIdSchema.optional(),
    })
  )
  .query(async ({ input, ctx }) => {
    // Both reads may import stored history, so the session must match the caller's tenant: a
    // scoped personal caller names none, an organization-bound scoped caller names exactly its
    // credential organization, and a legacy bearer bound to an organization only reaches that
    // organization's sessions. A scoped personal caller reads the root session only.
    const readerOrganizationId = ctx.utsSessionReaderOrganizationId;
    const scopedPersonal =
      ctx.utsSessionReaderUserId !== undefined && readerOrganizationId === undefined;
    if (scopedPersonal && input.organizationId !== undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
    if (
      readerOrganizationId !== undefined &&
      (input.organizationId === undefined ||
        !sameOrganizationId(input.organizationId, readerOrganizationId))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
    const access = await requireCurrentSessionAccess({
      env: ctx.env,
      kiloUserId: ctx.userId,
      cloudAgentSessionId: input.sessionId,
      validatedSessionAccess: ctx.validatedSessionAccess,
      expectedOrganizationId: scopedPersonal ? null : historyTenant(ctx, input.organizationId),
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
      return await getSandboxSessionStub(
        ctx.env,
        ctx.userId,
        input.sessionId
      ).getSessionMessagesPage({
        cursor: input.cursor,
        limit: input.limit,
        kiloSessionId: input.kiloSessionId,
        expectedRootKiloSessionId: access.kiloSessionId,
        toolDisplay: input.toolDisplay,
      });
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      logger
        .withFields({
          procedure: 'getSessionMessagesPage',
          sessionId: input.sessionId,
          ...errorDetails(error),
        })
        .error('Session history Durable Object read failed');
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session history is temporarily unavailable',
        cause: error,
      });
    }
  });

/**
 * Complete stored details for one tool call shown as a preview. Authorized on
 * every read like a history page; a client's cached marker is only a lookup hint.
 */
export const getSessionToolPartDetail = cloudAgentManagedProcedure
  .input(
    toolPartDetailRequestSchema
      .extend({
        sessionId: cloudAgentSessionIdSchema,
        organizationId: canonicalOrganizationIdSchema.optional(),
      })
      .strict()
  )
  .query(async ({ input, ctx }) => {
    const access = await requireCurrentSessionAccess({
      env: ctx.env,
      kiloUserId: ctx.userId,
      cloudAgentSessionId: input.sessionId,
      validatedSessionAccess: ctx.validatedSessionAccess,
      expectedOrganizationId: historyTenant(ctx, input.organizationId),
    });
    let detail: ToolPartDetail | null;
    try {
      // Stored JSON values do not narrow through the RPC stub's serializable types.
      const stub = getSandboxSessionStub(ctx.env, ctx.userId, input.sessionId);
      const result: unknown = await stub.getSessionToolPartDetail({
        kiloSessionId: input.kiloSessionId,
        expectedRootKiloSessionId: access.kiloSessionId,
        messageId: input.messageId,
        partId: input.partId,
        callId: input.callId,
      });
      detail = result as ToolPartDetail | null;
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      logger
        .withFields({
          procedure: 'getSessionToolPartDetail',
          sessionId: input.sessionId,
          ...errorDetails(error),
        })
        .error('Session tool detail Durable Object read failed');
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Tool details are temporarily unavailable',
        cause: error,
      });
    }
    if (detail === null) throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
    return detail;
  });
