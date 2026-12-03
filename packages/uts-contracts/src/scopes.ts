import type { UtsEnvironment } from './environment';
import { UTS_ACCESS_TOKEN_LIFETIME_SECONDS, audienceOfScope } from './token';
import { UTS_RUNTIME_DELEGATION_ACTOR, UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
  SESSION_INGEST_RUNTIME_WRITE_SCOPE,
} from './session-ingest-runtime';

/**
 * The UTS scope registry (design 5.3): every scope a UTS token, a PAT or an org bot key can carry.
 * A scope names one permission on one service, `<audience>:<permission>`. Verifiers read this
 * table to check that a UTS token's scope exists and belongs to their audience (design 7), and UTS
 * checks it before it creates a PAT or an org bot key. `test/repo/scope-registry.test.ts` in
 * `services/uts` checks every entry against the rules below.
 */

/** The audience of the UTS account API and the PAT probe route, both on the issuer origin. */
export const UTS_ACCOUNT_AUDIENCE = 'uts';

/** The audience of the Kilo API, the web app's own routes. The STS service audience is `web`. */
export const KILO_API_AUDIENCE = 'kilo-api';
export const KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE =
  'kilo-api:runtime-organization-models.read';
export const KILO_API_DEV_FIXTURES_WRITE_SCOPE = 'kilo-api:dev-fixtures.write';

/** The marker in `allowedClients` for clients that register by a Client ID Metadata Document. */
export const THIRD_PARTY_CLIENTS = 'third_party';

/** The scoped browser permission to delete the caller's own personal session tree. */
export const SESSION_INGEST_DELETE_SCOPE = 'session-ingest:sessions.delete-personal';

/** The roles of an organization membership (`uts.org_role`). */
export const UTS_ORG_ROLES = ['owner', 'admin', 'member', 'billing_manager'] as const;
export type UtsOrgRole = (typeof UTS_ORG_ROLES)[number];

/**
 * Who can hold a scope: any user; only a member of the organization the token is bound to, in any
 * role or in one of the listed roles at mint; or the people on a named staff list (for the
 * development-read and database-lease scopes, the STS person policy, design 4.3).
 */
export type ScopeSubjects =
  | { kind: 'any_user' }
  | { kind: 'org_member'; roles: 'any' | readonly UtsOrgRole[] }
  | { kind: 'staff'; list: string };

export type UtsScopeEntry = {
  /** The one service that accepts the scope; always the part of the scope before the colon. */
  audience: string;
  /** Caps the lifetime of an access token for this scope, in seconds. */
  maxLifetimeSeconds: number;
  /** First-party client ids, and `third_party` when any third-party client may ask for it. */
  allowedClients: readonly string[];
  subjects: ScopeSubjects;
  /** Whether a third-party client can request it; true exactly when `allowedClients` says so. */
  thirdPartySafe: boolean;
  /** Whether the mint needs a passkey step-up. */
  stepUp: boolean;
  /** Whether a PAT or an org bot key can carry it. */
  patEligible: boolean;
  /** Whether the mint raises a high-severity audit event. */
  privileged: boolean;
  /**
   * Whether a token for it must name a session-bound grant in `sid`. A PAT or an org bot key never
   * satisfies it, so no scope is both session-bound and PAT-eligible. Verifiers map this through
   * their scope registry port; a route can also require a session itself.
   */
  requiresSession: boolean;
  /**
   * Whether a token for it must carry the `org` claim, the organization the subject acts in; true
   * exactly when the eligible subjects are the members of that organization. Verifiers map this
   * through their scope registry port and compare the claim with the request (design 5.8, 7).
   */
  requiresOrgClaim: boolean;
  /**
   * Whether the scope acts for the account alone: a mint that names an organization is refused
   * and no token for it carries an `org` claim. Absent means the scope may be organization-bound.
   */
  accountOnly?: boolean;
  /**
   * Whether a delegated token (RFC 8693, with an `act` actor chain, design 5.10) can carry it. A
   * token minted from a grant is never delegated; the sandbox broker's mint names only scopes
   * that allow it.
   */
  delegable: boolean;
  /**
   * How a token for it is minted. `grant`: from an authorization code, a refresh or a device
   * grant. `token_exchange`: only by the RFC 8693 broker exchange at `/token`, as a delegated token
   * whose `act` names the calling workload (design 5.9); `/authorize` and every grant mint refuse
   * such a scope. `bot_mint`: only through the STS-authenticated bot policy, never OAuth.
   * `runtime_lease`: only from a live runtime lease of the one runtime workload
   * (`session-ingest-runtime.ts`), as a delegated token whose `act` names that workload.
   */
  issuance: 'grant' | 'token_exchange' | 'bot_mint' | 'runtime_lease';
  /**
   * The `token_exchange` scopes that a token for this scope may be exchanged for. A consent to this
   * scope covers them: the consent row stores only this scope, and the exchange derives the
   * delegation from this field when it runs, so a withdrawn consent ends both.
   */
  delegatesTo: readonly string[];
  /**
   * The one consent line a third-party client's consent screen shows for this scope (design 5.9),
   * exactly when a third-party client can ask for it at `/authorize`; otherwise null. A new line
   * needs a new consent from each client.
   */
  consentText: string | null;
};

/** The first-party clients registered in `clients.ts`. */
const BFF = 'kilo-web';
const CLI = 'kilo-cli';
const MOBILE = 'kilo-mobile';
const EXTENSION = 'kilo-extension';

/** Scopes that hand out a one-shot capability (an export, a disconnect) live 5 minutes. */
const SHORT_LIFETIME_SECONDS = 300;

/** The scope the account API needs to create, list and revoke the caller's own PATs. */
export const UTS_PATS_MANAGE_SCOPE = 'uts:pats.manage';
/** The scope the account API needs to manage an organization's bot keys. */
export const UTS_BOT_KEYS_MANAGE_SCOPE = 'uts:bot-keys.manage';
/** The scope of the PAT probe route, which answers who a PAT belongs to and nothing else. */
export const UTS_PROBE_READ_SCOPE = 'uts:probe.read';
/**
 * Read the caller's own profile, balance and usage on the Kilo API (`GET /api/profile`,
 * `/api/profile/balance`, `/api/profile/usage`, and the `user.getMe` and `user.getBalance` tRPC
 * reads). It does not cover `/api/user`, which stays on the legacy credential.
 */
export const KILO_API_PROFILE_READ_SCOPE = 'kilo-api:profile.read';
/**
 * The mobile home-screen widget's two Kilo API routes: read the widget snapshot
 * (`GET /api/mobile/widgets`) and register or remove the widget's own push token
 * (`POST /api/mobile/widgets/push-token`). The mobile app's grant lists it so that the app can
 * exchange that grant for a widget grant that holds only this scope (`home-widget.ts`); the
 * widget never holds the app's grant. The token's `org` claim, when present, is the organization
 * the widget shows; without one the widget is personal.
 */
export const KILO_API_HOME_WIDGET_SCOPE = 'kilo-api:home-widget.use';
/** The user's security view on the web app: sessions, devices, sign-in methods, audit events. */
export const UTS_SECURITY_READ_SCOPE = 'uts:security.read';
/**
 * The web BFF's bootstrap scope at its code exchange: reads the caller's own browser session
 * (status, sign-in time and methods, expiry), with no account change.
 */
export const UTS_BROWSER_SESSION_READ_SCOPE = 'uts:browser-session.read';
/** The exact scope pair of an extension grant for one selected organization's Cloud Agents. */
export const KILO_EXTENSION_ORG_AGENT_SCOPES = [
  'kilo-api:cloud-agent.sessions.read',
  'kilo-api:cloud-agent.sessions.write',
] as const;

