import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationBillingProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { canCallerReadStaffAuditActors } from '@/lib/security-agent/services/audit-log-service';
import {
  ExportSecurityAuditLogsBaseInputSchema,
  ListSecurityAuditLogsBaseInputSchema,
  exportSecurityAuditLogs,
  getSecurityAuditLogActionTypes,
  getSecurityAuditLogSummary,
  listSecurityAuditLogs,
} from '../security-audit-log-shared';

const ListSecurityAuditLogsInputSchema = OrganizationIdInputSchema.extend(
  ListSecurityAuditLogsBaseInputSchema.shape
);

const ExportInputSchema = OrganizationIdInputSchema.extend(
  ExportSecurityAuditLogsBaseInputSchema.shape
);

export const organizationSecurityAuditLogRouter = createTRPCRouter({
  list: organizationBillingProcedure
    .input(ListSecurityAuditLogsInputSchema)
    .query(async ({ input, ctx }) => {
      const { organizationId, ...filters } = input;
      // Staff actor details follow the access this procedure already admitted.
      const callerReadsStaffActors = canCallerReadStaffAuditActors(ctx.organizationAccess);
      return listSecurityAuditLogs({ organizationId }, filters, callerReadsStaffActors);
    }),

  getActionTypes: organizationBillingProcedure.input(OrganizationIdInputSchema).query(async () => {
    return getSecurityAuditLogActionTypes();
  }),

  getSummary: organizationBillingProcedure
    .input(OrganizationIdInputSchema)
    .query(async ({ input }) => {
      return getSecurityAuditLogSummary({ organizationId: input.organizationId });
    }),

  export: organizationBillingProcedure.input(ExportInputSchema).mutation(async ({ input, ctx }) => {
    const { organizationId, ...exportInput } = input;
    // Staff actor details follow the access this export already admitted, so
    // an unmasked export spends no proof beyond its own.
    const callerReadsStaffActors = canCallerReadStaffAuditActors(ctx.organizationAccess);
    return exportSecurityAuditLogs({
      owner: { organizationId },
      input: exportInput,
      callerReadsStaffActors,
      actor: ctx.user,
    });
  }),
});
