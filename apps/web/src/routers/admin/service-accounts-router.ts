import { hasVisibleText } from '@kilocode/app-shared/text';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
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

/**
 * Admin CRUD for customer Organization Service Accounts across all organizations.
 * Kilo special bots (`bot-internal-*`, product bots) have no row in
 * `organization_service_accounts` and are structurally unreachable here.
 * Staff admins cannot mint raw `kilo_bot_` secrets for customer organizations.
 */
export const adminServiceAccountsRouter = createTRPCRouter({
  list: adminProcedure
    .input(z.object({ organizationId: z.uuid() }))
    .query(async ({ input }) => listOrganizationServiceAccounts(input.organizationId)),

  create: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'service_account.create',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(
      z.object({
        organizationId: z.uuid(),
        name: ServiceAccountNameSchema,
        description: ServiceAccountDescriptionSchema,
        dailyLimitUsd: DailyLimitUsdSchema,
        monthlyLimitUsd: MonthlyLimitUsdSchema,
        maxAccountsPerOrg: z.number().int().min(1).max(1000).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const created = await createOrganizationServiceAccount({
          organizationId: input.organizationId,
          name: input.name,
          description: input.description,
          createdByUserId: ctx.user.id,
          dailyLimitUsd: input.dailyLimitUsd,
          monthlyLimitUsd: input.monthlyLimitUsd,
          maxAccountsPerOrg: input.maxAccountsPerOrg,
        });
        addAdminAuditMetadata({ serviceAccountId: created.id });
        return created;
      } catch (err) {
        mapServiceAccountError(err);
      }
    }),

  update: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'service_account.update',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(
      z.object({
        organizationId: z.uuid(),
        serviceAccountId: z.uuid(),
        name: ServiceAccountNameSchema.optional(),
        description: ServiceAccountDescriptionSchema,
        dailyLimitUsd: DailyLimitUsdSchema,
        monthlyLimitUsd: MonthlyLimitUsdSchema,
      })
    )
    .mutation(async ({ input }) => {
      try {
        addAdminAuditMetadata({ serviceAccountId: input.serviceAccountId });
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

  setStatus: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'service_account.set_status',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(
      z.object({
        organizationId: z.uuid(),
        serviceAccountId: z.uuid(),
        status: z.enum(['active', 'suspended']),
      })
    )
    .mutation(async ({ input }) => {
      try {
        addAdminAuditMetadata({
          serviceAccountId: input.serviceAccountId,
          status: input.status,
        });
        return await setOrganizationServiceAccountStatus({
          organizationId: input.organizationId,
          serviceAccountId: input.serviceAccountId,
          status: input.status,
        });
      } catch (err) {
        mapServiceAccountError(err);
      }
    }),

  delete: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'service_account.delete',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(
      z.object({
        organizationId: z.uuid(),
        serviceAccountId: z.uuid(),
      })
    )
    .mutation(async ({ input }) => {
      try {
        addAdminAuditMetadata({ serviceAccountId: input.serviceAccountId });
        return await deleteOrganizationServiceAccount({
          organizationId: input.organizationId,
          serviceAccountId: input.serviceAccountId,
        });
      } catch (err) {
        mapServiceAccountError(err);
      }
    }),
});
