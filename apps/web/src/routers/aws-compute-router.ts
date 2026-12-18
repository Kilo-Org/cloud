import 'server-only';
import { z } from 'zod';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import {
  assertSignedOrganizationScope,
  organizationAdminProcedure,
  OrganizationIdInputSchema,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  disconnectAwsCompute,
  discardAwsComputeDraft,
  getAwsComputeEnrollment,
  getAwsComputeInstructions,
  getAwsComputeStatus,
  getAwsComputeUpdateInstructions,
  prepareAwsCompute,
  validateAwsCompute,
} from '@/lib/byoc/aws-connection';

const prepareInput = z
  .object({
    accountId: z
      .string()
      .trim()
      .regex(/^\d{12}$/, 'Enter a 12-digit AWS account ID.'),
  })
  .strict();
const discardInput = z.object({ generation: z.uuid() }).strict();

const personalAwsComputeProcedure = baseProcedure.use(({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

export const personalAwsComputeRouter = createTRPCRouter({
  getEnrollment: personalAwsComputeProcedure.query(({ ctx }) =>
    getAwsComputeEnrollment({ userId: ctx.user.id })
  ),
  getStatus: personalAwsComputeProcedure.query(({ ctx }) =>
    getAwsComputeStatus({ userId: ctx.user.id })
  ),
  prepare: personalAwsComputeProcedure
    .input(prepareInput)
    .mutation(({ ctx, input }) => prepareAwsCompute({ userId: ctx.user.id }, input.accountId)),
  instructions: personalAwsComputeProcedure.mutation(({ ctx }) =>
    getAwsComputeInstructions({ userId: ctx.user.id })
  ),
  validate: personalAwsComputeProcedure.mutation(({ ctx }) =>
    validateAwsCompute({ userId: ctx.user.id })
  ),
  updateInstructions: personalAwsComputeProcedure.mutation(({ ctx }) =>
    getAwsComputeUpdateInstructions({ userId: ctx.user.id })
  ),
  disconnect: personalAwsComputeProcedure.mutation(({ ctx }) =>
    disconnectAwsCompute({ userId: ctx.user.id })
  ),
  discardDraft: personalAwsComputeProcedure
    .input(discardInput)
    .mutation(({ ctx, input }) =>
      discardAwsComputeDraft({ userId: ctx.user.id }, input.generation)
    ),
});

export const organizationAwsComputeRouter = createTRPCRouter({
  getEnrollment: organizationAdminProcedure
    .input(OrganizationIdInputSchema)
    .query(({ input }) => getAwsComputeEnrollment({ organizationId: input.organizationId })),
  getStatus: organizationAdminProcedure
    .input(OrganizationIdInputSchema)
    .query(({ input }) => getAwsComputeStatus({ organizationId: input.organizationId })),
  prepare: organizationAdminProcedure
    .input(OrganizationIdInputSchema.extend(prepareInput.shape))
    .mutation(({ input }) =>
      prepareAwsCompute({ organizationId: input.organizationId }, input.accountId)
    ),
  instructions: organizationAdminProcedure
    .input(OrganizationIdInputSchema)
    .mutation(({ input }) => getAwsComputeInstructions({ organizationId: input.organizationId })),
  validate: organizationAdminProcedure
    .input(OrganizationIdInputSchema)
    .mutation(({ input }) => validateAwsCompute({ organizationId: input.organizationId })),
  updateInstructions: organizationAdminProcedure
    .input(OrganizationIdInputSchema)
    .mutation(({ input }) =>
      getAwsComputeUpdateInstructions({ organizationId: input.organizationId })
    ),
  disconnect: organizationAdminProcedure
    .input(OrganizationIdInputSchema)
    .mutation(({ input }) => disconnectAwsCompute({ organizationId: input.organizationId })),
  discardDraft: organizationAdminProcedure
    .input(OrganizationIdInputSchema.extend(discardInput.shape))
    .mutation(({ input }) =>
      discardAwsComputeDraft({ organizationId: input.organizationId }, input.generation)
    ),
});