/** The audience of Kilo MCP (`services/kilo-mcp`), the resource server of MCP clients. */
export const KILO_MCP_AUDIENCE = 'kilo-mcp';
/** Read the Kilo tool catalog through Kilo MCP; the one scope an MCP client asks for. */
export const KILO_MCP_CATALOG_READ_SCOPE = 'kilo-mcp:catalog.read';
/**
 * The Kilo API reads that Kilo MCP makes for its subject (design 5.9): the tool catalog and the
 * global `models.preferred` and `models.providerNames` queries, with no user, organization, usage
 * or billing data. Minted only by the broker exchange, with `act` naming Kilo MCP.
 */
export const KILO_API_MCP_READ_SCOPE = 'kilo-api:mcp.read';
export const KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE =
  'kilo-api:cloud-agent.pending-interactions.read';

/**
 * The UTS scope each opted-in Kilo API route requires. A route names one of these in code; no
 * request value selects it. Every scope is registered in `UTS_SCOPE_REGISTRY` before UTS mints it.
 */
export const KILO_API_UTS_SCOPES = {
  /** `GET /api/profile`, `/api/profile/balance`, `/api/profile/usage`. */
  profileRead: `${KILO_API_AUDIENCE}:profile.read`,
  /** `GET /api/users/notifications`. */
  notificationsRead: `${KILO_API_AUDIENCE}:notifications.read`,
  /** This mobile session's push and Live Activity registrations. */
  deliveryManage: `${KILO_API_AUDIENCE}:delivery.manage`,
  /** `GET /api/organizations` and the organization settings reads under `/api/organizations/[id]`. */
  organizationsRead: `${KILO_API_AUDIENCE}:organizations.read`,
  /** `POST /api/organizations/[id]/guardrails/mcp-connections`. */
  organizationsWrite: `${KILO_API_AUDIENCE}:organizations.write`,
  permissionPolicyRead: `${KILO_API_AUDIENCE}:permission-policy.read`,
  /** `GET /api/auto-routing/mode`. */
  autoRoutingRead: `${KILO_API_AUDIENCE}:auto-routing.read`,
  /** `PUT /api/auto-routing/mode`. */
  autoRoutingWrite: `${KILO_API_AUDIENCE}:auto-routing.write`,
  /** `POST /api/upload-cli-session-blob-v2`. */
  sessionsWrite: `${KILO_API_AUDIENCE}:sessions.write`,
  /** `POST /api/shell-security/analyze`. */
  shellSecurityAnalyze: `${KILO_API_AUDIENCE}:shell-security.analyze`,
  /** `POST /feedback`. */
  feedbackWrite: `${KILO_API_AUDIENCE}:feedback.write`,
  /** `POST /api/profile/redeem-promocode`; the route also requires a UTS session, so no PAT. */
  creditsRedeem: `${KILO_API_AUDIENCE}:credits.redeem`,
  /**
   * The Cloud Agent session reads: the active-session list and instances, the CLI session lists
   * and transcripts, the Cloud Agent session reads and the worktree-change reads, and the stream
   * ticket, plus the mobile app's personal history. The extension and mobile hold it; a request
   * mints its Worker control token from it.
   */
  cloudAgentSessionsRead: `${KILO_API_AUDIENCE}:cloud-agent.sessions.read`,
  /**
   * The Cloud Agent session actions: prepare, initiate, send a message, answer a question or a
   * permission, interrupt, reject. The extension holds it.
   */
  cloudAgentSessionsWrite: `${KILO_API_AUDIENCE}:cloud-agent.sessions.write`,
  /** `modelPreferences.get`. */
  modelPreferencesRead: `${KILO_API_AUDIENCE}:model-preferences.read`,
  /** `modelPreferences.setLastSelected`, `clearLastSelected`, `addFavorite`, `removeFavorite`, `setFavorites`. */
  modelPreferencesWrite: `${KILO_API_AUDIENCE}:model-preferences.write`,
  /** `POST /api/exa/[...path]`, the Web app's Exa proxy. */
  exaSearch: `${KILO_API_AUDIENCE}:exa.search`,
  hostedRepositoriesRead: `${KILO_API_AUDIENCE}:cloud-agent.repositories.read`,
  /** The mobile app's personal Cloud Agent history hydration (effectful first page). */
  cloudAgentSessionHistoryHydrate: `${KILO_API_AUDIENCE}:cloud-agent.session-history.hydrate`,
  /**
   * The mobile app's one Kilo API session scope: act as this signed-in user from the mobile app.
   * Authorization stays per procedure; the allow-list below is closed, so a procedure the mobile
   * app does not call today is never admitted.
   */
  mobileSession: `${KILO_API_AUDIENCE}:mobile.session`,
} as const;
export type KiloApiUtsScope =
  | (typeof KILO_API_UTS_SCOPES)[keyof typeof KILO_API_UTS_SCOPES]
  | typeof KILO_API_MCP_READ_SCOPE
  | typeof KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE;

/**
 * The `/api/trpc` procedures that accept a UTS token, each with the one scope it needs. First-party
 * scopes are for ordinary self-scoped procedures whose scope is already registered: never an admin,
 * step-up, test, debug, credential, cross-resource or cost-incurring procedure — except the Cloud
 * Agent and session reads that appear only where the registry entry itself admits the mobile
 * client, and those routes stay personal. The delegated Kilo MCP read scope covers only the two
 * global model queries its consent names.
 *
 * The mobile app's one session scope is admitted separately, below: `kilo-api:mobile.session` for
 * exactly the procedures in `KILO_API_MOBILE_SESSION_PROCEDURES`. A procedure listed here keeps its
 * specific scope as well, so another first-party client is unaffected. Every other procedure takes
 * the legacy bearer only.
 *
 * Both the Web receiver and the mobile client read this one table: a path a client routes must be
 * listed here or in the mobile session allow-list, and the Web refuses a path that is not.
 */
export const KILO_API_UTS_PROCEDURE_SCOPES: Readonly<Record<string, KiloApiUtsScope>> = {
  'user.getMe': KILO_API_UTS_SCOPES.profileRead,
  'user.getBalance': KILO_API_UTS_SCOPES.profileRead,
  'organizations.list': KILO_API_UTS_SCOPES.organizationsRead,
  'user.lookupDeliveryRegistrations': KILO_API_UTS_SCOPES.deliveryManage,
  'user.registerActivityToken': KILO_API_UTS_SCOPES.deliveryManage,
  'user.unregisterActivityToken': KILO_API_UTS_SCOPES.deliveryManage,
  'user.getMyPushTokens': KILO_API_UTS_SCOPES.deliveryManage,
  'user.registerPushToken': KILO_API_UTS_SCOPES.deliveryManage,
  'user.unregisterPushToken': KILO_API_UTS_SCOPES.deliveryManage,
  'feedback.submit': KILO_API_UTS_SCOPES.feedbackWrite,
  'models.preferred': KILO_API_MCP_READ_SCOPE,
  'models.providerNames': KILO_API_MCP_READ_SCOPE,

  'activeSessions.list': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'activeSessions.listInstances': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.list': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.search': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.get': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.getWithRuntimeState': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.getSessionMessages': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.getSessionMessagesPage': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cloudAgentNext.getSession': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cloudAgentNext.getSessionMessagesPage': KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
  'organizations.cloudAgentNext.getSession': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cloudAgentNext.listGitHubRepositories': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'organizations.cloudAgentNext.listGitHubRepositories': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,

  'activeSessions.createWebTicket': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.prepareSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.initiateFromPreparedSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.sendMessage': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.answerQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.answerPermission': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.interruptSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.rejectQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.initiateFromPreparedSession':
    KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.prepareSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.sendMessage': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.answerQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.answerPermission': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.interruptSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.rejectQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'modelPreferences.get': KILO_API_UTS_SCOPES.modelPreferencesRead,
  'modelPreferences.setLastSelected': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.clearLastSelected': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.addFavorite': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.removeFavorite': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.setFavorites': KILO_API_UTS_SCOPES.modelPreferencesWrite,
};

