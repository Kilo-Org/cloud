import { z } from 'zod';

// Kilo-admin procedures inside mixed namespaces, matched by exact name. The admin
// edge network policy re-exports this list, so the MCP guard and edge policy share
// one registry. `stepUp.getStatus` is deliberately not included: edge policy must
// allow step-up bootstrap requests even though the MCP issuer guards them.
export const ADMIN_ONLY_TRPC_PROCEDURES = [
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
] as const;

// Staff-guarded paths without an admin prefix. The Web router checks the guard middleware
// independently; its catalog parity test also checks that the issuer refuses these paths.
const GUARDED_MCP_TARGETS: Record<string, true> = {
  ...Object.fromEntries(ADMIN_ONLY_TRPC_PROCEDURES.map(name => [name, true] as const)),
  'stepUp.getStatus': true,
  // Organization and personal audit-log exports disclose full account history.
  'organizations.securityAuditLog.export': true,
  'securityAuditLog.export': true,
  // Credentials usable outside the delegated call, and account-wide credential changes.
  // Legacy/native callers keep their existing paths.
  'activeSessions.createWebTicket': true,
  'activeSessions.getToken': true,
  'activeSessions.widgetCredential': true,
  'activeSessions.scopedRoster': true,
  'activeSessions.interruptScopedSession': true,
  'appShell.mintHandoff': true,
  'cliSessions.share': true,
  'cliSessionsV2.share': true,
  'dolthub.getInstallationCredentials': true,
  'gitlab.regenerateWebhookSecret': true,
  'kiloChat.getToken': true,
  'kiloPass.getChurnkeyAuthHash': true,
  'kiloPass.getCustomerPortalUrl': true,
  'kiloclaw.createBillingPortalSession': true,
  'kiloclaw.getCustomerPortalUrl': true,
  'kiloclaw.getGoogleSetupCommand': true,
  'kiloclaw.disconnectGoogle': true,
  'kiloclaw.readFile': true,
  'kiloclaw.writeFile': true,
  'organizations.kiloclaw.getGoogleSetupCommand': true,
  'organizations.kiloclaw.disconnectGoogle': true,
  'organizations.kiloclaw.readFile': true,
  'organizations.kiloclaw.writeFile': true,
  'organizations.reviewAgent.rotateGitLabWebhookSecret': true,
  'organizations.subscription.getCustomerPortalUrl': true,
  'organizations.subscription.stopCancellation': true,
  'organizations.subscription.cancelBillingCycleChange': true,
  'organizations.members.resendInvite': true,
  'organizations.members.deleteInvite': true,
  'user.resetAPIKey': true,
  // KiloClaw workspace write/exec/config/secret/pairing surfaces: a delegated
  // caller must not run code on, reconfigure, pair with, or destroy a claw.
  // `readFile`/`writeFile` guards are worthless while these stay open:
  // a CLI run reads the workspace (and its minted API key) back to the caller.
  'kiloclaw.startKiloCliRun': true,
  'kiloclaw.getKiloCliRunStatus': true,
  'kiloclaw.listKiloCliRuns': true,
  'kiloclaw.cancelKiloCliRun': true,
  'kiloclaw.importOpenclawWorkspace': true,
  'kiloclaw.patchOpenclawConfig': true,
  'kiloclaw.patchExecPreset': true,
  'kiloclaw.patchSecrets': true,
  'kiloclaw.patchChannels': true,
  'kiloclaw.patchWebSearchConfig': true,
  'kiloclaw.patchBotIdentity': true,
  'kiloclaw.runDoctor': true,
  'kiloclaw.approvePairingRequest': true,
  'kiloclaw.approveDevicePairingRequest': true,
  'kiloclaw.destroy': true,
  'kiloclaw.cancelPlanSwitch': true,
  'kiloclaw.cancelPlanSwitchAtInstance': true,
  'kiloclaw.restartOpenClaw': true,
  'organizations.kiloclaw.startKiloCliRun': true,
  'organizations.kiloclaw.getKiloCliRunStatus': true,
  'organizations.kiloclaw.listKiloCliRuns': true,
  'organizations.kiloclaw.cancelKiloCliRun': true,
  'organizations.kiloclaw.importOpenclawWorkspace': true,
  'organizations.kiloclaw.patchOpenclawConfig': true,
  'organizations.kiloclaw.patchExecPreset': true,
  'organizations.kiloclaw.patchSecrets': true,
  'organizations.kiloclaw.patchChannels': true,
  'organizations.kiloclaw.patchWebSearchConfig': true,
  'organizations.kiloclaw.patchBotIdentity': true,
  'organizations.kiloclaw.runDoctor': true,
  'organizations.kiloclaw.approvePairingRequest': true,
  'organizations.kiloclaw.approveDevicePairingRequest': true,
  'organizations.kiloclaw.destroy': true,
  'organizations.kiloclaw.restartOpenClaw': true,
  'organizations.kiloclaw.createAgent': true,
  'organizations.kiloclaw.deleteAgent': true,
  // Out-of-band credential/state mints and secret writes: each one hands the
  // caller a credential or an OAuth state usable outside this delegated call.
  'githubApps.mintInstallState': true,
  'githubApps.beginConnection': true,
  'githubApps.selectConnectionInstallation': true,
  'githubApps.cancelPendingInstallation': true,
  'githubApps.connectUserAuthorization': true,
  'githubApps.disconnectUserAuthorization': true,
  'githubApps.disconnectConnection': true,
  'githubApps.uninstallApp': true,
  'claudeBilling.remove': true,
  'openAiChatGpt.disconnect': true,
  'openAiChatGpt.setEnabled': true,
  'byok.create': true,
  'byok.update': true,
  'byok.delete': true,
  'byok.createPrivateProvider': true,
  'byok.updatePrivateProvider': true,
  'gitlab.connectWithPAT': true,
  'organizations.bitbucket.connect': true,
  'organizations.bitbucket.replaceToken': true,
  'webhookTriggers.create': true,
  'webhookTriggers.update': true,
  // Account-security, push-registration and legal-consent mutations: a
  // delegated agent must not delete the account, end its sessions, change its
  // sign-in factors, take over its push tokens, or accept terms for it.
  'user.requestAccountDeletion': true,
  'user.requestAccountDeletionChallenge': true,
  'user.signOutBrowserSessions': true,
  'user.revokeDeviceSessionById': true,
  'user.deletePasskey': true,
  'user.renamePasskey': true,
  'user.unlinkAuthProvider': true,
  'user.linkAuthProvider': true,
  'user.requestSignInMethodChangeCode': true,
  'user.getMyPushTokens': true,
  'user.registerPushToken': true,
  'user.unregisterPushToken': true,
  'moderation.acceptTerms': true,
  // Account-wide organization discovery and membership mutations.
  'organizations.list': true,
  // Cross-organization instance discovery: it lists personal and every-org
  // instances with org names, so a delegated caller never reads it.
  'kiloclaw.listAllInstances': true,
  'organizations.members.invite': true,
  'organizations.members.update': true,
  'organizations.members.remove': true,
  'organizations.members.setChildMemberships': true,
  // Billing, checkout and payment mutations (the SUPPORT_NEVER_KEYS payment
  // subset): a delegated caller never moves money or changes a plan.
  'organizations.autoTopUp.toggle': true,
  'organizations.autoTopUp.changePaymentMethod': true,
  'organizations.autoTopUp.updateAmount': true,
  'organizations.autoTopUp.updateThreshold': true,
  'organizations.autoTopUp.removePaymentMethod': true,
  'organizations.subscription.cancel': true,
  'organizations.subscription.updateSeatCount': true,
  'organizations.subscription.changeBillingCycle': true,
  'organizations.subscription.getSubscriptionStripeUrl': true,
  'organizations.billingDetails.get': true,
  'organizations.billingDetails.updateCustomer': true,
  'organizations.billingDetails.addTaxId': true,
  'organizations.billingDetails.deleteTaxId': true,
  'organizations.kiloPass.createCheckout': true,
  'organizations.kiloPass.cancel': true,
  'organizations.cloudAgentNext.createWorktreeChat': true,
  // KiloClaw provisioning, whole-config writes, agent edits and restarts.
  'kiloclaw.provision': true,
  'kiloclaw.updateConfig': true,
  'kiloclaw.restoreConfig': true,
  'kiloclaw.restartMachine': true,
  'kiloclaw.patchConfig': true,
  'kiloclaw.updateKiloCodeConfig': true,
  'kiloclaw.createAgent': true,
  'kiloclaw.deleteAgent': true,
  'kiloclaw.updateAgent': true,
  'kiloclaw.updateAgentBindings': true,
  'kiloclaw.updateAgentDefaults': true,
  'kiloclaw.installFromSource': true,
  'organizations.kiloclaw.provision': true,
  'organizations.kiloclaw.updateConfig': true,
  'organizations.kiloclaw.restoreConfig': true,
  'organizations.kiloclaw.restartMachine': true,
  'organizations.kiloclaw.patchConfig': true,
  'organizations.kiloclaw.updateKiloCodeConfig': true,
  'organizations.kiloclaw.updateAgent': true,
  'organizations.kiloclaw.updateAgentBindings': true,
  'organizations.kiloclaw.updateAgentDefaults': true,
  // KiloClaw and personal-plan billing and subscription lifecycle.
  'kiloclaw.createSubscriptionCheckout': true,
  'kiloclaw.enrollWithCredits': true,
  'kiloclaw.createKiloPassUpsellCheckout': true,
  'kiloclaw.cancelSubscription': true,
  'kiloclaw.cancelSubscriptionAtInstance': true,
  'kiloclaw.switchPlan': true,
  'kiloclaw.switchPlanAtInstance': true,
  'kiloclaw.reactivateSubscription': true,
  'kiloclaw.reactivateSubscriptionAtInstance': true,
  'kiloclaw.acceptConversion': true,
  'kiloclaw.acceptConversionAtInstance': true,
  'kiloclaw.continueCommitAsStandard': true,
  // Personal billing, auto top-up and credit transfers.
  'organizations.funds.distribute': true,
  'organizations.kiloPass.updateAllocation': true,
  'organizations.kiloPass.resume': true,
  'organizations.kiloPass.reconcilePayment': true,
  'organizations.kiloPass.retryRun': true,
  'user.toggleAutoTopUp': true,
  'user.updateAutoTopUpAmount': true,
  'user.changeAutoTopUpPaymentMethod': true,
  'user.removeAutoTopUpPaymentMethod': true,
  'kiloPass.createCheckoutSession': true,
  'kiloPass.activateCheckoutHosting': true,
  'kiloPass.cancelSubscription': true,
  'kiloPass.resumeCancelledSubscription': true,
  'kiloPass.resumePausedSubscription': true,
  'kiloPass.scheduleChange': true,
  'kiloPass.cancelScheduledChange': true,
  'codingPlans.subscribe': true,
  'codingPlans.cancel': true,
  // Glanceable activity tokens are device registrations like push tokens.
  'user.registerActivityToken': true,
  'user.unregisterActivityToken': true,
};

