import * as z from 'zod';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationAdminMutationProcedure,
  organizationAdminProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  createOrganizationServiceAccount,
  deleteOrganizationServiceAccount,
  listOrganizationServiceAccounts,
  setOrganizationServiceAccountStatus,
  updateOrganizationServiceAccount,
} from '@/lib/service-accounts/service-account-service';
import {
  DailyLimitUsdSchema,
  mapServiceAccountError,
  MonthlyLimitUsdSchema,
  ServiceAccountDescriptionSchema,
  ServiceAccountNameSchema,
  ServiceAccountStatusSchema,
} from '@/routers/service-accounts-schemas';

export const organizationServiceAccountsRouter = createTRPCRouter({
  list: organizationAdminProcedure
    .input(OrganizationIdInputSchema)
    .query(async ({ input }) => listOrganizationServiceAccounts(input.organizationId)),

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
        status: ServiceAccountStatusSchema,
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