/**
 * The `/api/trpc` procedures `kilo-api:mobile.session` admits, exact paths, sorted. The list is
 * closed: a procedure absent here takes the legacy bearer only, so a new, renamed or unlisted
 * procedure fails closed until this list and its test are reviewed. It is the mobile app's called
 * path set minus `KILO_API_MOBILE_SESSION_EXCLUDED_PROCEDURES`, which keeps credential issuers,
 * payment, organization administration, cross-user data, share and export, external actions and
 * the previous deny-list out. Every admitted procedure keeps its own server-side authorization.
 */
export const KILO_API_MOBILE_SESSION_PROCEDURES: readonly string[] = [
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
];

/**
 * The mobile app's called paths the mobile session scope never admits, with the category the
 * security inventory assigned. The client keeps `route_not_available` for them and the Web treats
 * them as unlisted, so a mobile.session token is refused there. Every entry is called by the app;
 * the categories are the ones the PR body groups them by.
 */
export const KILO_API_MOBILE_SESSION_EXCLUDED_PROCEDURES: Readonly<Record<string, string>> = {
  // Credential and provider authorization.
  'activeSessions.createWebTicket': 'credential and provider authorization',
  'activeSessions.widgetCredential': 'credential and provider authorization',
  'agentProfiles.applyConfigImport': 'credential and provider authorization',
  'agentProfiles.createMcp': 'credential and provider authorization',
  'agentProfiles.deleteMcp': 'credential and provider authorization',
  'agentProfiles.deleteVar': 'credential and provider authorization',
  'agentProfiles.get': 'credential and provider authorization',
  'agentProfiles.mcpServers': 'credential and provider authorization',
  'agentProfiles.overview': 'credential and provider authorization',
  'agentProfiles.previewConfigImport': 'credential and provider authorization',
  'agentProfiles.setMcpEnabled': 'credential and provider authorization',
  'agentProfiles.setVar': 'credential and provider authorization',
  'agentProfiles.updateMcp': 'credential and provider authorization',
  'agentProfiles.vars': 'credential and provider authorization',
  'githubApps.connectUserAuthorization': 'credential and provider authorization',
  'gitlab.disconnect': 'credential and provider authorization',
  'kiloChat.getToken': 'credential and provider authorization',
  'organizations.bitbucket.connect': 'credential and provider authorization',
  'organizations.bitbucket.disconnect': 'credential and provider authorization',
  'user.getMyPushTokens': 'credential and provider authorization',
  'user.registerActivityToken': 'credential and provider authorization',
  'user.registerPushToken': 'credential and provider authorization',
  'user.requestAccountDeletion': 'credential and provider authorization',
  'user.requestAccountDeletionChallenge': 'credential and provider authorization',
  'user.signOutBrowserSessions': 'credential and provider authorization',
  'user.unregisterActivityToken': 'credential and provider authorization',
  'user.unregisterPushToken': 'credential and provider authorization',
  // Payment.
  'kiloPass.cancelScheduledChange': 'payment',
  'kiloPass.cancelSubscription': 'payment',
  'kiloPass.resumeCancelledSubscription': 'payment',
  'kiloPass.resumePausedSubscription': 'payment',
  'user.getCreditPurchaseReceipt': 'payment',
  // Organization administration.
  'organizations.auditLogs.list': 'organization administration',
  'organizations.autoTopUp.getConfig': 'organization administration',
  'organizations.bitbucket.refreshRepositories': 'organization administration',
  'organizations.groups.create': 'organization administration',
  'organizations.groups.delete': 'organization administration',
  'organizations.groups.get': 'organization administration',
  'organizations.groups.list': 'organization administration',
  'organizations.groups.updateDetails': 'organization administration',
  'organizations.guardrails.get': 'organization administration',
  'organizations.guardrails.update': 'organization administration',
  'organizations.invoicesPage': 'organization administration',
  'organizations.kiloPass.summary': 'organization administration',
  'organizations.members.deleteInvite': 'organization administration',
  'organizations.members.invite': 'organization administration',
  'organizations.members.remove': 'organization administration',
  'organizations.members.resendInvite': 'organization administration',
  'organizations.members.update': 'organization administration',
  'organizations.requestLogs.list': 'organization administration',
  'organizations.reviewAgent.patchReviewConfig': 'organization administration',
  'organizations.reviewAgent.toggleReviewAgent': 'organization administration',
  'organizations.securityAgent.dismissFinding': 'organization administration',
  'organizations.securityAgent.getAuditReport': 'organization administration',
  'organizations.securityAgent.saveConfig': 'organization administration',
  'organizations.securityAgent.setEnabled': 'organization administration',
  'organizations.settings.updateAllowLists': 'organization administration',
  'organizations.settings.updateGatewaySettings': 'organization administration',
  'organizations.settings.updateMinimumBalanceAlert': 'organization administration',
  'organizations.subscription.get': 'organization administration',
  'organizations.update': 'organization administration',
  // Other-user data.
  'codeReviews.analytics.getDashboard': 'other-user data',
  'codeReviews.listForOrganization': 'other-user data',
  'usageAnalytics.getBreakdown': 'other-user data',
  'usageAnalytics.getSummary': 'other-user data',
  'usageAnalytics.getTimeseries': 'other-user data',
  'webhookTriggers.get': 'other-user data',
  'webhookTriggers.list': 'other-user data',
  'webhookTriggers.listRequests': 'other-user data',
  // Share and export.
  'cliSessionsV2.getSharedSession': 'share and export',
  'cliSessionsV2.share': 'share and export',
  'cliSessionsV2.unshare': 'share and export',
  'userExports.list': 'share and export',
  // External and agent actions.
  'agentBriefing.estimateSummary': 'external and agent actions',
  'cloudAgentNext.answerPermission': 'external and agent actions',
  'cloudAgentNext.answerQuestion': 'external and agent actions',
  'cloudAgentNext.createPreview': 'external and agent actions',
  'cloudAgentNext.getAttachmentDownloadUrl': 'external and agent actions',
  'cloudAgentNext.getAttachmentUploadUrl': 'external and agent actions',
  'cloudAgentNext.initiateFromPreparedSession': 'external and agent actions',
  'cloudAgentNext.interruptSession': 'external and agent actions',
  'cloudAgentNext.prepareSession': 'external and agent actions',
  'cloudAgentNext.rejectQuestion': 'external and agent actions',
  'cloudAgentNext.releasePendingUploads': 'external and agent actions',
  'cloudAgentNext.removeWorkspaceSnapshot': 'external and agent actions',
  'cloudAgentNext.sendMessage': 'external and agent actions',
  'cloudEnvironments.build': 'external and agent actions',
  'cloudEnvironments.cancelBuild': 'external and agent actions',
  'codeReviews.retrigger': 'external and agent actions',
  'discord.uninstallApp': 'external and agent actions',
  'githubApps.uninstallApp': 'external and agent actions',
  'githubPrReview.addIssueComment': 'external and agent actions',
  'githubPrReview.addReaction': 'external and agent actions',
  'githubPrReview.createReviewComment': 'external and agent actions',
  'githubPrReview.deleteComment': 'external and agent actions',
  'githubPrReview.disableAutoMerge': 'external and agent actions',
  'githubPrReview.enableAutoMerge': 'external and agent actions',
  'githubPrReview.mergePullRequest': 'external and agent actions',
  'githubPrReview.removeReaction': 'external and agent actions',
  'githubPrReview.replyToComment': 'external and agent actions',
  'githubPrReview.resolveThread': 'external and agent actions',
  'githubPrReview.submitReview': 'external and agent actions',
  'githubPrReview.unresolveThread': 'external and agent actions',
  'githubPrReview.updateBranch': 'external and agent actions',
  'githubPrReview.updateComment': 'external and agent actions',
  'linear.uninstallApp': 'external and agent actions',
  'moderation.appealReport': 'external and agent actions',
  'moderation.blockUser': 'external and agent actions',
  'moderation.reportContent': 'external and agent actions',
  'moderation.reportUser': 'external and agent actions',
  'moderation.unblockUser': 'external and agent actions',
  'organizations.cloudAgentNext.answerPermission': 'external and agent actions',
  'organizations.cloudAgentNext.answerQuestion': 'external and agent actions',
  'organizations.cloudAgentNext.createPreview': 'external and agent actions',
  'organizations.cloudAgentNext.getAttachmentUploadUrl': 'external and agent actions',
  'organizations.cloudAgentNext.initiateFromPreparedSession': 'external and agent actions',
  'organizations.cloudAgentNext.interruptSession': 'external and agent actions',
  'organizations.cloudAgentNext.prepareSession': 'external and agent actions',
  'organizations.cloudAgentNext.rejectQuestion': 'external and agent actions',
  'organizations.cloudAgentNext.releasePendingUploads': 'external and agent actions',
  'organizations.cloudAgentNext.removeWorkspaceSnapshot': 'external and agent actions',
  'organizations.cloudAgentNext.sendMessage': 'external and agent actions',
  'organizations.modes.create': 'external and agent actions',
  'organizations.modes.delete': 'external and agent actions',
  'organizations.modes.update': 'external and agent actions',
  'organizations.reviewAgent.createManualReviewJob': 'external and agent actions',
  'organizations.securityAgent.cancelRemediation': 'external and agent actions',
  'organizations.securityAgent.retryRemediation': 'external and agent actions',
  'organizations.securityAgent.startAnalysis': 'external and agent actions',
  'organizations.securityAgent.startRemediation': 'external and agent actions',
  'organizations.securityAgent.triggerSync': 'external and agent actions',
  'personalReviewAgent.createManualReviewJob': 'external and agent actions',
  'personalReviewAgent.patchReviewConfig': 'external and agent actions',
  'personalReviewAgent.toggleReviewAgent': 'external and agent actions',
  'providerReview.addComment': 'external and agent actions',
  'providerReview.disableAutoMerge': 'external and agent actions',
  'providerReview.enableAutoMerge': 'external and agent actions',
  'providerReview.mergePullRequest': 'external and agent actions',
  'providerReview.replyToComment': 'external and agent actions',
  'providerReview.resolveThread': 'external and agent actions',
  'providerReview.submitReview': 'external and agent actions',
  'providerReview.unresolveThread': 'external and agent actions',
  'reviewMemory.approveAndOpenChangeRequest': 'external and agent actions',
  'reviewMemory.setEnabled': 'external and agent actions',
  'reviewMemory.triggerAnalysis': 'external and agent actions',
  'securityAgent.cancelRemediation': 'external and agent actions',
  'securityAgent.deleteFindingsByRepository': 'external and agent actions',
  'securityAgent.retryRemediation': 'external and agent actions',
  'securityAgent.saveConfig': 'external and agent actions',
  'securityAgent.setEnabled': 'external and agent actions',
  'securityAgent.startAnalysis': 'external and agent actions',
  'securityAgent.startRemediation': 'external and agent actions',
  'securityAgent.triggerSync': 'external and agent actions',
  'slack.uninstallApp': 'external and agent actions',
  // Account security.
  'user.getAuthProviders': 'account security',
  'user.getPasskeys': 'account security',
  'user.listDeviceSessions': 'account security',
  'user.revokeDeviceSessionById': 'account security',
  // Review control.
  'organizations.securityAgent.deleteFindingsByRepository': 'review control',
  'reviewMemory.rejectProposal': 'review control',
  'reviewMemory.updateProposal': 'review control',
  'securityAgent.dismissFinding': 'review control',
  // Tenant administration.
  'organizations.create': 'tenant administration',
  // Denied.
  'byok.create': 'denied',
  'byok.delete': 'denied',
  'byok.list': 'denied',
  'byok.listProviders': 'denied',
  'byok.setEnabled': 'denied',
  'byok.testApiKey': 'denied',
  'byok.update': 'denied',
  'credits.completeAppStorePurchase': 'denied',
  'credits.completePlayPurchase': 'denied',
  'organizations.bitbucket.replaceToken': 'denied',
  'organizations.withMembers': 'denied',
  'user.deletePasskey': 'denied',
  'user.renamePasskey': 'denied',
  'user.unlinkAuthProvider': 'denied',
  'userExports.createDownload': 'denied',
  'userExports.request': 'denied',
  'userExports.requestDownloadCode': 'denied',
  'webhookTriggers.create': 'denied',
  'webhookTriggers.delete': 'denied',
  'webhookTriggers.invoke': 'denied',
  'webhookTriggers.update': 'denied',
  // Excluded.
  'cloudEnvironments.buildLogs': 'excluded',
  'codeReviews.get': 'excluded',
  'codeReviews.getReviewStreamInfo': 'excluded',
  'codeReviews.getSessionMessages': 'excluded',
  'organizations.securityAgent.getAnalysis': 'excluded',
  'organizations.securityAgent.getCommandStatus': 'excluded',
  'organizations.securityAgent.getCommandStatuses': 'excluded',
  'organizations.securityAgent.getFinding': 'excluded',
  'organizations.securityAgent.getRepositories': 'excluded',
  'organizations.securityAgent.listActiveCommands': 'excluded',
  'organizations.securityAgent.listFindings': 'excluded',
};