const GUARDED_MCP_PREFIX = /(?:^|\.)admin|^debug(?:\.|$)/i;

/** Path-only guard for the issuer, which does not have the router or its middleware. */
export function isGuardedMcpTarget(path: string): boolean {
  // Every data-export procedure: an export is a full account/organization
  // disclosure, so the whole family stays behind approval as it grows.
  if (path.startsWith('userExports.')) return true;
  return GUARDED_MCP_PREFIX.test(path) || Object.hasOwn(GUARDED_MCP_TARGETS, path);
}

const TenantInputSchema = z.object({ organizationId: z.uuid() });

const ORGANIZATION_SELECTORS = [
  'organizationId',
  'organization_id',
  'organizationIds',
  'targetOrganizationId',
] as const;
type OrganizationSelector = (typeof ORGANIZATION_SELECTORS)[number];

export type McpInvokeTenant =
  | { kind: 'personal' | 'resource' }
  | { kind: 'org_selector'; selectors: readonly OrganizationSelector[] };

/**
 * The two global model reads a `kilo-mcp:catalog.read` consent covers. They take no input.
 */
export const MCP_DELEGATED_READ_PATHS = {
  'models.preferred': true,
  'models.providerNames': true,
} as const;

export function isMcpDelegatedReadPath(path: string): boolean {
  return Object.hasOwn(MCP_DELEGATED_READ_PATHS, path);
}

