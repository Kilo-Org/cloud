import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import {
  ExportSecurityAuditLogsBaseInputSchema,
  ListSecurityAuditLogsBaseInputSchema,
  exportSecurityAuditLogs,
  getSecurityAuditLogActionTypes,
  getSecurityAuditLogSummary,
  listSecurityAuditLogs,
} from './security-audit-log-shared';

const personalSecurityAuditLogProcedure = baseProcedure.use(({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

export const securityAuditLogRouter = createTRPCRouter({
  list: personalSecurityAuditLogProcedure
    .input(ListSecurityAuditLogsBaseInputSchema)
    .query(async ({ input, ctx }) => listSecurityAuditLogs({ userId: ctx.user.id }, input, false)),

  getActionTypes: personalSecurityAuditLogProcedure.query(async () => {
    return getSecurityAuditLogActionTypes();
  }),

  getSummary: personalSecurityAuditLogProcedure.query(async ({ ctx }) => {
    return getSecurityAuditLogSummary({ userId: ctx.user.id });
  }),

  export: personalSecurityAuditLogProcedure
    .input(ExportSecurityAuditLogsBaseInputSchema)
    .mutation(async ({ input, ctx }) =>
      exportSecurityAuditLogs({
        owner: { userId: ctx.user.id },
        input,
        callerReadsStaffActors: false,
        actor: ctx.user,
      })
    ),
});