const MOBILE_SESSION_PROCEDURES = new Set(KILO_API_MOBILE_SESSION_PROCEDURES);

/** Whether `kilo-api:mobile.session` admits this `/api/trpc` procedure path. */
export function kiloApiMobileSessionAcceptsProcedure(path: string): boolean {
  return MOBILE_SESSION_PROCEDURES.has(path);
}

/**
 * The web app's Kilo Chat credential: the browser session mints it for the Kilo Chat service
 * origin, and that service takes it on every chat read and write.
 */
export const KILO_CHAT_USE_SCOPE = 'kilo-chat:chat.use';
/** Use the tools of the `pages-dev` deployment, the first-party Pages service. */
export const PAGES_DEV_TOOLS_USE_SCOPE = 'pages-dev:tools.use';
/**
 * The consent line of `kilo-mcp:catalog.read`. It covers exactly what `kilo-api:mcp.read`, the
 * scope it delegates to, reads; a later permission needs a new line and a new consent.
 */
export const KILO_MCP_CATALOG_CONSENT_TEXT =
  "Read your Kilo tool catalog and Kilo's global preferred models and model provider names through Kilo MCP";

/** The audience of the AI gateway (`apps/ai-gateway`), the one gateway user resource. */
export const KILO_GATEWAY_AUDIENCE = 'kilo-gateway';
/**
 * Use the AI gateway as the token's subject: inference and the authenticated model catalog and
 * model validation reads. The browser extension runs Chat inference and reads the model catalog
 * through the web app's `/api/gateway/*` rewrite. It adds no organization: the gateway checks the
 * organization a request names against the subject's membership itself, and no actor (`act`) or
 * legacy org-model expansion is carried.
 */
export const KILO_GATEWAY_INFERENCE_SCOPE = 'kilo-gateway:inference';

/** User operations on the auto-routing Worker, separate from its STS and Web API scopes. */
export const AUTO_ROUTING_UTS_AUDIENCE = 'auto-routing';
export const AUTO_ROUTING_UTS_SCOPES = {
  decide: `${AUTO_ROUTING_UTS_AUDIENCE}:custom-router.decide`,
  evalPlan: `${AUTO_ROUTING_UTS_AUDIENCE}:custom-router.eval-plan`,
  evalCase: `${AUTO_ROUTING_UTS_AUDIENCE}:custom-router.eval-case`,
  evalResult: `${AUTO_ROUTING_UTS_AUDIENCE}:custom-router.eval-result`,
} as const;

