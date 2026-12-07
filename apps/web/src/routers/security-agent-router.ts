import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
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

export const securityAgentRouter = createTRPCRouter({
  trackUiInteraction: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.trackUiInteraction.inputSchema)
    .mutation(handlers.trackUiInteraction.handler),
  getPermissionStatus: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getPermissionStatus),
  getConfig: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getConfig),
  saveConfig: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.saveConfig.inputSchema)
    .mutation(handlers.saveConfig.handler),
  setEnabled: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.setEnabled.inputSchema)
    .mutation(handlers.setEnabled.handler),
  getRepositories: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getRepositories),
  listFindings: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.listFindings.inputSchema)
    .query(handlers.listFindings.handler),
  getFinding: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getFinding.inputSchema)
    .query(handlers.getFinding.handler),
  getStats: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getStats),
  getDashboardStats: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getDashboardStats.inputSchema)
    .query(handlers.getDashboardStats.handler),
  getLastSyncTime: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getLastSyncTime.inputSchema)
    .query(handlers.getLastSyncTime.handler),
  triggerSync: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.triggerSync.inputSchema)
    .mutation(handlers.triggerSync.handler),
  dismissFinding: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.dismissFinding.inputSchema)
    .mutation(handlers.dismissFinding.handler),
  startAnalysis: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.startAnalysis.inputSchema)
    .mutation(handlers.startAnalysis.handler),
  startRemediation: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.startRemediation.inputSchema)
    .mutation(handlers.startRemediation.handler),
  retryRemediation: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.retryRemediation.inputSchema)
    .mutation(handlers.retryRemediation.handler),
  cancelRemediation: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.cancelRemediation.inputSchema)
    .mutation(handlers.cancelRemediation.handler),
  getAnalysis: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getAnalysis.inputSchema)
    .query(handlers.getAnalysis.handler),
  getCommandStatus: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getCommandStatus.inputSchema)
    .query(handlers.getCommandStatus.handler),
  getCommandStatuses: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getCommandStatuses.inputSchema)
    .query(handlers.getCommandStatuses.handler),
  listActiveCommands: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.listActiveCommands),
  getOrphanedRepositories: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getOrphanedRepositories),
  deleteFindingsByRepository: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(handlers.deleteFindingsByRepository.inputSchema)
    .mutation(handlers.deleteFindingsByRepository.handler),
  getAutoDismissEligible: baseProcedure.query(handlers.getAutoDismissEligible),
  autoDismissEligible: baseProcedure.mutation(handlers.autoDismissEligible),
  getAuditReport: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(handlers.getAuditReport.inputSchema)
    .query(handlers.getAuditReport.handler),
});
