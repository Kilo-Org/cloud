import { hasVisibleText } from '@kilocode/app-shared/text';
import { TRPCError } from '@trpc/server';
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
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
  setOrganizationServiceAccountStatus,
  updateOrganizationServiceAccount,
} from '@/lib/service-accounts/service-account-service';
import {
  SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
  SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
} from '@/lib/service-accounts/service-account-limits';

const ServiceAccountNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(SERVICE_ACCOUNT_NAME_MAX_LENGTH)
  .refine(
    // eslint-disable-next-line no-control-regex -- reject control characters in trimmed names
    value => !/[\u0000-\u001f\u007f]/.test(value),
    'Name must not contain control characters'
  )
  .refine(hasVisibleText, 'Name is required');
const ServiceAccountDescriptionSchema = z
  .string()
  .trim()
  .max(SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH)
  .nullable()
  .optional();
const DailyLimitUsdSchema = z
  .number()
  .min(0)
  .max(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)
  .nullable()
  .optional();
const MonthlyLimitUsdSchema = z
  .number()
  .min(0)
  .max(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD)
  .nullable()
  .optional();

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