export const KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE = 'kilo-gateway:benchmark-catalog.read';
export const KILO_API_BENCHMARK_CATALOG_SCOPE = 'kilo-api:benchmark-catalog.read';
/** The web app's custom-router REST reads (`/api/auto-routing/custom-routers`). */
export const KILO_API_AUTO_ROUTING_READ_SCOPE = 'kilo-api:auto-routing.read';

/**
 * The account-wide live instance roster of `kilo remote` (the web and native instance picker).
 * Explicitly account-wide: the answer lists every CLI attached to the account, including
 * heartbeats that no session names, so no single session can bound it. Only a first-party
 * client of the caller's live browser session mints it; ending that session (`sid`) or the
 * account revokes it.
 */
export const SESSION_INGEST_INSTANCES_READ_SCOPE = 'session-ingest:instances.read';

/**
 * One exact tenant's live session roster for the Web picker: the caller's
 * personal sessions, or the sessions of the one organization the request names.
 * Never account-wide — unlike the instance roster above, the answer is bounded
 * to the selected tenant and rechecks the caller's live membership. Only the
 * web BFF mints it from the caller's live browser session (`sid`).
 */
export const SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE = 'session-ingest:active-sessions.read';
export const SESSION_INGEST_LIVE_COMMAND_SCOPE = 'session-ingest:live.command';

/**
 * One personal session's rename relay: after the Web rename commits the title, the BFF notifies
 * the owning CLI. The receiver checks the committed title and the personal owner before delivery.
 */
export const SESSION_INGEST_RENAME_NOTIFY_SCOPE = 'session-ingest:sessions.rename-notify';

/** Scopes that change credentials. No PAT or bot key may carry one, so a PAT never makes a PAT. */
export const UTS_CREDENTIAL_SCOPES: readonly string[] = [
  UTS_PATS_MANAGE_SCOPE,
  UTS_BOT_KEYS_MANAGE_SCOPE,
  'git-token-service:github-user-authorizations.disconnect',
];

/**
 * The account API acts on the caller's session: every action reads the session its `sid` names, a
 * CLI grant or the web BFF's browser session. The BFF manages PATs and bot keys for its signed-in
 * user (design 5.5), always as the subject of that session.
 */
const ACCOUNT_API = {
  audience: UTS_ACCOUNT_AUDIENCE,
  maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  allowedClients: [CLI, BFF],
  subjects: { kind: 'any_user' },
  thirdPartySafe: false,
  stepUp: false,
  patEligible: false,
  privileged: false,
  requiresSession: true,
  requiresOrgClaim: false,
  delegable: false,
  issuance: 'grant',
  delegatesTo: [],
  consentText: null,
} as const satisfies UtsScopeEntry;

/**
 * A first-party scope of a Kilo service that no PAT carries and no delegated token carries: any
 * user unless `orgRoles` limits it to the members of the bound organization, no step-up, not
 * privileged, 10 minutes unless `lifetimeSeconds` says less.
 */
function firstPartyScope(
  audience: string,
  allowedClients: readonly string[],
  options: {
    requiresSession: boolean;
    lifetimeSeconds?: number;
    orgRoles?: 'any' | readonly UtsOrgRole[];
    delegatesTo?: readonly string[];
    accountOnly?: boolean;
  }
): UtsScopeEntry {
  return {
    audience,
    maxLifetimeSeconds: options.lifetimeSeconds ?? UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients,
    subjects:
      options.orgRoles === undefined
        ? { kind: 'any_user' }
        : { kind: 'org_member', roles: options.orgRoles },
    thirdPartySafe: false,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: options.requiresSession,
    requiresOrgClaim: options.orgRoles !== undefined,
    ...(options.accountOnly === true ? { accountOnly: true } : {}),
    delegable: false,
    issuance: 'grant',
    delegatesTo: options.delegatesTo ?? [],
    consentText: null,
  };
}

function benchmarkCatalogScope(audience: string): UtsScopeEntry {
  return {
    ...firstPartyScope(audience, [], { requiresSession: false, orgRoles: ['owner', 'member'] }),
    issuance: 'bot_mint',
  };
}

function workGrantScope(scope: string, orgRequired = false): UtsScopeEntry {
  return {
    ...firstPartyScope(audienceOfScope(scope), [BFF], {
      requiresSession: true,
      lifetimeSeconds: SHORT_LIFETIME_SECONDS,
      ...(orgRequired ? { orgRoles: 'any' } : {}),
    }),
    delegable: true,
    issuance: 'token_exchange',
  };
}

/** The account-wide live relay ticket mint; its `sid` is the browser/device grant that minted it. */
export const SESSION_INGEST_LIVE_CONNECT_SCOPE = 'session-ingest:live.connect';

export const PERSONAL_RUNTIME_CONTROL_SCOPES = {
  interruptSession: 'cloud-agent-next:sessions.interrupt',
  cancelQueuedMessage: 'cloud-agent-next:queue.cancel',
  answerQuestion: 'cloud-agent-next:questions.answer',
  rejectQuestion: 'cloud-agent-next:questions.reject',
  answerPermission: 'cloud-agent-next:permissions.answer',
} as const;
export type PersonalRuntimeControl = keyof typeof PERSONAL_RUNTIME_CONTROL_SCOPES;
export type PersonalRuntimeControlScope =
  (typeof PERSONAL_RUNTIME_CONTROL_SCOPES)[PersonalRuntimeControl];

export const PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS = 60;

export function isPersonalRuntimeControlScope(scope: string): scope is PersonalRuntimeControlScope {
  return Object.values<string>(PERSONAL_RUNTIME_CONTROL_SCOPES).includes(scope);
}

const personalRuntimeControlScope = firstPartyScope('cloud-agent-next', [BFF], {
  requiresSession: true,
  accountOnly: true,
  lifetimeSeconds: PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS,
});