export const MCP_ORG_PENDING_INTERACTIONS_PATH =
  'organizations.cloudAgentNext.getPendingInteractions';

export const ORG_PENDING_INTERACTIONS_PROCEDURE = MCP_ORG_PENDING_INTERACTIONS_PATH;

/** Global model catalog reads that take no organization and are safe for any catalog.invoke caller. */
const GLOBAL_MODEL_READ_TARGETS: Record<string, true> = {
  'models.list': true,
  'models.defaults': true,
  'models.stats': true,
};

// These targets are global or authorize access using the review's stored owner.
const RESOURCE_TARGETS: Record<string, true> = {
  ...GLOBAL_MODEL_READ_TARGETS,
  ...MCP_DELEGATED_READ_PATHS,
  'publicReports.getLeaderboardModelProviderUsage': true,
  'publicReports.getLeaderboardModelUsage': true,
  'publicReports.getLeaderboardProviderRace': true,
  'publicReports.listOssSponsors': true,
  'marketplace.listAgents': true,
  'marketplace.listMcps': true,
  'marketplace.listModes': true,
  'marketplace.listPlugins': true,
  'marketplace.listSkills': true,
  'codeReviews.get': true,
  'codeReviews.getReviewStreamInfo': true,
  'codeReviews.getSessionMessages': true,
  'codeReviews.retrigger': true,
  'codeReviews.cancel': true,
};

/**
 * Computes the MCP invoke tenant for a catalog target from its path and published
 * input schema. The inputless model reads are published with an empty schema object;
 * normalize that to no schemas so they classify as resource-scoped.
 */
