/**
 * The procedure paths the MCP catalog withholds even though no path segment is internal.
 *
 * `activeSessions.widgetCredential` mints a 30-day Home widget bearer and only native device
 * sessions may call it, so no MCP credential can use it. The `agentBriefing` generation and
 * consent mutations spend the context's balance behind a cost disclosure that only a person in
 * the app can acknowledge; an MCP agent could otherwise mint the estimate token itself and bypass
 * that consent.
 */
const NATIVE_ONLY_PATHS: Record<string, true> = {
  // Setup launch accepts credentials. Approval, force-publish and revert require app confirmation.
  'cloudEnvironments.setupRuns.start': true,
  'cloudEnvironments.setupRuns.resolveNetworkRequests': true,
  'cloudEnvironments.setupRuns.resolveSecretRequests': true,
  'cloudEnvironments.setupRuns.publish': true,
  'cloudEnvironments.setupRuns.revert': true,
  // Bulk status batching serves the native new-session form; MCP keeps the single-environment read.
  'cloudEnvironments.buildStatuses': true,
  // AWS onboarding issues signed launch links and binds a customer role in the app only. Stack
  // update commands and disconnect work with the bound customer role behind in-app confirmation.
  'awsCompute.prepare': true,
  'awsCompute.instructions': true,
  'awsCompute.validate': true,
  'awsCompute.updateInstructions': true,
  'awsCompute.disconnect': true,
  'awsCompute.discardDraft': true,
  'organizations.awsCompute.prepare': true,
  'organizations.awsCompute.instructions': true,
  'organizations.awsCompute.validate': true,
  'organizations.awsCompute.updateInstructions': true,
  'organizations.awsCompute.disconnect': true,
  'organizations.awsCompute.discardDraft': true,
  // Org admins set MCP guardrail policy in the app only. Clients read the policy and report
  // connections through /api/organizations/[id]/guardrails, which is not part of the tRPC catalog.
  'organizations.mcpGuardrails.add': true,
  'organizations.mcpGuardrails.addMany': true,
  'organizations.mcpGuardrails.update': true,
  'organizations.mcpGuardrails.setStatus': true,
  'organizations.mcpGuardrails.setEnforcement': true,
  'organizations.mcpGuardrails.approveConnection': true,
  'organizations.mcpGuardrails.delete': true,
  'organizations.guardrails.update': true,
  // Disabling a gateway or pinning a data region changes routing for every member, so org admins
  // set it in the app only.
  'organizations.settings.updateGatewaySettings': true,
  // Falling back to Kilo credits decides who pays when BYOK cannot serve, so an MCP caller must not
  // turn it on; the owner sets it in the app only.
  'byok.setKiloCreditsFallback': true,
  // Browser control decides whether agents get browser tools at all and which origins they act on
  // without asking. An MCP caller must not widen its own authorization, so org admins set it in
  // the app only; clients read the policy from /api/organizations/[id]/browser-policy.
  'organizations.settings.updateBrowserControl': true,
  // Only an org admin in the dashboard may re-enable uploads from members' devices.
  'organizations.settings.updateLocalSessionSync': true,
  // The group member picker's typeahead is a mobile-only read; MCP callers already
  // read groups and full rosters through organizations.groups.list/get and
  // organizations.withMembers.
  'organizations.groups.searchMembers': true,
  // Profile variable writes store encrypted secrets. Single-variable setVar is already published
  // for MCP callers; withhold the bulk form so a web-editor batching optimization does not widen
  // the MCP secret-writing surface.
  'agentProfiles.setVars': true,
  // Bulk attachment presign mints several upload URLs in one call for the native composer's
  // coalesced request. MCP callers already have the single-item presign, so withhold the batch
  // form instead of widening the presigned URL-minting surface.
  'cloudAgentNext.getAttachmentUploadUrls': true,
  'organizations.cloudAgentNext.getAttachmentUploadUrls': true,
  'activeSessions.widgetCredential': true,
  // Installed native builds still take the relay token and the app-shell hand-off here; both are
  // credential issuers a person's app calls, not MCP actions.
  'activeSessions.getToken': true,
  // Scoped-roster reads and interrupts require an interactive UTS browser session and reject
  // delegated MCP callers with PRECONDITION_FAILED.
  'activeSessions.scopedRoster': true,
  'activeSessions.interruptScopedSession': true,
  'appShell.mintHandoff': true,
  'agentBriefing.updateContextPreferences': true,
  // Starting a benchmark requires the pool owner's confirmation of the estimate in the app.
  'customRouterBenchmarks.start': true,
  // Stores a raw GitHub credential as the user's personal identity.
  'githubApps.provideUserToken': true,
  // Signing-key mutations take private key material, which an MCP credential must not handle.
  'githubApps.generateUserSigningKey': true,
  'githubApps.removeUserSigningKey': true,
  // "Start fresh" irreversibly discards a workspace's changes behind an in-app confirmation.
  'cloudAgentNext.removeWorkspaceSnapshot': true,
  'organizations.cloudAgentNext.removeWorkspaceSnapshot': true,
  // Artifact deletion confirms per file and treats the expected hash as a staleness guard,
  // so an MCP caller must not bypass that in-app confirmation.
  'cloudAgentNext.deleteWorkspaceArtifact': true,
  'organizations.cloudAgentNext.deleteWorkspaceArtifact': true,
  'cloudAgentNext.reportTerminalClientFailure': true,
  'cloudAgentNext.reportSandboxStatusStreamFailure': true,
  'cloudAgentNext.reportChatStreamTicketFailure': true,
  // Sharing a Claude payer binds a paid Claude organization to another Kilo scope.
  'claudeBilling.share': true,
  'claudeBilling.sharePersonal': true,
  // A person accepts a model's data terms on the consent page; an agent must not accept them.
  'customLlmDataConsent.accept': true,
  // Mints a one-time token for a page the native app opens in its in-app browser. The
  // token is only useful with the browser that receives the shell cookie, so it is an
  // app-internal hand-off, not an API for agents.
  // Native reconnect reconciles this installation's push and live activity registrations.
  'user.lookupDeliveryRegistrations': true,
  // Self-serve avatar upload/removal accepts binary image payloads and is an interactive profile UI action.
  'user.uploadAvatar': true,
  'user.removeAvatar': true,
  // The consolidated usage dashboard fans out every shared widget in one
  // authenticated request for the web dashboard. MCP callers use the
  // individual published usageAnalytics read procedures instead.
  'usageAnalytics.getDashboard': true,
  // The web request table reads summaries and loads raw headers and body only for its in-app detail
  // view. Both procedures are web-internal, and request details carry captured credentials, so
  // withhold them from MCP callers.
  'webhookTriggers.listRequestSummaries': true,
  'webhookTriggers.getRequestDetails': true,
};

/**
 * Whether a procedure path is internal-only. A path is internal when it is in
 * {@link NATIVE_ONLY_PATHS} or any segment is `test` or starts with `admin` or
 * `dev` — the routers name admin and dev-only procedures `adminX` and `devX`
 * (for example `organizations.admin.grantCredit` and `slack.devRemoveDbRowOnly`).
 * `test` stays exact-only so user-facing calls such as `slack.testConnection`
 * remain published, and `debug` stays published too: its rows carry a
 * `debug: true` marker and are guarded wherever they are offered or called.
 * Subscriptions are never exported regardless of this check.
 */
export function isDenylistedPath(path: string): boolean {
  if (Object.hasOwn(NATIVE_ONLY_PATHS, path)) return true;
  // Code indexing is disabled (all procedures return 404 NOT_FOUND); withhold from the MCP catalog.
  if (path.startsWith('codeIndexing.')) return true;
  return path.split('.').some(segment => {
    const lower = segment.toLowerCase();
    return lower === 'test' || lower.startsWith('admin') || lower.startsWith('dev');
  });
}