export const UTS_SCOPE_REGISTRY: Readonly<Record<string, UtsScopeEntry>> = {
  [KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE]: benchmarkCatalogScope(KILO_GATEWAY_AUDIENCE),
  [KILO_API_BENCHMARK_CATALOG_SCOPE]: benchmarkCatalogScope(KILO_API_AUDIENCE),
  [UTS_PATS_MANAGE_SCOPE]: ACCOUNT_API,
  // The routes check that the caller is an owner or admin of the organization in the path.
  [UTS_BOT_KEYS_MANAGE_SCOPE]: ACCOUNT_API,
  // A PAT carries it; of the grant clients, only the CLI may hold it.
  [UTS_PROBE_READ_SCOPE]: {
    ...ACCOUNT_API,
    allowedClients: [CLI],
    patEligible: true,
    requiresSession: false,
  },
  [UTS_SECURITY_READ_SCOPE]: firstPartyScope(UTS_ACCOUNT_AUDIENCE, [BFF], {
    requiresSession: true,
  }),
  [UTS_BROWSER_SESSION_READ_SCOPE]: firstPartyScope(UTS_ACCOUNT_AUDIENCE, [BFF], {
    requiresSession: true,
  }),
  [KILO_API_PROFILE_READ_SCOPE]: {
    audience: KILO_API_AUDIENCE,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [CLI, MOBILE, EXTENSION],
    subjects: { kind: 'any_user' },
    thirdPartySafe: false,
    stepUp: false,
    patEligible: true,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [],
    consentText: null,
  },
  // The Kilo API routes (phase 4 caller map). Each route keeps its own authorization and
  // resource checks; there is no generic write scope.
  'kilo-api:notifications.read': firstPartyScope(KILO_API_AUDIENCE, [CLI], {
    requiresSession: false,
  }),
  'kilo-api:delivery.manage': firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
    accountOnly: true,
  }),
  'kilo-api:organizations.read': firstPartyScope(KILO_API_AUDIENCE, [CLI, MOBILE, EXTENSION], {
    requiresSession: false,
  }),
  'kilo-api:permission-policy.read': firstPartyScope(KILO_API_AUDIENCE, [CLI], {
    requiresSession: true,
    orgRoles: 'any',
  }),
  // The browser extension's model picker: the user's last-selected model and favorites.
  'kilo-api:model-preferences.read': firstPartyScope(KILO_API_AUDIENCE, [EXTENSION], {
    requiresSession: true,
  }),
  'kilo-api:model-preferences.write': firstPartyScope(KILO_API_AUDIENCE, [EXTENSION], {
    requiresSession: true,
  }),
  // The extension's web-search tool, `POST /api/exa/search`.
  'kilo-api:exa.search': firstPartyScope(KILO_API_AUDIENCE, [EXTENSION], {
    requiresSession: true,
  }),
  // The extension's Cloud Agent reads: session lists, transcripts, worktree changes and the
  // stream ticket. The mobile session-changes screen reads the same two worktree procedures.
  'kilo-api:cloud-agent.sessions.read': firstPartyScope(KILO_API_AUDIENCE, [EXTENSION, MOBILE], {
    requiresSession: true,
  }),
  // The mobile app's personal Cloud Agent history hydration. Separate from the passive read
  // scope, and account-only so an organization grant is refused at issuance.
  'kilo-api:cloud-agent.session-history.hydrate': firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
    accountOnly: true,
  }),
  // The mobile app's one Kilo API session scope: act as this signed-in user from the mobile app.
  // Authorization stays per procedure; `KILO_API_MOBILE_SESSION_PROCEDURES` is a closed allow-list
  // that keeps step-up, staff-admin, credential, payment, cross-user, share and external surfaces
  // out. It holds no org claim and no PAT carries it, so it names the one account session it was
  // minted for; not privileged, so the registry's step-up rule needs no passkey.
  [KILO_API_UTS_SCOPES.mobileSession]: firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
    accountOnly: true,
    lifetimeSeconds: 600,
  }),
  // The extension's Cloud Agent session actions: prepare, send, answer, interrupt, reject.
  'kilo-api:cloud-agent.sessions.write': firstPartyScope(KILO_API_AUDIENCE, [EXTENSION], {
    requiresSession: true,
    delegatesTo: [KILO_GATEWAY_INFERENCE_SCOPE],
  }),
  [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE]: firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
    orgRoles: 'any',
  }),
  'kilo-api:cloud-agent.repositories.read': firstPartyScope(KILO_API_AUDIENCE, [CLI], {
    requiresSession: true,
    accountOnly: true,
  }),
  // A Cloud Agent runtime's read of its one organization's model catalog: minted only by the
  // worktree runtime exchange for a stored org-bound runtime parent, never by a grant or a PAT, so
  // it lists no OAuth client. The receiver binds the route's organization and live membership.
  [KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE]: {
    audience: KILO_API_AUDIENCE,
    maxLifetimeSeconds: 120,
    allowedClients: [],
    subjects: { kind: 'any_user' },
    thirdPartySafe: false,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: true,
    requiresOrgClaim: false,
    delegable: true,
    issuance: 'runtime_lease',
    delegatesTo: [],
    consentText: null,
  },
  [KILO_API_AUTO_ROUTING_READ_SCOPE]: firstPartyScope(KILO_API_AUDIENCE, [CLI], {
    requiresSession: false,
  }),
  'kilo-api:organizations.write': firstPartyScope(KILO_API_AUDIENCE, [CLI], {
    requiresSession: true,
    orgRoles: 'any',
  }),
  'kilo-api:auto-routing.write': firstPartyScope(KILO_API_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  'kilo-api:sessions.write': firstPartyScope(KILO_API_AUDIENCE, [CLI], { requiresSession: true }),
  'kilo-api:shell-security.analyze': firstPartyScope(KILO_API_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  'kilo-api:feedback.write': firstPartyScope(KILO_API_AUDIENCE, [CLI], { requiresSession: true }),
  'kilo-api:credits.redeem': firstPartyScope(KILO_API_AUDIENCE, [CLI], { requiresSession: true }),
  // Only the CLI calls the Worker directly; Web CRUD and internal routing have separate paths.
  [AUTO_ROUTING_UTS_SCOPES.decide]: firstPartyScope(AUTO_ROUTING_UTS_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  [AUTO_ROUTING_UTS_SCOPES.evalPlan]: firstPartyScope(AUTO_ROUTING_UTS_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  [AUTO_ROUTING_UTS_SCOPES.evalCase]: firstPartyScope(AUTO_ROUTING_UTS_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  [AUTO_ROUTING_UTS_SCOPES.evalResult]: firstPartyScope(AUTO_ROUTING_UTS_AUDIENCE, [CLI], {
    requiresSession: true,
  }),
  // Phase 4 Batch B (2026-11-26): the caller's own sessions in session ingest. Each token comes
  // from a CLI or web grant, so it names its session in `sid`.
  'session-ingest:sessions.read': firstPartyScope('session-ingest', [CLI, BFF], {
    requiresSession: true,
  }),
  'session-ingest:sessions.write': firstPartyScope('session-ingest', [CLI, BFF], {
    requiresSession: true,
  }),
  [SESSION_INGEST_LIVE_CONNECT_SCOPE]: firstPartyScope('session-ingest', [CLI, BFF], {
    requiresSession: true,
    accountOnly: true,
  }),
  'session-ingest:live.register': firstPartyScope('session-ingest', [CLI], {
    requiresSession: true,
  }),
  [SESSION_INGEST_LIVE_COMMAND_SCOPE]: firstPartyScope('session-ingest', [BFF], {
    requiresSession: true,
  }),
  // The other half of the live picker: the account-wide roster, not one session. Only the web
  // BFF mints it; the token names its browser session in `sid`, which is what makes the
  // account-wide read revocable.
  [SESSION_INGEST_INSTANCES_READ_SCOPE]: firstPartyScope('session-ingest', [BFF], {
    requiresSession: true,
    accountOnly: true,
  }),
  // The tenant-scoped live roster: personal (no `org` claim) or exactly one
  // organization (the token's `org` claim, which the route matches to the
  // request). Only the web BFF mints it from the caller's browser session.
  [SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE]: firstPartyScope('session-ingest', [BFF], {
    requiresSession: true,
  }),
  // Sharing the caller's own personal session: the web app and the CLI. Session Ingest treats a UTS
  // bearer on the share routes as personal-only.
  'session-ingest:sessions.share': firstPartyScope('session-ingest', [BFF, CLI], {
    requiresSession: true,
  }),
  [SESSION_INGEST_RENAME_NOTIFY_SCOPE]: firstPartyScope('session-ingest', [BFF], {
    requiresSession: true,
  }),
  // A runtime writer's one root session (`session-ingest-runtime.ts`): minted only from a live
  // runtime lease, never by a grant or a PAT, so it lists no OAuth client.
  [SESSION_INGEST_RUNTIME_WRITE_SCOPE]: {
    audience: 'session-ingest',
    maxLifetimeSeconds: SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
    allowedClients: [],
    subjects: { kind: 'any_user' },
    thirdPartySafe: false,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: true,
    requiresOrgClaim: false,
    delegable: true,
    issuance: 'runtime_lease',
    delegatesTo: [],
    consentText: null,
  },

  // Deleting the caller's own personal session tree: the web app and the CLI.
  [SESSION_INGEST_DELETE_SCOPE]: firstPartyScope('session-ingest', [BFF, CLI], {
    requiresSession: true,
  }),
  'cloud-agent-next:sessions.read': firstPartyScope('cloud-agent-next', [BFF, CLI], {
    requiresSession: true,
  }),
  // One control scope per Cloud Agent operation. A request that names no organization mints a
  // personal token; one that names its organization mints an organization-bound token, which the
  // mint validates as a membership and the Worker route checks against the request.
  'cloud-agent-next:sessions.write': firstPartyScope('cloud-agent-next', [BFF, CLI], {
    requiresSession: true,
  }),
  'cloud-agent-next:sessions.terminal': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
  }),
  'cloud-agent-next:sessions.preview': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
  }),
  'cloud-agent-next:sessions.delete': firstPartyScope('cloud-agent-next', [BFF, CLI], {
    requiresSession: true,
  }),
  // The caller's own personal environment's build status and logs.
  'cloud-agent-next:environment-build.read': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
  }),
  'cloud-agent-next:pending-interactions.read': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
  }),
  // One stored send result (delivery, failure or queued state) of a personal session. It reads
  // DO-local history only and never starts or reconciles a sandbox.
  'cloud-agent-next:message-result.read': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
  }),
  // One page of a personal session's history. Effectful: a first read imports the session's
  // stored history from Session Ingest into the session's own store, bound to the session's
  // canonical owner. It never starts or reconciles a sandbox.
  'cloud-agent-next:session-history.hydrate': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
  }),
  // The Worker's preview host template for one personal session or worktree. It grants no preview
  // entry: opening one still needs the ticket. The organization-bound read keeps the legacy token.
  'cloud-agent-next:preview-options.read': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
  }),
  // The sandbox allocation offers one tenant is shown before saving a choice. The grant names
  // that tenant: it is a preview read only, so it never reaches a build or a cost operation.
  'cloud-agent-next:allocation-offers.read': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    orgRoles: 'any',
  }),
  'cloud-agent-next:org-message-result.read': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    orgRoles: 'any',
  }),
  'cloud-agent-next:worktrees.delete-sole-session': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
  }),
  [PERSONAL_RUNTIME_CONTROL_SCOPES.interruptSession]: personalRuntimeControlScope,
  [PERSONAL_RUNTIME_CONTROL_SCOPES.cancelQueuedMessage]: personalRuntimeControlScope,
  [PERSONAL_RUNTIME_CONTROL_SCOPES.answerQuestion]: personalRuntimeControlScope,
  [PERSONAL_RUNTIME_CONTROL_SCOPES.rejectQuestion]: personalRuntimeControlScope,
  [PERSONAL_RUNTIME_CONTROL_SCOPES.answerPermission]: personalRuntimeControlScope,
  // Deletes one personal hosted workspace session and its owned descendants. The mint names no
  // organization, and the Worker refuses an organization session before any teardown.
  'cloud-agent-next:hosted-workspace-sessions.delete-personal': firstPartyScope(
    'cloud-agent-next',
    [BFF],
    { requiresSession: true }
  ),
  // Personal and organization workspaces both mint these. An `org` binding is optional, and the
  // browser-session mint checks membership whenever one is requested.
  'cloud-agent-next:worktrees.chat.create': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
  }),
  'cloud-agent-next:workspaces.parent.register': firstPartyScope('cloud-agent-next', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
  }),
  'user-data-export:exports.dispatch': firstPartyScope('user-data-export', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
  }),
  'user-data-export:exports.download': firstPartyScope('user-data-export', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
  }),
  'git-token-service:github-user-authorizations.disconnect': firstPartyScope(
    'git-token-service',
    [BFF],
    { requiresSession: true, lifetimeSeconds: SHORT_LIFETIME_SECONDS }
  ),
  'git-token-service:bitbucket.repositories.read': firstPartyScope('git-token-service', [BFF], {
    requiresSession: true,
    orgRoles: 'any',
  }),
  // Phase 4 Batch A (2026-11-26). The attribution Worker rechecks the exact role itself.
  'ai-attribution:identity.read': firstPartyScope('ai-attribution', [CLI], {
    requiresSession: true,
    orgRoles: ['owner', 'member'],
  }),
  'ai-attribution:attributions.write': firstPartyScope('ai-attribution', [CLI], {
    requiresSession: true,
    orgRoles: ['owner', 'member'],
  }),
  'session-sync:grants.exchange': firstPartyScope('session-sync', [CLI, MOBILE], {
    requiresSession: true,
  }),
  'session-sync-live:connect': firstPartyScope('session-sync-live', [CLI, MOBILE], {
    requiresSession: true,
  }),
  'notifications:badges.read': firstPartyScope('notifications', [MOBILE], {
    requiresSession: true,
  }),
  'notifications:badges.write': firstPartyScope('notifications', [MOBILE], {
    requiresSession: true,
  }),
  // The home-screen widget (`home-widget.ts`): any user, personal or for one organization; the
  // token names its widget grant in `sid`, so revoking that grant or the app's grant ends it.
  [KILO_API_HOME_WIDGET_SCOPE]: firstPartyScope(KILO_API_AUDIENCE, [MOBILE], {
    requiresSession: true,
  }),
  'event-service:events.subscribe': firstPartyScope('event-service', [BFF, MOBILE, CLI], {
    requiresSession: true,
  }),
  // One chat credential serves the client's reads and writes.
  [KILO_CHAT_USE_SCOPE]: firstPartyScope('kilo-chat', [BFF], { requiresSession: true }),
  // Pages (design 5.9): the `pages-dev` deployment's tools, for the web app's Pages exchange only.
  [PAGES_DEV_TOOLS_USE_SCOPE]: firstPartyScope('pages-dev', [BFF], {
    requiresSession: true,
    lifetimeSeconds: SHORT_LIFETIME_SECONDS,
  }),
  // The AI gateway. The CLI (which the IDE extensions run) calls it for inference; the mobile app
  // reads its model catalog with the user's bearer; the browser extension runs Chat inference and
  // reads the model catalog through the web app's `/api/gateway/*` rewrite. The web app reaches
  // the gateway only through its rewrites, where the gateway ignores the browser session, so
  // `kilo-web` is not listed. A PAT and an org bot key may carry it: they replace the long-lived
  // API key that the gateway's OpenAI-compatible API takes today (decision Q4).
  [KILO_GATEWAY_INFERENCE_SCOPE]: {
    audience: KILO_GATEWAY_AUDIENCE,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [CLI, MOBILE, EXTENSION],
    subjects: { kind: 'any_user' },
    thirdPartySafe: false,
    stepUp: false,
    patEligible: true,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [],
    consentText: null,
  },
  // Kilo MCP (design 5.9). A third-party grant names its consent family in `sid`, not a session.
  [KILO_MCP_CATALOG_READ_SCOPE]: {
    audience: KILO_MCP_AUDIENCE,
    maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    allowedClients: [THIRD_PARTY_CLIENTS, CLI],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [KILO_API_MCP_READ_SCOPE],
    consentText: KILO_MCP_CATALOG_CONSENT_TEXT,
  },
  // Only the broker exchange mints it, from a `kilo-mcp:catalog.read` token of the same client.
  [KILO_API_MCP_READ_SCOPE]: {
    audience: KILO_API_AUDIENCE,
    maxLifetimeSeconds: SHORT_LIFETIME_SECONDS,
    allowedClients: [THIRD_PARTY_CLIENTS, CLI],
    subjects: { kind: 'any_user' },
    thirdPartySafe: true,
    stepUp: false,
    patEligible: false,
    privileged: false,
    requiresSession: false,
    requiresOrgClaim: false,
    delegable: true,
    issuance: 'token_exchange',
    delegatesTo: [],
    consentText: null,
  },
  'cloud-agent-next:review-session.start': workGrantScope('cloud-agent-next:review-session.start'),
  'cloud-agent-next:review-session.resume': workGrantScope(
    'cloud-agent-next:review-session.resume'
  ),
  'cloud-agent-next:security-analysis.control': workGrantScope(
    'cloud-agent-next:security-analysis.control'
  ),
  'kilo-gateway:security-analysis.inference': workGrantScope(
    'kilo-gateway:security-analysis.inference'
  ),
  'cloud-agent-next:webhook.creator.execute': workGrantScope(
    'cloud-agent-next:webhook.creator.execute',
    true
  ),
  'cloud-agent-next:webhook.personal.execute': workGrantScope(
    'cloud-agent-next:webhook.personal.execute'
  ),
  'cloud-agent-next:webhook.org-bot.execute': workGrantScope(
    'cloud-agent-next:webhook.org-bot.execute',
    true
  ),
  'kilo-gateway:slack.inference': workGrantScope('kilo-gateway:slack.inference'),
  'kilo-gateway:github-bot.inference': workGrantScope('kilo-gateway:github-bot.inference'),
  'cloud-agent-next:slack.session.launch': workGrantScope('cloud-agent-next:slack.session.launch'),
  'cloud-agent-next:slack.session.continue': workGrantScope(
    'cloud-agent-next:slack.session.continue'
  ),
  'cloud-agent-next:github-bot.session.launch': workGrantScope(
    'cloud-agent-next:github-bot.session.launch'
  ),
  'cloud-agent-next:github-bot.session.continue': workGrantScope(
    'cloud-agent-next:github-bot.session.continue'
  ),
  'cloud-agent-next:discord.session.launch': workGrantScope(
    'cloud-agent-next:discord.session.launch'
  ),
  'cloud-agent-next:discord.session.continue': workGrantScope(
    'cloud-agent-next:discord.session.continue'
  ),
  'kilo-gateway:kiloclaw.runtime.inference': workGrantScope(
    'kilo-gateway:kiloclaw.runtime.inference'
  ),
};

