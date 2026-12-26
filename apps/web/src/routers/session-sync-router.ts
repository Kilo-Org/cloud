import 'server-only';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import * as z from 'zod';
import {
  SESSION_SYNC_LIMITS,
  applySessionBatch,
  deleteSession,
  getSessionEntities,
  getSessionState,
  registerRequestSchema,
  registerSession,
  sessionIDSchema,
  setSessionStatus,
  statusRequestSchema,
  utf8Bytes,
  type SessionSyncCaller,
} from '@/lib/session-sync/client';

const organizationIdSchema = z.uuid().toLowerCase();
const organizationInput = {
  organizationId: organizationIdSchema.optional(),
};

const SessionInput = z.strictObject({
  ...organizationInput,
  sessionId: sessionIDSchema,
});

const RegisterInput = z.strictObject({
  ...organizationInput,
  sessionId: sessionIDSchema,
  ...registerRequestSchema.shape,
});

const ApplyBatchInput = z.strictObject({
  ...organizationInput,
  sessionId: sessionIDSchema,
  body: z
    .string()
    .min(1)
    .max(SESSION_SYNC_LIMITS.batchBytes)
    .refine(value => utf8Bytes(value) <= SESSION_SYNC_LIMITS.batchBytes, {
      message: `The batch body exceeds ${SESSION_SYNC_LIMITS.batchBytes} bytes`,
    }),
});

const SetStatusInput = z.strictObject({
  ...organizationInput,
  sessionId: sessionIDSchema,
  ...statusRequestSchema.shape,
});

const GetEntitiesInput = z.strictObject({
  ...organizationInput,
  sessionId: sessionIDSchema,
  cursor: z.string().min(1).max(SESSION_SYNC_LIMITS.cursorChars).optional(),
  limit: z.number().int().min(1).max(SESSION_SYNC_LIMITS.pageItems).optional(),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

function sessionSyncCaller(ctx: TRPCContext): SessionSyncCaller {
  if (!ctx.user) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  const authorization = ctx.headersList?.get('authorization') ?? null;
  if (authorization === null || extractBearerToken(authorization) === null) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  return { authorization };
}

async function authorizeSessionScope(
  ctx: TRPCContext,
  organizationId: string | undefined
): Promise<void> {
  assertSignedOrganizationScope(ctx, organizationId);
  if (organizationId !== undefined) {
    await ensureOrganizationAccess(ctx, organizationId);
  }
}

export const sessionSyncRouter = createTRPCRouter({
  getState: baseProcedure.input(SessionInput).query(async ({ ctx, input }) => {
    const caller = sessionSyncCaller(ctx);
    await authorizeSessionScope(ctx, input.organizationId);
    return getSessionState(input.sessionId, caller);
  }),

  register: baseProcedure.input(RegisterInput).mutation(async ({ ctx, input }) => {
    const caller = sessionSyncCaller(ctx);
    await authorizeSessionScope(ctx, input.organizationId);
    return registerSession(
      input.sessionId,
      { version: input.version, sourceID: input.sourceID },
      caller
    );
  }),

  delete: baseProcedure.input(SessionInput).mutation(async ({ ctx, input }) => {
    const caller = sessionSyncCaller(ctx);
    await authorizeSessionScope(ctx, input.organizationId);
    return deleteSession(input.sessionId, caller);
  }),

  applyBatch: baseProcedure.input(ApplyBatchInput).mutation(async ({ ctx, input }) => {
    const caller = sessionSyncCaller(ctx);
    await authorizeSessionScope(ctx, input.organizationId);
    return applySessionBatch(input.sessionId, input.body, caller);
  }),

  setStatus: baseProcedure.input(SetStatusInput).mutation(async ({ ctx, input }) => {
    const caller = sessionSyncCaller(ctx);
    await authorizeSessionScope(ctx, input.organizationId);
    return setSessionStatus(
      input.sessionId,
      {
        version: input.version,
        sourceID: input.sourceID,
        after: input.after,
        status: input.status,
      },
      caller
    );
  }),

  getEntities: baseProcedure.input(GetEntitiesInput).query(async ({ ctx, input }) => {
    const caller = sessionSyncCaller(ctx);
    await authorizeSessionScope(ctx, input.organizationId);
    return getSessionEntities(
      input.sessionId,
      {
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.revision === undefined ? {} : { revision: input.revision }),
      },
      caller
    );
  }),
});
