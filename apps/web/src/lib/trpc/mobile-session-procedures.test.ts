import { describe, expect, test } from '@jest/globals';
import {
  KILO_API_MOBILE_SESSION_EXCLUDED_PROCEDURES,
  KILO_API_MOBILE_SESSION_PROCEDURES,
  KILO_API_UTS_SCOPES,
  kiloApiMobileSessionAcceptsProcedure,
  UTS_SCOPE_REGISTRY,
} from '@kilocode/uts-contracts';
import { KILO_API_UTS_MIXED_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { mobileRouter } from '../../../../../packages/trpc/src/mobile';
import { kiloApiUtsProcedurePolicy } from './kilo-api-uts-procedures';

/** The mobile session scope is checked against the router the mobile client is typed by. */
type RouterInternals = { _def: { procedures: Record<string, unknown> } };
/**
 * tRPC exposes the flattened procedure table only on `_def`; this is the same router value the
 * package exports, so the table names every path a mobile client can call.
 */
const routerInternals: RouterInternals = mobileRouter as unknown as RouterInternals;
const MOUNTED = new Set(Object.keys(routerInternals._def.procedures));
const MOBILE_SESSION_SCOPE = KILO_API_UTS_SCOPES.mobileSession;

function policyFor(
  paths: readonly string[],
  type: 'query' | 'mutation' = 'query',
  presented?: string
) {
  return kiloApiUtsProcedurePolicy(
    { type, calls: paths.map(path => ({ path })) },
    presented ?? null
  );
}

describe('the mobile session scope allow-list', () => {
  test('equals the reviewed set, so any change needs this test edited', () => {
    expect(KILO_API_MOBILE_SESSION_PROCEDURES).toEqual([
      'activeSessions.list',
      'activeSessions.listInstances',
      'agentBriefing.dismiss',
      'agentBriefing.get',
      'agentBriefing.list',
      'agentBriefing.preferences',
      'agentBriefing.read',
      'agentBriefing.updateContextPreferences',
      'agentBriefing.updatePreferences',
      'agentProfiles.agents',
      'agentProfiles.bindToRepo',
      'agentProfiles.clearDefault',
      'agentProfiles.commands',
      'agentProfiles.create',
      'agentProfiles.createAgent',
      'agentProfiles.createCustomSkill',
      'agentProfiles.createInstruction',
      'agentProfiles.createKiloCommand',
      'agentProfiles.delete',
      'agentProfiles.deleteAgent',
      'agentProfiles.deleteInstruction',
      'agentProfiles.deleteKiloCommand',
      'agentProfiles.deleteSkill',
      'agentProfiles.instructions',
      'agentProfiles.kiloCommands',
      'agentProfiles.list',
      'agentProfiles.listCombined',
      'agentProfiles.listRepoBindings',
      'agentProfiles.reorderKiloCommands',
      'agentProfiles.setAsDefault',
      'agentProfiles.setCommands',
      'agentProfiles.setInstructionEnabled',
      'agentProfiles.setKiloCommandEnabled',
      'agentProfiles.setSkillEnabled',
      'agentProfiles.skills',
      'agentProfiles.unbindRepo',
      'agentProfiles.update',
      'agentProfiles.updateAgent',
      'agentProfiles.updateInstruction',
      'agentProfiles.updateKiloCommand',
      'agentProfiles.updateSkill',
      'cliSessionsV2.delete',
      'cliSessionsV2.get',
      'cliSessionsV2.getSessionDiff',
      'cliSessionsV2.getSessionMessagesPage',
      'cliSessionsV2.getWithRuntimeState',
      'cliSessionsV2.list',
      'cliSessionsV2.recentRepositories',
      'cliSessionsV2.rename',
      'cliSessionsV2.search',
      'cloudAgentNext.cancelQueuedMessage',
      'cloudAgentNext.getPendingInteractions',
      'cloudAgentNext.getSandboxStatus',
      'cloudAgentNext.getSession',
      'cloudAgentNext.getSessionMessagesPage',
      'cloudAgentNext.getWorkspaceSnapshotRecovery',
      'cloudAgentNext.getWorktreeChanges',
      'cloudAgentNext.getWorktreeFile',
      'cloudAgentNext.listGitHubRepositories',
      'cloudAgentNext.listGitLabRepositories',
      'cloudAgentNext.listPreviewServices',
      'cloudAgentNext.listRepositoryBranches',
      'cloudAgentNext.refreshWorktreeChanges',
      'cloudAgentSettings.canManage',
      'cloudEnvironments.buildStatus',
      'cloudEnvironments.list',
      'codeReviews.listForUser',
      'computeBilling.rates',
      'computeBilling.sessionCharges',
      'credits.getMobileStoreProducts',
      'githubApps.getUserAuthorization',
      'githubApps.listIntegrations',
      'githubPrReview.getFileLines',
      'githubPrReview.getPullRequest',
      'githubPrReview.listChecks',
      'githubPrReview.listFiles',
      'githubPrReview.listInbox',
      'githubPrReview.listReviewThreads',
      'kiloPass.getBillingHistory',
      'kiloPass.getCreditHistory',
      'kiloPass.getScheduledChange',
      'kiloPass.getState',
      'modelPreferences.addFavorite',
      'modelPreferences.clearLastSelected',
      'modelPreferences.get',
      'modelPreferences.removeFavorite',
      'modelPreferences.setFavorites',
      'modelPreferences.setLastSelected',
      'models.list',
      'models.providerNames',
      'moderation.acceptTerms',
      'moderation.getReportReceipt',
      'moderation.getTermsStatus',
      'moderation.listHiddenUsers',
      'moderation.listReportReceipts',
      'moderation.muteUser',
      'moderation.unmuteUser',
      'organizations.bitbucket.getStatus',
      'organizations.cloudAgentNext.cancelQueuedMessage',
      'organizations.cloudAgentNext.getPendingInteractions',
      'organizations.cloudAgentNext.getSandboxStatus',
      'organizations.cloudAgentNext.getSession',
      'organizations.cloudAgentNext.getSessionMessagesPage',
      'organizations.cloudAgentNext.getWorkspaceSnapshotRecovery',
      'organizations.cloudAgentNext.getWorktreeChanges',
      'organizations.cloudAgentNext.getWorktreeFile',
      'organizations.cloudAgentNext.listBitbucketRepositories',
      'organizations.cloudAgentNext.listGitHubRepositories',
      'organizations.cloudAgentNext.listGitLabRepositories',
      'organizations.cloudAgentNext.listPreviewServices',
      'organizations.cloudAgentNext.listRepositoryBranches',
      'organizations.cloudAgentNext.refreshWorktreeChanges',
      'organizations.creditTransactionsPage',
      'organizations.getCreditBlocks',
      'organizations.list',
      'organizations.modes.list',
      'organizations.reviewAgent.getBitbucketReadiness',
      'organizations.reviewAgent.getCouncilEntitlement',
      'organizations.reviewAgent.getGitHubStatus',
      'organizations.reviewAgent.getGitLabStatus',
      'organizations.reviewAgent.getReviewConfig',
      'organizations.reviewAgent.listGitHubRepositories',
      'organizations.reviewAgent.listGitLabRepositories',
      'organizations.seats',
      'organizations.securityAgent.getConfig',
      'organizations.securityAgent.getDashboardStats',
      'organizations.securityAgent.getLastSyncTime',
      'organizations.securityAgent.getOrphanedRepositories',
      'organizations.securityAgent.getPermissionStatus',
      'organizations.securityAgent.getStats',
      'organizations.securityAgent.trackUiInteraction',
      'organizations.settings.getGatewaySettings',
      'organizations.settings.listAvailableModels',
      'organizations.usageStats',
      'personalReviewAgent.getGitHubStatus',
      'personalReviewAgent.getGitLabStatus',
      'personalReviewAgent.getReviewConfig',
      'personalReviewAgent.listGitHubRepositories',
      'personalReviewAgent.listGitLabRepositories',
      'platformIntegrations.listSetupStatus',
      'providerReview.getCapabilities',
      'providerReview.getFileLines',
      'providerReview.getMergeState',
      'providerReview.getPullRequest',
      'providerReview.listChecks',
      'providerReview.listDiscussions',
      'providerReview.listFiles',
      'providerReview.listInbox',
      'reviewMemory.getDashboardSummary',
      'reviewMemory.listProposalsPage',
      'securityAgent.getAnalysis',
      'securityAgent.getAuditReport',
      'securityAgent.getCommandStatus',
      'securityAgent.getCommandStatuses',
      'securityAgent.getConfig',
      'securityAgent.getDashboardStats',
      'securityAgent.getFinding',
      'securityAgent.getLastSyncTime',
      'securityAgent.getOrphanedRepositories',
      'securityAgent.getPermissionStatus',
      'securityAgent.getRepositories',
      'securityAgent.getStats',
      'securityAgent.listActiveCommands',
      'securityAgent.listFindings',
      'securityAgent.trackUiInteraction',
      'spendAlerts.get',
      'spendAlerts.save',
      'todos.items.candidatesForSession',
      'todos.items.create',
      'todos.items.delete',
      'todos.items.forSession',
      'todos.items.get',
      'todos.items.linkSession',
      'todos.items.list',
      'todos.items.move',
      'todos.items.unlinkSession',
      'todos.items.upNext',
      'todos.items.update',
      'todos.lists.create',
      'todos.lists.delete',
      'todos.lists.list',
      'todos.lists.move',
      'todos.lists.update',
      'usageAnalytics.getCoverage',
      'user.getContextBalance',
      'user.getCreditBlocks',
      'user.getCreditGrantHistory',
      'user.getCreditPurchaseHistory',
      'user.getMe',
      'user.getNotificationHistory',
      'user.getNotificationPreferences',
      'user.getProfileLinks',
      'user.hasGatewayUsage',
      'user.invoicesPage',
      'user.revokeCurrentDeviceSession',
      'user.setNotificationPreferences',
      'user.updateProfile',
      'userExports.uiAccess',
    ]);
  });

  test('is sorted, unique and closed to every other path', () => {
    expect([...KILO_API_MOBILE_SESSION_PROCEDURES].sort()).toEqual([
      ...KILO_API_MOBILE_SESSION_PROCEDURES,
    ]);
    expect(new Set(KILO_API_MOBILE_SESSION_PROCEDURES).size).toBe(
      KILO_API_MOBILE_SESSION_PROCEDURES.length
    );
    for (const path of KILO_API_MOBILE_SESSION_PROCEDURES) {
      expect(kiloApiMobileSessionAcceptsProcedure(path)).toBe(true);
    }
    for (const path of ['agentProfiles.createSkillsShSkill', 'user.getMe.extra', 'toString']) {
      expect(kiloApiMobileSessionAcceptsProcedure(path)).toBe(false);
    }
  });

  test('admits only procedures the mobile router mounts', () => {
    expect(KILO_API_MOBILE_SESSION_PROCEDURES.filter(path => !MOUNTED.has(path))).toEqual([]);
  });

  test('keeps the documented exclusions out, each with a category', () => {
    const excluded = Object.keys(KILO_API_MOBILE_SESSION_EXCLUDED_PROCEDURES);
    expect(excluded.filter(path => kiloApiMobileSessionAcceptsProcedure(path))).toEqual([]);
    expect(excluded.filter(path => !MOUNTED.has(path))).toEqual([]);
    expect(
      Object.values(KILO_API_MOBILE_SESSION_EXCLUDED_PROCEDURES).filter(category => !category)
    ).toEqual([]);
  });

  test('refuses an unlisted root procedure and accepts a listed pair under one scope', () => {
    expect(policyFor(['agentProfiles.createSkillsShSkill'], 'mutation', MOBILE_SESSION_SCOPE)).toBe(
      undefined
    );
    expect(
      policyFor(['models.list', 'user.getNotificationPreferences'], 'query', MOBILE_SESSION_SCOPE)
    ).toEqual({
      scope: MOBILE_SESSION_SCOPE,
      allowedClients: ['kilo-mobile'],
    });
    expect(
      policyFor(['modelPreferences.get'], 'query', KILO_API_UTS_SCOPES.modelPreferencesRead)
    ).toEqual({
      scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
      allowedClients: ['kilo-extension'],
    });
  });

  test('refuses a documented exclusion and any batch that mixes it in', () => {
    for (const [path, type] of [
      ['byok.list', 'query'],
      ['webhookTriggers.create', 'mutation'],
      ['userExports.request', 'mutation'],
      ['githubPrReview.mergePullRequest', 'mutation'],
    ] as const) {
      expect(policyFor([path], type, MOBILE_SESSION_SCOPE)).toBeUndefined();
    }
    expect(policyFor(['models.list', 'byok.list'], 'query', MOBILE_SESSION_SCOPE)).toBe(
      KILO_API_UTS_MIXED_SCOPES
    );
  });

  test('registers the scope as a non-PAT, session-bound, account-only grant scope', () => {
    expect(UTS_SCOPE_REGISTRY[MOBILE_SESSION_SCOPE]).toMatchObject({
      audience: 'kilo-api',
      allowedClients: ['kilo-mobile'],
      subjects: { kind: 'any_user' },
      thirdPartySafe: false,
      stepUp: false,
      patEligible: false,
      privileged: false,
      requiresSession: true,
      requiresOrgClaim: false,
      accountOnly: true,
      delegable: false,
      issuance: 'grant',
      delegatesTo: [],
      consentText: null,
      maxLifetimeSeconds: 600,
    });
  });
});
