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
import {
  batchRequestBaseSchema,
  pageQuerySchema,
  registerRequestSchema,
  sessionIDSchema,
  statusRequestSchema,
  validateBatchRequest,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import {
  sessionSyncApplyBatch,
  sessionSyncDelete,
  sessionSyncGetEntities,
  sessionSyncGetState,
  sessionSyncRegister,
  sessionSyncSetStatus,
} from '@/lib/session-sync-client';

const scopeFields = {
  sessionId: sessionIDSchema,
  organizationId: z.uuid().nullable().optional(),
};

const sessionInputSchema = z.strictObject(scopeFields);

const pageInputSchema = z.strictObject({
  ...scopeFields,
  ...pageQuerySchema.shape,
});

const registerInputSchema = z.strictObject({
  ...scopeFields,
  ...registerRequestSchema.shape,
});

const statusInputSchema = z.strictObject({
  ...scopeFields,
  ...statusRequestSchema.shape,
});

const batchInputSchema = z
  .strictObject({
    ...scopeFields,
    ...batchRequestBaseSchema.shape,
  })
  .superRefine(validateBatchRequest);

async function assertSessionOrganizationScope(
  ctx: TRPCContext,
  requestedOrganizationId: string | null | undefined
): Promise<string | null> {
  const organizationId = requestedOrganizationId?.toLowerCase() ?? null;
  assertSignedOrganizationScope(ctx, organizationId);
  if (organizationId !== null) {
    await ensureOrganizationAccess(ctx, organizationId);
  }
  return organizationId;
}

export const sessionSyncRouter = createTRPCRouter({
  getState: baseProcedure.input(sessionInputSchema).query(async ({ ctx, input }) => {
    const organizationId = await assertSessionOrganizationScope(ctx, input.organizationId);
    return await sessionSyncGetState(ctx.user, input.sessionId, organizationId);
  }),

  getEntities: baseProcedure.input(pageInputSchema).query(async ({ ctx, input }) => {
    const { sessionId, organizationId: requestedOrganizationId, ...query } = input;
    const organizationId = await assertSessionOrganizationScope(ctx, requestedOrganizationId);
    return await sessionSyncGetEntities(ctx.user, sessionId, organizationId, query);
  }),

  register: baseProcedure.input(registerInputSchema).mutation(async ({ ctx, input }) => {
    const { sessionId, organizationId: requestedOrganizationId, ...request } = input;
    const organizationId = await assertSessionOrganizationScope(ctx, requestedOrganizationId);
    return await sessionSyncRegister(ctx.user, sessionId, organizationId, request);
  }),

  delete: baseProcedure.input(sessionInputSchema).mutation(async ({ ctx, input }) => {
    const organizationId = await assertSessionOrganizationScope(ctx, input.organizationId);
    return await sessionSyncDelete(ctx.user, input.sessionId, organizationId);
  }),

  applyBatch: baseProcedure.input(batchInputSchema).mutation(async ({ ctx, input }) => {
    const { sessionId, organizationId: requestedOrganizationId, ...batch } = input;
    const organizationId = await assertSessionOrganizationScope(ctx, requestedOrganizationId);
    return await sessionSyncApplyBatch(ctx.user, sessionId, organizationId, batch);
  }),

  setStatus: baseProcedure.input(statusInputSchema).mutation(async ({ ctx, input }) => {
    const { sessionId, organizationId: requestedOrganizationId, ...request } = input;
    const organizationId = await assertSessionOrganizationScope(ctx, requestedOrganizationId);
    return await sessionSyncSetStatus(ctx.user, sessionId, organizationId, request);
  }),
});
