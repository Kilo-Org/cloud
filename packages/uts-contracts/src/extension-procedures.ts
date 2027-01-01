import { KILO_API_UTS_SCOPES, type KiloApiUtsScope } from './scopes';

/** The UTS scope and organization-binding rule of one tRPC procedure the extension calls. */
export interface ExtensionTrpcProcedurePolicy {
  readonly scope: KiloApiUtsScope;
  readonly organizationBound: boolean;
}

const policy = (
  scope: KiloApiUtsScope,
  organizationBound: boolean
): ExtensionTrpcProcedurePolicy => ({ scope, organizationBound });
const org = (scope: KiloApiUtsScope) => policy(scope, true);
const personal = (scope: KiloApiUtsScope) => policy(scope, false);

const read = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
const write = KILO_API_UTS_SCOPES.cloudAgentSessionsWrite;
const hydrate = KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate;
const orgHydrate = KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate;

type PolicyMap = Readonly<Record<string, ExtensionTrpcProcedurePolicy>>;

/** The extension's procedure contract, mirroring router uts and utsOrganizationBound metadata. */
export const EXTENSION_TRPC_PROCEDURE_POLICIES: PolicyMap = {
  'activeSessions.list': org(read),
  'activeSessions.listInstances': personal(read),
  'cliSessionsV2.get': org(read),
  'cliSessionsV2.getSessionMessages': org(read),
  'cliSessionsV2.getSessionMessagesPage': org(read),
  'cliSessionsV2.getWithRuntimeState': org(read),
  'cliSessionsV2.list': org(read),
  'cliSessionsV2.recentRepositories': org(read),
  'cliSessionsV2.rename': org(write),
  'cliSessionsV2.search': org(read),
  'cliSessionsV2.share': org(write),
  'cliSessionsV2.unshare': org(write),
  'cloudAgentNext.getSession': personal(read),
  'cloudAgentNext.getSessionMessagesPage': personal(hydrate),
  'cloudAgentNext.getWorktreeChanges': personal(read),
  'cloudAgentNext.listGitHubRepositories': personal(read),
  'cloudAgentNext.refreshWorktreeChanges': personal(write),
  'organizations.cloudAgentNext.getSession': org(read),
  'organizations.cloudAgentNext.getSessionMessagesPage': org(orgHydrate),
  'organizations.cloudAgentNext.getWorktreeChanges': org(read),
  'organizations.cloudAgentNext.listGitHubRepositories': org(read),
  'organizations.cloudAgentNext.refreshWorktreeChanges': org(write),
  'modelPreferences.addFavorite': personal(KILO_API_UTS_SCOPES.modelPreferencesWrite),
  'modelPreferences.clearLastSelected': personal(KILO_API_UTS_SCOPES.modelPreferencesWrite),
  'modelPreferences.get': personal(KILO_API_UTS_SCOPES.modelPreferencesRead),
  'modelPreferences.removeFavorite': personal(KILO_API_UTS_SCOPES.modelPreferencesWrite),
  'modelPreferences.setFavorites': personal(KILO_API_UTS_SCOPES.modelPreferencesWrite),
  'modelPreferences.setLastSelected': personal(KILO_API_UTS_SCOPES.modelPreferencesWrite),
};
