import { KILO_API_UTS_SCOPES, type KiloApiUtsScope } from './scopes';

/**
 * The UTS metadata of one tRPC procedure, shared by the server routers and the clients that
 * select a scope for the procedure they call. Mirrors the router's `meta` fields so a client can
 * pick the extension scope without duplicating the server's classification tables.
 */
export interface TrpcProcedurePolicy {
  readonly uts: KiloApiUtsScope;
  readonly utsAlternate?: KiloApiUtsScope;
  readonly utsOrganizationBound?: true;
}

/** The procedures whose UTS policy a client needs before calling them. */
export const KILO_TRPC_PROCEDURE_POLICIES: Readonly<Record<string, TrpcProcedurePolicy>> = {
  'activeSessions.createWebTicket': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    utsAlternate: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  },
  'activeSessions.list': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'activeSessions.listInstances': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  },
  'cliSessionsV2.get': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.getSessionMessages': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.getSessionMessagesPage': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.getWithRuntimeState': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.list': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.recentRepositories': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.rename': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.search': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.share': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    utsOrganizationBound: true,
  },
  'cliSessionsV2.unshare': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    utsOrganizationBound: true,
  },
  'cloudAgentNext.getSession': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  },
  'cloudAgentNext.getSessionMessagesPage': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
  },
  'cloudAgentNext.getWorktreeChanges': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  },
  'cloudAgentNext.listGitHubRepositories': {
    uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
    utsAlternate: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  },
  'cloudAgentNext.refreshWorktreeChanges': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  },
  'modelPreferences.addFavorite': {
    uts: KILO_API_UTS_SCOPES.modelPreferencesWrite,
  },
  'modelPreferences.clearLastSelected': {
    uts: KILO_API_UTS_SCOPES.modelPreferencesWrite,
  },
  'modelPreferences.get': {
    uts: KILO_API_UTS_SCOPES.modelsRead,
    utsAlternate: KILO_API_UTS_SCOPES.modelPreferencesRead,
  },
  'modelPreferences.removeFavorite': {
    uts: KILO_API_UTS_SCOPES.modelPreferencesWrite,
  },
  'modelPreferences.setFavorites': {
    uts: KILO_API_UTS_SCOPES.modelPreferencesWrite,
  },
  'modelPreferences.setLastSelected': {
    uts: KILO_API_UTS_SCOPES.modelPreferencesWrite,
  },
  'organizations.cloudAgentNext.getSession': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'organizations.cloudAgentNext.getSessionMessagesPage': {
    uts: KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
    utsOrganizationBound: true,
  },
  'organizations.cloudAgentNext.getWorktreeChanges': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'organizations.cloudAgentNext.listGitHubRepositories': {
    uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
    utsAlternate: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    utsOrganizationBound: true,
  },
  'organizations.cloudAgentNext.refreshWorktreeChanges': {
    uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    utsOrganizationBound: true,
  },
};
