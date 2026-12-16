import { hasVisibleText } from '@kilocode/app-shared/text';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationAdminMutationProcedure,
  organizationMemberProcedure,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  createOrganizationServiceAccount,
  deleteOrganizationServiceAccount,
  listOrganizationServiceAccounts,
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
  setOrganizationServiceAccountStatus,
  updateOrganizationServiceAccount,
} from '@/lib/service-accounts/service-account-service';

const ServiceAccountNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    // eslint-disable-next-line no-control-regex -- reject control characters in trimmed names
    value => !/[\u0000-\u001f\u007f]/.test(value),
    'Name must not contain control characters'
  )
  .refine(hasVisibleText, 'Name is required');
const ServiceAccountDescriptionSchema = z.string().trim().max(500).nullable().optional();
const DailyLimitUsdSchema = z.number().min(0).max(2000).nullable().optional();
const MonthlyLimitUsdSchema = z.number().min(0).max(100_000).nullable().optional();

function mapServiceAccountError(err: unknown): never {
  if (err instanceof ServiceAccountNotFoundError) {
    throw new TRPCError({ code: 'NOT_FOUND', message: err.message });
  }
  if (err instanceof ServiceAccountLimitReachedError) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: err.message });
  }
  throw err;
}

export const organizationServiceAccountsRouter = createTRPCRouter({
  list: organizationMemberProcedure
    .input(OrganizationIdInputSchema)
    .query(async ({ ctx, input }) => {
      await ensureOrganizationAccess(ctx, input.organizationId, ['owner', 'admin']);
      return listOrganizationServiceAccounts(input.organizationId);
    }),

  create: organizationAdminMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        name: ServiceAccountNameSchema,
        description: ServiceAccountDescriptionSchema,
        dailyLimitUsd: DailyLimitUsdSchema,
        monthlyLimitUsd: MonthlyLimitUsdSchema,
      })
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await createOrganizationServiceAccount({
          organizationId: input.organizationId,
          name: input.name,
          description: input.description,
          createdByUserId: ctx.user.id,
          dailyLimitUsd: input.dailyLimitUsd,
          monthlyLimitUsd: input.monthlyLimitUsd,
        });
      } catch (err) {
        mapServiceAccountError(err);
      }
    }),

  update: organizationAdminMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        serviceAccountId: z.uuid(),
        name: ServiceAccountNameSchema.optional(),
        description: ServiceAccountDescriptionSchema,
        dailyLimitUsd: DailyLimitUsdSchema,
        monthlyLimitUsd: MonthlyLimitUsdSchema,
      })
    )
    .mutation(async ({ input }) => {
      try {
        return await updateOrganizationServiceAccount({
          organizationId: input.organizationId,
          serviceAccountId: input.serviceAccountId,
          name: input.name,
          description: input.description,
          dailyLimitUsd: input.dailyLimitUsd,
          monthlyLimitUsd: input.monthlyLimitUsd,
        });
      } catch (err) {
        mapServiceAccountError(err);
      }
    }),

  setStatus: organizationAdminMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        serviceAccountId: z.uuid(),
        status: z.enum(['active', 'suspended']),
      })
    )
    .mutation(async ({ input }) => {
      try {
        return await setOrganizationServiceAccountStatus({
          organizationId: input.organizationId,
          serviceAccountId: input.serviceAccountId,
          status: input.status,
        });
      } catch (err) {
        mapServiceAccountError(err);
      }
    }),

  delete: organizationAdminMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        serviceAccountId: z.uuid(),
      })
    )
    .mutation(async ({ input }) => {
      try {
        return await deleteOrganizationServiceAccount({
          organizationId: input.organizationId,
          serviceAccountId: input.serviceAccountId,
        });
      } catch (err) {
        mapServiceAccountError(err);
      }
    }),
});
