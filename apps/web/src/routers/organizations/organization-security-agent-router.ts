import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  organizationMemberProcedure,
  organizationMemberMutationProcedure,
  organizationBillingProcedure,
  organizationBillingMutationProcedure,
  OrganizationIdInputSchema,
} from '@kilocode/web-shared/routers/organizations/utils';

import {
  getIntegrationForOrganization,
  getPrimaryGitHubIntegrationForOrganization,
} from '@/lib/integrations/db/platform-integrations';
import { createSecurityAgentHandlers } from '@/lib/security-agent/router/shared-handlers';

const handlers = createSecurityAgentHandlers<{ organizationId: string }>({
  resolveOwner: (ctx, input) => ({
    type: 'org',
    id: input.organizationId,
    userId: ctx.user.id,
  }),
  resolveSecurityOwner: (_ctx, input) => ({
    organizationId: input.organizationId,
  }),
  resolveResourceId: (_ctx, input) => input.organizationId,
  verifyFindingOwnership: (finding, _ctx, input) =>
    finding.owned_by_organization_id === input.organizationId,
  getIntegration: async (_ctx, input) =>
    await getPrimaryGitHubIntegrationForOrganization(input.organizationId),
  getStatusIntegration: async (_ctx, input) =>
    await getIntegrationForOrganization(input.organizationId, 'github'),
  trackingExtras: (_ctx, input) => ({
    organizationId: input.organizationId,
  }),
});

export const organizationSecurityAgentRouter = createTRPCRouter({
  trackUiInteraction: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.trackUiInteraction.inputSchema))
    .mutation(handlers.trackUiInteraction.handler),
  getPermissionStatus: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getPermissionStatus),
  getConfig: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getConfig),
  saveConfig: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.saveConfig.inputSchema))
    .mutation(handlers.saveConfig.handler),
  setEnabled: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.setEnabled.inputSchema))
    .mutation(handlers.setEnabled.handler),
  getRepositories: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getRepositories.inputSchema))
    .query(handlers.getRepositories.handler),
  getRepositoryCount: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getRepositoryCount),
  listFindings: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.listFindings.inputSchema))
    .query(handlers.listFindings.handler),
  getAnalysisCapacity: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead, mcpExcluded: true })
    .query(handlers.getAnalysisCapacity),
  getFinding: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getFinding.inputSchema))
    .query(handlers.getFinding.handler),
  getFindingStatuses: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getFindingStatuses.inputSchema))
    .query(handlers.getFindingStatuses.handler),
  getStats: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getStats),
  getDashboardStats: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getDashboardStats.inputSchema))
    .query(handlers.getDashboardStats.handler),
  getLastSyncTime: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getLastSyncTime.inputSchema))
    .query(handlers.getLastSyncTime.handler),
  triggerSync: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.triggerSync.inputSchema))
    .mutation(handlers.triggerSync.handler),
  dismissFinding: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.dismissFinding.inputSchema))
    .mutation(handlers.dismissFinding.handler),
  startAnalysis: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.startAnalysis.inputSchema))
    .mutation(handlers.startAnalysis.handler),
  startRemediation: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.startRemediation.inputSchema))
    .mutation(handlers.startRemediation.handler),
  retryRemediation: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.retryRemediation.inputSchema))
    .mutation(handlers.retryRemediation.handler),
  cancelRemediation: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.cancelRemediation.inputSchema))
    .mutation(handlers.cancelRemediation.handler),
  getAnalysis: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getAnalysis.inputSchema))
    .query(handlers.getAnalysis.handler),
  getCommandStatus: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getCommandStatus.inputSchema))
    .query(handlers.getCommandStatus.handler),
  getCommandStatuses: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getCommandStatuses.inputSchema))
    .query(handlers.getCommandStatuses.handler),
  listActiveCommands: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.listActiveCommands),
  getOrphanedRepositories: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .query(handlers.getOrphanedRepositories),
  deleteFindingsByRepository: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentWrite })
    .input(OrganizationIdInputSchema.merge(handlers.deleteFindingsByRepository.inputSchema))
    .mutation(handlers.deleteFindingsByRepository.handler),
  getAutoDismissEligible: organizationMemberProcedure.query(handlers.getAutoDismissEligible),
  autoDismissEligible: organizationBillingMutationProcedure.mutation(handlers.autoDismissEligible),
  getAuditReport: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead })
    .input(OrganizationIdInputSchema.merge(handlers.getAuditReport.inputSchema))
    .query(handlers.getAuditReport.handler),
  getAuditReportSummary: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead, mcpExcluded: true })
    .input(OrganizationIdInputSchema.merge(handlers.getAuditReportSummary.inputSchema))
    .query(handlers.getAuditReportSummary.handler),
  listAuditReportFindingEvents: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.securityAgentRead, mcpExcluded: true })
    .input(OrganizationIdInputSchema.merge(handlers.listAuditReportFindingEvents.inputSchema))
    .query(handlers.listAuditReportFindingEvents.handler),
});