type AccessTokenExchangeRule = {
  source: 'access_token';
  subjectAudience: string;
  targetScope: string;
  environments: readonly UtsEnvironment[];
  renewable: boolean;
};

export type WorkGrantExchangeRule = {
  source: 'run' | 'installation' | 'sandbox';
  purpose: string;
  subjectAudience: string;
  targetScope: string;
  environments: readonly UtsEnvironment[];
  organization: 'optional' | 'required' | 'personal';
  principal: 'session' | 'security_actor' | 'webhook_bot';
};

type ExchangeRule = AccessTokenExchangeRule | WorkGrantExchangeRule;

function workGrantRules(
  input: Omit<WorkGrantExchangeRule, 'targetScope' | 'environments'>,
  ...scopes: string[]
): WorkGrantExchangeRule[] {
  return scopes.map(targetScope => ({
    ...input,
    targetScope,
    environments: ['production', 'development'],
  }));
}

/** An authenticated actor may exchange only one of these exact sources for its named scope. */
export const UTS_EXCHANGE_POLICY: Readonly<Partial<Record<string, readonly ExchangeRule[]>>> = {
  [UTS_TOKEN_EXCHANGE_ACTOR]: [
    {
      source: 'access_token',
      subjectAudience: KILO_MCP_AUDIENCE,
      targetScope: KILO_API_MCP_READ_SCOPE,
      renewable: false,
      environments: ['production', 'staging', 'development'],
    },
  ],
  [UTS_RUNTIME_DELEGATION_ACTOR]: [
    {
      source: 'access_token',
      subjectAudience: KILO_API_AUDIENCE,
      targetScope: KILO_GATEWAY_INFERENCE_SCOPE,
      renewable: true,
      environments: ['production', 'development'],
    },
  ],
  'kilo-code-review-worker': workGrantRules(
    {
      source: 'installation',
      purpose: 'code-review',
      subjectAudience: 'code-review',
      principal: 'session',
      organization: 'optional',
    },
    'cloud-agent-next:review-session.start',
    'cloud-agent-next:review-session.resume'
  ),
  'security-auto-analysis': workGrantRules(
    {
      source: 'run',
      purpose: 'security-auto-analysis',
      subjectAudience: 'security-auto-analysis',
      principal: 'security_actor',
      organization: 'optional',
    },
    'cloud-agent-next:security-analysis.control',
    'kilo-gateway:security-analysis.inference'
  ),
  'cloudflare-webhook-agent-ingest': [
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'webhook-trigger',
        subjectAudience: 'webhook-agent-ingest',
        principal: 'session',
        organization: 'required',
      },
      'cloud-agent-next:webhook.creator.execute'
    ),
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'webhook-trigger',
        subjectAudience: 'webhook-agent-ingest',
        principal: 'session',
        organization: 'personal',
      },
      'cloud-agent-next:webhook.personal.execute'
    ),
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'webhook-trigger',
        subjectAudience: 'webhook-agent-ingest',
        principal: 'webhook_bot',
        organization: 'required',
      },
      'cloud-agent-next:webhook.org-bot.execute'
    ),
  ],
  web: [
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'slack-bot',
        subjectAudience: KILO_API_AUDIENCE,
        principal: 'session',
        organization: 'optional',
      },
      'kilo-gateway:slack.inference',
      'cloud-agent-next:slack.session.launch',
      'cloud-agent-next:slack.session.continue'
    ),
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'github-bot',
        subjectAudience: KILO_API_AUDIENCE,
        principal: 'session',
        organization: 'optional',
      },
      'kilo-gateway:github-bot.inference',
      'cloud-agent-next:github-bot.session.launch',
      'cloud-agent-next:github-bot.session.continue'
    ),
    ...workGrantRules(
      {
        source: 'installation',
        purpose: 'discord-bot',
        subjectAudience: KILO_API_AUDIENCE,
        principal: 'session',
        organization: 'optional',
      },
      'cloud-agent-next:discord.session.launch',
      'cloud-agent-next:discord.session.continue'
    ),
  ],
  kiloclaw: workGrantRules(
    {
      source: 'sandbox',
      purpose: 'kiloclaw-instance',
      subjectAudience: 'kiloclaw',
      principal: 'session',
      organization: 'optional',
    },
    'kilo-gateway:kiloclaw.runtime.inference'
  ),
};

