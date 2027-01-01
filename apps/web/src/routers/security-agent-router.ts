import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';
import { createSecurityAgentHandlers } from '@/lib/security-agent/router/shared-handlers';

const handlers = createSecurityAgentHandlers({
  resolveOwner: ctx => ({
    type: 'user',
    id: ctx.user.id,
    userId: ctx.user.id,
  }),
  resolveSecurityOwner: ctx => ({
    userId: ctx.user.id,
  }),
  resolveResourceId: ctx => ctx.user.id,
  verifyFindingOwnership: (finding, ctx) => finding.owned_by_user_id === ctx.user.id,
  getIntegration: async ctx => {
    const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
    return await getIntegrationForOwner(owner, 'github');
  },
  trackingExtras: () => ({}),
});

const personalSecurityAgentProcedure = baseProcedure.use(async ({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

export const securityAgentRouter = createTRPCRouter({
  trackUiInteraction: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.trackUiInteraction.inputSchema)
    .mutation(handlers.trackUiInteraction.handler),
  getPermissionStatus: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getPermissionStatus),
  getConfig: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getConfig),
  saveConfig: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.saveConfig.inputSchema)
    .mutation(handlers.saveConfig.handler),
  setEnabled: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.setEnabled.inputSchema)
    .mutation(handlers.setEnabled.handler),
  getRepositories: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getRepositories.inputSchema.optional())
    .query(handlers.getRepositories.handler),
  getRepositoryCount: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getRepositoryCount),
  listFindings: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.listFindings.inputSchema)
    .query(handlers.listFindings.handler),
  getAnalysisCapacity: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead, mcpExcluded: true })
    .query(handlers.getAnalysisCapacity),
  getFinding: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getFinding.inputSchema)
    .query(handlers.getFinding.handler),
  getFindingStatuses: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getFindingStatuses.inputSchema)
    .query(handlers.getFindingStatuses.handler),
  getStats: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getStats),
  getDashboardStats: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getDashboardStats.inputSchema)
    .query(handlers.getDashboardStats.handler),
  getLastSyncTime: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getLastSyncTime.inputSchema)
    .query(handlers.getLastSyncTime.handler),
  triggerSync: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.triggerSync.inputSchema)
    .mutation(handlers.triggerSync.handler),
  dismissFinding: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.dismissFinding.inputSchema)
    .mutation(handlers.dismissFinding.handler),
  startAnalysis: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.startAnalysis.inputSchema)
    .mutation(handlers.startAnalysis.handler),
  startRemediation: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.startRemediation.inputSchema)
    .mutation(handlers.startRemediation.handler),
  retryRemediation: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.retryRemediation.inputSchema)
    .mutation(handlers.retryRemediation.handler),
  cancelRemediation: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.cancelRemediation.inputSchema)
    .mutation(handlers.cancelRemediation.handler),
  getAnalysis: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getAnalysis.inputSchema)
    .query(handlers.getAnalysis.handler),
  getCommandStatus: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getCommandStatus.inputSchema)
    .query(handlers.getCommandStatus.handler),
  getCommandStatuses: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getCommandStatuses.inputSchema)
    .query(handlers.getCommandStatuses.handler),
  listActiveCommands: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.listActiveCommands),
  getOrphanedRepositories: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getOrphanedRepositories),
  deleteFindingsByRepository: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.deleteFindingsByRepository.inputSchema)
    .mutation(handlers.deleteFindingsByRepository.handler),
  getAutoDismissEligible: personalSecurityAgentProcedure.query(handlers.getAutoDismissEligible),
  autoDismissEligible: personalSecurityAgentProcedure.mutation(handlers.autoDismissEligible),
  getAuditReport: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getAuditReport.inputSchema)
    .query(handlers.getAuditReport.handler),
  getAuditReportSummary: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead, mcpExcluded: true })
    .input(handlers.getAuditReportSummary.inputSchema)
    .query(handlers.getAuditReportSummary.handler),
  listAuditReportFindingEvents: personalSecurityAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead, mcpExcluded: true })
    .input(handlers.listAuditReportFindingEvents.inputSchema)
    .query(handlers.listAuditReportFindingEvents.handler),
});
