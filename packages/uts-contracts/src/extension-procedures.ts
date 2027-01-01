import { KILO_API_UTS_SCOPES } from './scopes';

/**
 * Every extension-admitted tRPC procedure's UTS scope and organization binding, mirroring the
 * server router metadata (`.meta({ uts, utsAlternate, utsOrganizationBound })`). Where a
 * procedure accepts both a primary and an alternate scope, the extension grant uses the one it
 * holds: `cloudAgentSessionsWrite` for `activeSessions.createWebTicket`, and
 * `cloudAgentSessionsRead` / `modelPreferencesRead` for the legacy hosted-repositories and
 * model-preference reads.
 */
export const KILO_EXTENSION_TRPC_PROCEDURES = {
  'activeSessions.createWebTicket': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'activeSessions.list': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'activeSessions.listInstances': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cliSessionsV2.delete': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cliSessionsV2.deleteWorktree': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cliSessionsV2.get': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.getPreviewStatus': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.getResumeTarget': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.getSessionDiff': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.getSessionMessages': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.getSessionMessagesPage': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.getShareIdentity': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.getSharedSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cliSessionsV2.getWithRuntimeState': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.list': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.recentRepositories': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.rename': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'cliSessionsV2.search': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'cliSessionsV2.share': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'cliSessionsV2.unshare': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'cloudAgentNext.answerPermission': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.answerQuestion': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.cancelQueuedMessage': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.closeTerminal': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.createPreview': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.createTerminal': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.deleteWorkspaceArtifact': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.getAttachmentDownloadUrl': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.getAttachmentUploadUrl': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.getSandboxStatus': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.getSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.getSessionMessagesPage': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
    organizationBound: false,
  },
  'cloudAgentNext.getSessionToolPartDetail': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
    organizationBound: false,
  },
  'cloudAgentNext.getWorkspaceArtifactDownloadUrl': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.getWorkspaceSnapshotRecovery': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.getWorktreeChanges': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.getWorktreeFile': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.initiateFromPreparedSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.interruptSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.listGitHubRepositories': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.listPreviewServices': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.listWorkspaceArtifacts': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: false,
  },
  'cloudAgentNext.prepareSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.refreshWorktreeChanges': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.rejectQuestion': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.releasePendingUploads': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.removeWorkspaceSnapshot': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.resizeTerminal': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'cloudAgentNext.sendMessage': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: false,
  },
  'modelPreferences.addFavorite': {
    scope: KILO_API_UTS_SCOPES.modelPreferencesWrite,
    organizationBound: false,
  },
  'modelPreferences.clearLastSelected': {
    scope: KILO_API_UTS_SCOPES.modelPreferencesWrite,
    organizationBound: false,
  },
  'modelPreferences.get': {
    scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
    organizationBound: false,
  },
  'modelPreferences.removeFavorite': {
    scope: KILO_API_UTS_SCOPES.modelPreferencesWrite,
    organizationBound: false,
  },
  'modelPreferences.setFavorites': {
    scope: KILO_API_UTS_SCOPES.modelPreferencesWrite,
    organizationBound: false,
  },
  'modelPreferences.setLastSelected': {
    scope: KILO_API_UTS_SCOPES.modelPreferencesWrite,
    organizationBound: false,
  },
  'organizations.cloudAgentNext.answerPermission': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.answerQuestion': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.cancelQueuedMessage': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.closeTerminal': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.createPreview': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.createTerminal': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.deleteWorkspaceArtifact': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getAttachmentUploadUrl': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getSandboxSelectionOptions': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getSandboxStatus': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getSessionMessagesPage': {
    scope: KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getSessionToolPartDetail': {
    scope: KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getWorkspaceArtifactDownloadUrl': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getWorkspaceSnapshotRecovery': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getWorktreeChanges': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.getWorktreeFile': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.initiateFromPreparedSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.interruptSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.listGitHubRepositories': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.listPreviewServices': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.listWorkspaceArtifacts': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.prepareSession': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.refreshWorktreeChanges': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.rejectQuestion': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.releasePendingUploads': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.removeWorkspaceSnapshot': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.resizeTerminal': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
  'organizations.cloudAgentNext.sendMessage': {
    scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    organizationBound: true,
  },
} as const;

export type KiloExtensionTrpcProcedurePath = keyof typeof KILO_EXTENSION_TRPC_PROCEDURES;
export type KiloExtensionTrpcProcedureMeta =
  (typeof KILO_EXTENSION_TRPC_PROCEDURES)[KiloExtensionTrpcProcedurePath];
export type KiloExtensionTrpcScope = KiloExtensionTrpcProcedureMeta['scope'];

/** The UTS scopes the extension table admits, derived from its entries. */
export const KILO_EXTENSION_TRPC_SCOPES: readonly KiloExtensionTrpcScope[] = Object.freeze(
  [...new Set(Object.values(KILO_EXTENSION_TRPC_PROCEDURES).map(({ scope }) => scope))].sort()
);

/** Shared procedure metadata by exact own path, ignoring prototype keys. */
export function extensionTrpcProcedureMeta(
  path: string
): KiloExtensionTrpcProcedureMeta | undefined {
  const table: Readonly<Record<string, KiloExtensionTrpcProcedureMeta>> =
    KILO_EXTENSION_TRPC_PROCEDURES;
  return Object.hasOwn(table, path) ? table[path] : undefined;
}