export function mcpInvokeTenantForCatalogTarget(
  path: string,
  inputSchema: Record<string, unknown>
): McpInvokeTenant {
  const inputlessModel =
    Object.hasOwn(GLOBAL_MODEL_READ_TARGETS, path) || isMcpDelegatedReadPath(path);
  const schemas = inputlessModel && Object.keys(inputSchema).length === 0 ? [] : [inputSchema];
  return mcpInvokeTenantForTarget(path, schemas);
}

const JSON_SCHEMA_COMBINATORS = ['allOf', 'anyOf', 'oneOf'] as const;

function schemaDeclaresSelector(schema: unknown, selector: OrganizationSelector): boolean {
  if (schema === null || typeof schema !== 'object') return false;
  if ('properties' in schema) {
    const { properties } = schema;
    if (properties && typeof properties === 'object' && Object.hasOwn(properties, selector)) {
      return true;
    }
  }
  // Only root properties select a tenant; alternatives and chained inputs can declare them.
  for (const key of JSON_SCHEMA_COMBINATORS) {
    const branches: unknown = Reflect.get(schema, key);
    if (
      Array.isArray(branches) &&
      branches.some(branch => schemaDeclaresSelector(branch, selector))
    ) {
      return true;
    }
  }
  return false;
}

function containsReference(schema: unknown): boolean {
  return (
    schema !== null &&
    typeof schema === 'object' &&
    (Object.hasOwn(schema, '$ref') || Object.values(schema).some(containsReference))
  );
}

export function mcpInvokeTenantForTarget(
  path: string,
  inputSchemas: readonly unknown[]
): McpInvokeTenant {
  const selectors = ORGANIZATION_SELECTORS.filter(selector =>
    inputSchemas.some(schema => schemaDeclaresSelector(schema, selector))
  );
  if (selectors.length > 0) return { kind: 'org_selector', selectors };

  // An opaque input is not evidence that a resource target stayed organization-independent.
  if (
    Object.hasOwn(RESOURCE_TARGETS, path) &&
    inputSchemas.every(
      schema =>
        schema !== null &&
        typeof schema === 'object' &&
        Object.keys(schema).some(key => key !== '$schema') &&
        !containsReference(schema)
    )
  ) {
    return { kind: 'resource' };
  }
  return { kind: 'personal' };
}

const InvokeSelectorsSchema = z.object({
  organizationId: z.uuid().nullish(),
  organization_id: z.uuid().nullish(),
  organizationIds: z.array(z.uuid()).optional(),
  targetOrganizationId: z.uuid().nullish(),
});

export function mcpInvokeTenantMatches(
  signedOrg: string | null,
  input: unknown,
  tenant: McpInvokeTenant
): boolean {
  if (signedOrg !== null && tenant.kind === 'personal') return false;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return signedOrg === null || tenant.kind === 'resource';
  }
  const parsed = InvokeSelectorsSchema.safeParse(input);
  if (!parsed.success) return false;
  const { organizationId, organization_id, organizationIds, targetOrganizationId } = parsed.data;
  if (signedOrg === null) {
    return (
      (organizationId === undefined || organizationId === null) &&
      (organization_id === undefined || organization_id === null) &&
      (targetOrganizationId === undefined || targetOrganizationId === null) &&
      !organizationIds?.length
    );
  }

  const expectedOrg = signedOrg.toLowerCase();
  function matches(orgId: string | null): boolean {
    return orgId !== null && orgId.toLowerCase() === expectedOrg;
  }
  if (
    (organizationId !== undefined && !matches(organizationId)) ||
    (organization_id !== undefined && !matches(organization_id)) ||
    (targetOrganizationId !== undefined && !matches(targetOrganizationId)) ||
    (organizationIds !== undefined && !organizationIds.every(matches))
  ) {
    return false;
  }
  return (
    tenant.kind === 'resource' ||
    (tenant.kind === 'org_selector' &&
      tenant.selectors.some(selector => {
        const value = parsed.data[selector];
        return value !== undefined && value !== null && value.length > 0;
      }))
  );
}

/** The dedicated pending-interactions scope requires an explicit signed organization. */
export function mcpInvokeRequiredOrganizationMatches(
  signedOrg: string | null,
  input: unknown
): boolean {
  if (signedOrg === null) return false;
  const parsed = TenantInputSchema.safeParse(input);
  return parsed.success && parsed.data.organizationId.toLowerCase() === signedOrg.toLowerCase();
}

/** These queries keep project IDs out of the URL; other queries use GET. */
export function isMcpPostQuery(path: string): boolean {
  return path === 'organizations.requestLogs.list' || path === 'requestLogs.list';
}
