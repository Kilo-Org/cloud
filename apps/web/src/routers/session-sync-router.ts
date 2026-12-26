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
import * as z from 'zod';
import { createSessionSyncCaller } from '@/lib/session-sync/caller';
import {
  SESSION_SYNC_LIMITS,
  applySessionBatch,
  deleteSession,
  getSessionEntities,
  getSessionState,
  parseBatchRequestBody,
  registerRequestSchema,
  registerSession,
  sessionIDSchema,
  setSessionStatus,
  statusRequestSchema,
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

// Byte and JSON budget failures map to PAYLOAD_TOO_LARGE in the client preflight, matching the
// Worker's 413 contract instead of tRPC input validation's BAD_REQUEST.
const ApplyBatchInput = z.strictObject({
  ...organizationInput,
  sessionId: sessionIDSchema,
  body: z.string().min(1),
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
    await authorizeSessionScope(ctx, input.organizationId);
    const caller = await createSessionSyncCaller(ctx, input.organizationId);
    return getSessionState(input.sessionId, caller);
  }),

  register: baseProcedure.input(RegisterInput).mutation(async ({ ctx, input }) => {
    await authorizeSessionScope(ctx, input.organizationId);
    const caller = await createSessionSyncCaller(ctx, input.organizationId);
    return registerSession(
      input.sessionId,
      { version: input.version, sourceID: input.sourceID },
      caller
    );
  }),

  // Irreversibly tombstones the session and purges its stored entities, so MCP callers are
  // withheld; first-party tRPC callers keep access.
  delete: baseProcedure
    .meta({ mcpExcluded: true })
    .input(SessionInput)
    .mutation(async ({ ctx, input }) => {
      await authorizeSessionScope(ctx, input.organizationId);
      const caller = await createSessionSyncCaller(ctx, input.organizationId);
      return deleteSession(input.sessionId, caller);
    }),

  // A batch body can remove stored entities, so MCP callers are withheld; first-party tRPC
  // callers keep access.
  applyBatch: baseProcedure
    .meta({ mcpExcluded: true })
    .input(ApplyBatchInput)
    .mutation(async ({ ctx, input }) => {
      parseBatchRequestBody(input.body);
      await authorizeSessionScope(ctx, input.organizationId);
      const caller = await createSessionSyncCaller(ctx, input.organizationId);
      return applySessionBatch(input.sessionId, input.body, caller);
    }),

  setStatus: baseProcedure.input(SetStatusInput).mutation(async ({ ctx, input }) => {
    await authorizeSessionScope(ctx, input.organizationId);
    const caller = await createSessionSyncCaller(ctx, input.organizationId);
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
    await authorizeSessionScope(ctx, input.organizationId);
    const caller = await createSessionSyncCaller(ctx, input.organizationId);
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
