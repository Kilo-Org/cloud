import { describe, expect, it } from 'vitest';
import {
  ADMIN_ONLY_TRPC_PROCEDURES,
  isMcpDelegatedReadPath,
  isGuardedMcpTarget,
  mcpInvokeRequiredOrganizationMatches,
  mcpInvokeTenantForCatalogTarget,
  mcpInvokeTenantForTarget,
  mcpInvokeTenantMatches,
  MCP_DELEGATED_READ_PATHS,
  ORG_PENDING_INTERACTIONS_PROCEDURE,
} from './mcp-invoke';

const org = 'abcdefab-0000-4000-8000-000000000001';
const otherOrg = 'abcdefab-0000-4000-8000-000000000002';

describe('MCP invoke tenant binding', () => {
  const resource = mcpInvokeTenantForTarget('codeReviews.retrigger', [
    { properties: { reviewId: {} } },
  ]);

  it.each([
    [undefined, true, true, false],
    [{ reviewId: 'review-id' }, true, true, false],
    [{ organizationId: org.toUpperCase() }, false, true, true],
    [{ organizationId: otherOrg }, false, false, false],
    [{ organizationId: 'not-a-uuid' }, false, false, false],
    [{ organizationId: null }, true, false, false],
    [{ organizationId: undefined }, true, true, false],
    [{ organization_id: null }, true, false, false],
    [{ organizationIds: [] }, true, true, false],
    [{ organizationIds: org }, false, false, false],
    [{ organizationIds: [123] }, false, false, false],
    [{ organizationIds: [org, otherOrg] }, false, false, false],
    [{ organizationId: org, organization_id: otherOrg }, false, false, true],
  ] as const)(
    'checks the invoke and pending-interactions gates for input %j',
    (input, personalInvoke, orgInvoke, pendingRead) => {
      expect(mcpInvokeTenantMatches(null, input, resource)).toBe(personalInvoke);
      expect(mcpInvokeTenantMatches(org, input, resource)).toBe(orgInvoke);
      expect(mcpInvokeRequiredOrganizationMatches(org, input)).toBe(pendingRead);
      expect(mcpInvokeRequiredOrganizationMatches(null, input)).toBe(false);
    }
  );

  it('counts only declared organization selectors toward the required match', () => {
    const schema = {
      allOf: [
        { properties: { name: {} } },
        { anyOf: [{ properties: { organizationId: {} } }, { type: 'null' }] },
      ],
    };
    const tenant = mcpInvokeTenantForTarget('agentProfiles.create', [schema]);
    expect(mcpInvokeTenantMatches(org, { organization_id: org }, tenant)).toBe(false);
    expect(mcpInvokeTenantMatches(org, { organizationId: org }, tenant)).toBe(true);
  });

  it('does not interpret a nested organization field as the tenant selector', () => {
    const schema = { properties: { filters: { properties: { organizationId: {} } } } };
    const tenant = mcpInvokeTenantForTarget('agentProfiles.list', [schema]);
    expect(mcpInvokeTenantMatches(org, { filters: { organizationId: org } }, tenant)).toBe(false);
  });

  it.each([{}, { $schema: 'https://json-schema.org/draft/2020-12/schema' }, { $ref: '#/$defs/x' }])(
    'refuses an organization grant when an allowlisted procedure has opaque input %j',
    schema => {
      const tenant = mcpInvokeTenantForTarget('codeReviews.retrigger', [schema]);
      expect(mcpInvokeTenantMatches(org, { reviewId: 'review-id' }, tenant)).toBe(false);
    }
  );

  it('keeps the delegated model reads and pending-interactions path canonical', () => {
    expect(Object.keys(MCP_DELEGATED_READ_PATHS)).toEqual([
      'models.preferred',
      'models.providerNames',
    ]);
    for (const path of ['models.preferred', 'models.providerNames']) {
      expect(isMcpDelegatedReadPath(path)).toBe(true);
      const resource = mcpInvokeTenantForTarget(path, []);
      expect(resource).toEqual({ kind: 'resource' });
      expect(mcpInvokeTenantMatches(org, undefined, resource)).toBe(true);
    }
    expect(isMcpDelegatedReadPath('models.list')).toBe(false);
    expect(isMcpDelegatedReadPath('models.defaults')).toBe(false);
    expect(isMcpDelegatedReadPath('models.stats')).toBe(false);
    expect(isMcpDelegatedReadPath('models.statsBySlug')).toBe(false);
    expect(ORG_PENDING_INTERACTIONS_PROCEDURE).toBe(
      'organizations.cloudAgentNext.getPendingInteractions'
    );
  });

  it.each([
    'models.list',
    'models.preferred',
    'models.providerNames',
    'models.defaults',
    'models.stats',
  ])('classifies inputless model read %s with an empty schema as resource-scoped', path => {
    const tenant = mcpInvokeTenantForCatalogTarget(path, {});
    expect(tenant).toEqual({ kind: 'resource' });
    expect(mcpInvokeTenantMatches(org, undefined, tenant)).toBe(true);
    expect(mcpInvokeTenantMatches(null, undefined, tenant)).toBe(true);
  });

  it('classifies the slug model stats read as a resource target for catalog callers', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { slug: { type: 'string', minLength: 1 } },
      required: ['slug'],
    };
    const tenant = mcpInvokeTenantForCatalogTarget('models.statsBySlug', schema);
    expect(tenant).toEqual({ kind: 'resource' });
    expect(mcpInvokeTenantMatches(org, { slug: 'model' }, tenant)).toBe(true);
    expect(mcpInvokeTenantMatches(null, { slug: 'model' }, tenant)).toBe(true);
    expect(mcpInvokeTenantForCatalogTarget('models.statsBySlug', {})).toEqual({ kind: 'personal' });
  });

  it('keeps non-model targets with an empty schema personal', () => {
    expect(mcpInvokeTenantForCatalogTarget('user.getMe', {})).toEqual({ kind: 'personal' });
  });

  it.each([
    'publicReports.getLeaderboardModelProviderUsage',
    'publicReports.getLeaderboardModelUsage',
    'publicReports.getLeaderboardProviderRace',
    'publicReports.listOssSponsors',
    'marketplace.listAgents',
    'marketplace.listMcps',
    'marketplace.listModes',
    'marketplace.listPlugins',
    'marketplace.listSkills',
  ])('binds a signed organization to the global public report %s', path => {
    const resource = mcpInvokeTenantForTarget(path, [
      { type: 'object', properties: { limit: { type: 'integer' } } },
    ]);

    expect(resource).toEqual({ kind: 'resource' });
    expect(mcpInvokeTenantMatches(null, undefined, resource)).toBe(true);
    expect(mcpInvokeTenantMatches(org, {}, resource)).toBe(true);
    expect(mcpInvokeTenantMatches(org, { organizationId: otherOrg }, resource)).toBe(false);

    const inputless = mcpInvokeTenantForTarget(path, []);
    expect(inputless).toEqual({ kind: 'resource' });
    expect(mcpInvokeTenantMatches(org, undefined, inputless)).toBe(true);
  });

  describe('guarded MCP targets', () => {
    it.each([
      'cliSessions.share',
      'cliSessionsV2.share',
      'kiloclaw.startKiloCliRun',
      'kiloclaw.disconnectGoogle',
      'organizations.kiloclaw.disconnectGoogle',
      'kiloclaw.getKiloCliRunStatus',
      'kiloclaw.importOpenclawWorkspace',
      'kiloclaw.patchSecrets',
      'kiloclaw.patchWebSearchConfig',
      'kiloclaw.patchBotIdentity',
      'kiloclaw.runDoctor',
      'organizations.kiloclaw.patchWebSearchConfig',
      'organizations.kiloclaw.patchBotIdentity',
      'organizations.kiloclaw.runDoctor',
      'kiloclaw.approvePairingRequest',
      'kiloclaw.destroy',
      'kiloclaw.cancelPlanSwitch',
      'kiloclaw.cancelPlanSwitchAtInstance',
      'kiloclaw.restartOpenClaw',
      'organizations.kiloclaw.restartOpenClaw',
      'kiloPass.activateCheckoutHosting',
      'organizations.kiloPass.resume',
      'organizations.kiloPass.reconcilePayment',
      'organizations.kiloPass.retryRun',
      'organizations.kiloclaw.startKiloCliRun',
      'organizations.kiloclaw.patchOpenclawConfig',
      'organizations.kiloclaw.approveDevicePairingRequest',
      'githubApps.mintInstallState',
      'githubApps.beginConnection',
      'githubApps.selectConnectionInstallation',
      'githubApps.cancelPendingInstallation',
      'githubApps.connectUserAuthorization',
      'githubApps.disconnectUserAuthorization',
      'githubApps.disconnectConnection',
      'githubApps.uninstallApp',
      'claudeBilling.remove',
      'openAiChatGpt.disconnect',
      'openAiChatGpt.setEnabled',
      'kiloclaw.listAllInstances',
      'byok.create',
      'byok.createPrivateProvider',
      'byok.updatePrivateProvider',
      'gitlab.connectWithPAT',
      'organizations.bitbucket.connect',
      'organizations.bitbucket.replaceToken',
      'webhookTriggers.create',
      'webhookTriggers.update',
      'user.requestAccountDeletion',
      'user.requestAccountDeletionChallenge',
      'user.signOutBrowserSessions',
      'user.revokeDeviceSessionById',
      'user.deletePasskey',
      'user.renamePasskey',
      'user.unlinkAuthProvider',
      'user.linkAuthProvider',
      'user.requestSignInMethodChangeCode',
      'user.getMyPushTokens',
      'user.registerPushToken',
      'user.unregisterPushToken',
      'moderation.acceptTerms',
      'organizations.securityAuditLog.export',
      'securityAuditLog.export',
      'userExports.request',
      'userExports.requestOrganization',
      'userExports.createDownload',
      'organizations.list',
      'organizations.members.invite',
      'organizations.members.resendInvite',
      'organizations.members.deleteInvite',
      'organizations.subscription.stopCancellation',
      'organizations.subscription.cancelBillingCycleChange',
      'organizations.members.update',
      'organizations.members.remove',
      'organizations.members.setChildMemberships',
      'organizations.autoTopUp.toggle',
      'organizations.subscription.cancel',
      'organizations.billingDetails.updateCustomer',
      'organizations.kiloPass.createCheckout',
      'organizations.cloudAgentNext.createWorktreeChat',
      'kiloclaw.provision',
      'kiloclaw.updateConfig',
      'kiloclaw.restartMachine',
      'kiloclaw.createSubscriptionCheckout',
      'kiloclaw.cancelSubscription',
      'organizations.kiloclaw.provision',
      'organizations.kiloclaw.updateAgent',
      'organizations.funds.distribute',
      'user.toggleAutoTopUp',
      'kiloPass.createCheckoutSession',
      'codingPlans.subscribe',
      'user.registerActivityToken',
      'user.unregisterActivityToken',
    ])('guards %s', path => {
      expect(isGuardedMcpTarget(path)).toBe(true);
    });

    it.each([
      'user.getMe',
      'codeReviews.get',
      'organizations.securityAuditLog.list',
      'organizations.securityAuditLog.getSummary',
      'organizations.securityAuditLog.getActionTypes',
      'securityAuditLog.list',
      'organizations.auditLogs.list',
    ])('leaves %s unguarded', path => {
      expect(isGuardedMcpTarget(path)).toBe(false);
    });

    it.each(ADMIN_ONLY_TRPC_PROCEDURES)('guards canonical admin-only procedure %s', path => {
      expect(isGuardedMcpTarget(path)).toBe(true);
    });

    it('keeps the canonical admin-only procedure registry complete', () => {
      expect(ADMIN_ONLY_TRPC_PROCEDURES).toEqual([
        'organizations.reviewAgent.triggerBitbucketCodeReview',
        'organizations.seatPurchases',
        'organizations.sso.addSsoDomain',
        'organizations.sso.createConfig',
        'organizations.sso.deleteConfig',
        'organizations.sso.generateAdminPortalLink',
        'organizations.sso.removeSsoDomain',
        'organizations.updatePlan',
        'organizations.updateSeatsRequired',
        'test.adminHello',
      ]);
    });

    it('guards step-up status without listing it as an admin-only procedure', () => {
      expect(isGuardedMcpTarget('stepUp.getStatus')).toBe(true);
      expect(ADMIN_ONLY_TRPC_PROCEDURES).not.toContain('stepUp.getStatus');
    });

    it('binds targetOrganizationId to the signed tenant', () => {
      const tenant = mcpInvokeTenantForTarget('githubApps.assignReviewRepository', [
        { properties: { organizationId: {}, targetOrganizationId: {} } },
      ]);
      expect(mcpInvokeTenantMatches(null, { targetOrganizationId: org }, tenant)).toBe(false);
      expect(
        mcpInvokeTenantMatches(org, { organizationId: org, targetOrganizationId: otherOrg }, tenant)
      ).toBe(false);
      expect(
        mcpInvokeTenantMatches(org, { organizationId: org, targetOrganizationId: org }, tenant)
      ).toBe(true);
    });
  });
});