export function utsExchangeRules(actor: string): readonly ExchangeRule[] {
  return (Object.hasOwn(UTS_EXCHANGE_POLICY, actor) && UTS_EXCHANGE_POLICY[actor]) || [];
}

/** The registry entry of `scope`, or null when the registry does not list it. */
export function utsScopeEntry(scope: string): UtsScopeEntry | null {
  const entry = Object.hasOwn(UTS_SCOPE_REGISTRY, scope) ? UTS_SCOPE_REGISTRY[scope] : undefined;
  return entry !== undefined && entry.audience === audienceOfScope(scope) ? entry : null;
}

/**
 * Extra first-party clients a development stack admits for one registered scope, for the local
 * seed fixtures. A deployed entry never reads this table: the development overlay is passed only
 * by `wrangler.dev.jsonc`'s entry and by a Worker running with `WORKER_ENV=development`.
 */
export const DEVELOPMENT_SCOPE_CLIENT_ADDITIONS: Readonly<Record<string, readonly string[]>> = {
  'session-sync:grants.exchange': [BFF],
};

export const SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE = 'session-ingest:dev-connections.manage';

const devFixturesScope = firstPartyScope(KILO_API_AUDIENCE, [BFF], { requiresSession: true });
const devConnectionsScope = firstPartyScope('session-ingest', [CLI], { requiresSession: true });

/** `utsScopeEntry` plus the development-only client additions; development entries only. */
export function developmentScopeEntry(scope: string): UtsScopeEntry | null {
  if (scope === KILO_API_DEV_FIXTURES_WRITE_SCOPE) return devFixturesScope;
  if (scope === SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE) return devConnectionsScope;
  const entry = utsScopeEntry(scope);
  if (entry === null) return null;
  const additions = DEVELOPMENT_SCOPE_CLIENT_ADDITIONS[scope];
  if (additions === undefined) return entry;
  return {
    ...entry,
    allowedClients: [
      ...entry.allowedClients,
      ...additions.filter(client => !entry.allowedClients.includes(client)),
    ],
  };
}
