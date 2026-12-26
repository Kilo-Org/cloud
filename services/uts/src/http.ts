import { serveUtsFavicon } from './favicon';
import { parseTraceContext, runWithTraceContext } from './trace';
import { handleDiscordStream } from './tickets/discord-stream';
import {
  DISCORD_RUN_STREAM_PATHS,
  KILO_API_AUDIENCE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  SESSION_INGEST_RUNTIME_TOKEN_PATH,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_AUTHORITY_READINESS_CHECK_PATH,
  UTS_AUTHORITY_READINESS_HEARTBEAT_PATH,
  UTS_AUTHORIZATION_SERVER_METADATA_PATH,
  UTS_CHALLENGE_PATH,
  UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER,
  UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH,
  UTS_BOT_RUNTIME_ISSUE_PATH,
  UTS_BOT_TOKEN_PATH,
  UTS_GRANTS_LIVE_PATH,
  UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH,
  UTS_INTERNAL_BOT_ACCOUNT_PATH,
  UTS_BOT_KEY_LOOKUP_PATH,
  UTS_KEYS_REVOKE_KID_PATH,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_PATH,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_PAT_LOOKUP_PATH,
  UTS_RUNTIME_DELEGATION_PATHS,
  UTS_PREVIEW_SESSION_PATH,
  UTS_PREVIEW_SESSION_VERIFY_PATH,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH,
  UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
  UTS_WORK_GRANT_DERIVE_PATH,
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_RUNTIME_HANDLE_PATH,
  UTS_RUNTIME_HANDLE_VERIFY_PATH,
  UTS_SANDBOX_GRANT_PATH,
  UTS_SANDBOX_TOKEN_PATH,
  UTS_WORKFLOW_GRANTS_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH,
  UTS_WORKFLOW_TOKENS_PATH,
  UTS_FACTORY_WORKFLOW_RECOVER_PATH,
  UTS_FACTORY_WORKFLOW_REVOKE_PATH,
  UTS_FACTORY_WORKFLOW_VERIFY_PATH,
  UTS_NATIVE_EMAIL_START_PATH,
  UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  UTS_OPENID_CONFIGURATION_PATH,
  UTS_PASSKEY_OPTIONS_PATH,
  UTS_PASSKEY_VERIFY_PATH,
  UTS_SECRET_CRUD_CONFIRM_FINISH_PATH,
  UTS_SECRET_CRUD_CONFIRM_START_PATH,
  UTS_DEVICE_AUTHORIZATION_PATH,
  UTS_DEVICE_DECISION_PATH,
  UTS_INTROSPECT_PATH,
  UTS_PAR_PATH,
  UTS_REGISTRATION_PATH,
  UTS_REVOKE_PATH,
  UTS_SIGNIN_SCRIPT_PATH,
  UTS_SIGNUP_JA4_PATH,
  UTS_TICKETS_PATH,
  UTS_TOKEN_PATH,
  UTS_USERINFO_PATH,
  resourceOriginOf,
  signerOfSignerKid,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { evictOidcKidFromShards, shardAccessTokenKeys } from './signer-keys';
import {
  UTS_SIGNER_DO_CLASS,
  doRpcAuthParam,
  mintDoRpcAuth,
  signerRpcIdentity,
} from './dos/rpc-auth';
import { getSignerStub } from './dos/stubs';
import { handleRevokeKid } from './keys/revoke-kid';
import { recordKidRevocation } from './keys/revoke-store';
import { staffAdmission } from './operator/staff';
import { handleClearCredentialRecovery } from './recovery/clear';
import { clearCredentialRecovery } from './recovery/store';
import {
  handleAccountCheckRequest,
  isAccountCheckPath,
  primaryAccountEmailCheck,
  primaryMailboxReservationCheck,
  replicaAccountCheck,
} from './account/check';
import { handleGrantsLiveRequest, identityStoreGrantsLive } from './grants/live';
import { handleBrowserSessionRequest, isBrowserSessionPath } from './bff/routes';
import { webClientKeys } from './bff/client-auth';
import type { WebClientDeps } from './bff/deps';
import { webSessionAccess } from './bff/store';
import { memoizeOrgsDirectory, memoizeSsoAuthority } from './sso-authority/cache';
import { browserSessionWindows } from './bff/limits';
import { webClientUnavailable } from './bff/responses';
import { type AccountDeps, handleAccountRequest, isAccountPath } from './account/routes';
import { type AccountPorts, accountAccess } from './account/store';
import { brokerProofFromEnv } from '@kilocode/sts-contracts';
import { stsOrgsDirectory, stsSsoAuthority } from './sso-authority/sts';
import { withIdentityStore } from './db/client';
import { patLookupsInFlight, readConfig, type Env, type UtsConfig } from './env';
import { identityStoreBinding, operatorStoreBinding } from './grants/binding';
import {
  authorizationServerMetadata,
  openIdProviderMetadata,
} from './metadata/authorization-server';
import { protectedResourceMetadata } from './metadata/protected-resource';
import {
  type HandoffChoice,
  type OAuthService,
  handleOAuthRequest,
  isOAuthPath,
  oauthService,
} from './oauth/routes';
import type { RecordMintCompletion } from './oauth/token-endpoint';
import { handleUserinfo, identityStoreUserinfo } from './oauth/userinfo';
import { SANDBOX_V1_PAT_TARGET, handleBotKeyLookup, handlePatLookup } from './pat/http';
import { botKeyLastUsedTouch, patLastUsedTouch } from './pat/last-used';
import {
  UNSERVED_RETRY_SECONDS,
  accountPrimaryEmailLookup,
  identityStoreBotKeyLookup,
  identityStorePatLookup,
  lookupBotKeyHash,
  lookupLimiter,
  lookupPatHash,
  patStoreBinding,
  patTargetKey,
} from './pat/lookup';
import type { PatLookupTarget } from './db/lookups';
import { jsonResponse } from './responses';
import { feedPublisher } from './revocation/publish';
import { GITHUB_SECRET_SCANNING_PATH, handleGithubSecretScanning } from './secret-scanning/route';
import { secretScanningDeps } from './secret-scanning/store';
import { ssfTransmitters } from './ssf/config';
import {
  SSF_EVENTS_PATH,
  SSF_RECEIVER_METADATA_PATH,
  handleSsfEvents,
  ssfReceiverMetadata,
} from './ssf/receiver';
import { ssfDeps } from './ssf/store';
import type { ScopeRegistry } from './scopes/policy';
import { type CredentialNotices, credentialNotices } from './notices/credential';
import { deliverClaimed } from './notices/dispatch';
import { noticesAccess } from './notices/store';
import { type UtsSecrets, requestSecrets } from './secrets';
import { signInConfigFor } from './signin/providers/config';
import { noticeEmailTransport, platformFetch } from './signin/email/delivery';
import type { SignInMailer } from './signin/email/mailer';
import {
  OPENAI_BACKCHANNEL_LOGOUT_PATH,
  handleOpenAiBackchannelLogout,
} from './signin/providers/backchannel-logout';
import { openAiBackchannelLogoutDeps } from './signin/providers/backchannel-logout-store';
import { mailSettingsFor, readOpenAiBackchannelConfig } from './signin/providers/config';
import { bulkReadinessDeps } from './subjects/bulk-readiness';
import { accountImportDeps, subjectDeps } from './subjects/deps';
import { importContinuityFor } from './subjects/import-continuity';
import { handleInternalRequest, isInternalSubjectPath } from './subjects/routes';
import { selectedOrganizationMcpCurrent } from './subjects/selected-organization-mcp';
import { selectedOrganizationMobileCurrent } from './subjects/selected-organization';
import type { ServiceTokenVerifier } from './subjects/service-tokens';
import type { AuthorityPorts, OrgsDirectory, SsoAuthority } from './sso-authority/ports';
import type { MetadataFetcher } from './third-party/metadata';
import { type SignerAccess, signerAccess } from './token/mint';
import { WORKTREE_GRANT_PATH } from '@kilocode/worker-utils/worktree-runtime-grant';
import { SIDEBAR_GRANT_PATH } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { handleRuntimeDelegation } from './exchange/delegation-route';
import { botRuntimeDelegations, issueBotRuntime } from './exchange/bot-runtime';
import { handleWorktreeRuntimeGrant } from './exchange/worktree-runtime';
import { handleWorkspaceSidebarGrant } from './exchange/workspace-sidebar';
import { RETRY_AFTER_SECONDS, temporarilyUnavailable } from './oauth/errors';
import type { StsCallerVerifier } from './exchange/endpoint';
import { newExchangeWindows } from './exchange/limits';
import { MANAGER_JWKS_PATH } from './manager/config';
import { managerKeySet } from './manager/key-set';
import { deployedStsCallers } from './sts-callers';
import { botTokenPolicies } from './bot-token/policy';
import { type BotTokenDeps, handleBotTokenRequest } from './bot-token/route';
import { botTokenAccess } from './bot-token/store';
import { ensureInternalBotAccount, handleInternalBotAccount } from './bot-token/ci-account';
import { handleSandboxRequest, type SandboxRouteDeps } from './sandbox/routes';
import { sandboxGrantAccess } from './sandbox/store';
import { type RuntimeTokenDeps, handleRuntimeTokenRequest } from './session-ingest-runtime/route';
import { runtimeTokenStore } from './session-ingest-runtime/store';
import { workflowTokenPolicies } from './workflow-grants/policy';
import {
  type WorkflowGrantDeps,
  type WorkflowGrantServiceDeps,
  type WorkflowTokenDeps,
  handleBitbucketGrantRevoke,
  handleFactoryWorkflowManageRequest,
  handleFactoryWorkflowVerifyRequest,
  handleWorkflowGrantMigrateGitForgeRequest,
  handleWorkflowGrantMigrateGitForgeRevokeRequest,
  handleWorkflowGrantRequest,
  handleWorkflowTokenRequest,
} from './workflow-grants/routes';
import { workflowGrantAccess } from './workflow-grants/store';
import { handleWorkSourceDerive, handleWorkSourceRevoke } from './workflow-grants/work-source';
import { revokeGitForgeGrant, workSources } from './workflow-grants/work-source-store';
import {
  botRuntimeLinkValidator,
  automationRuntimeLinkValidator,
  workGrantLinkValidator,
} from './workflow-grants/security-principal';
import { handleRuntimeHandleRequest } from './local-credentials/runtime-handles';
import { handlePreviewSessionRequest } from './local-credentials/preview-sessions';
import { prefersHtml } from './http-negotiation';
import { appOriginOf, escapeHtml, page } from './signin/pages';
import { signInScript } from './signin/script';
import { SIGNIN_STYLE_PATH, signInStyle } from './signin/style';
import { signupJa4Access } from './signin/signup/ja4';
import { handleSignupJa4Registration } from './signin/signup/ja4-route';

/**
 * What only the development entry adds: a choice of the synthetic sign-in hand-off, a failing
 * signer for the local end-to-end run, the development fixture scopes on top of the scope
 * registry, a recording mail port for the email sign-in, a metadata fetch that serves the local
 * end-to-end run's client documents, a stand-in STS token verifier of the broker exchange and a
 * stand-in STS token check for the `/internal/` routes, the bot-token route's included
 * (src/dev.ts). The deployed options are the sign-in pages, the grant's signer, the registry
 * alone, no recording mail port (mail goes through Mailgun where the mail settings are on,
 * src/signin/email/delivery.ts), the platform `fetch`, and the STS checks of `@kilocode/verify`
 * with this environment's caller allow-lists (src/sts-callers.ts).
 */
export type MintOptions = {
  authorizationHandoff: HandoffChoice | null;
  signer: SignerAccess | null;
  scopes: ScopeRegistry;
  recordingMailer: SignInMailer | null;
  serviceTokens: ServiceTokenVerifier;
  /**
   * Admits any service workload: the bot-token policies and the runtime Session Ingest mint's one
   * workload narrow it per route.
   */
  botTokenCallers: ServiceTokenVerifier;
  runtimeDelegationCallers: ServiceTokenVerifier;
  metadataFetcher: MetadataFetcher;
  stsCallers: StsCallerVerifier | null;
  recordMintCompletion?: RecordMintCompletion;
  /**
   * The live organization SSO authority and organization list. Absent uses this environment's STS
   * scopes (`stsSsoAuthority`, `stsOrgsDirectory`); the development entry passes its own
   * mirror-backed ports so a local run works without Web.
   */
  ssoAuthority?: SsoAuthority;
  orgsDirectory?: OrgsDirectory;
};

/** The deployed options; the STS checks need the request's context (`deployedStsCallers`). */
const DEPLOYED: Omit<
  MintOptions,
  'serviceTokens' | 'botTokenCallers' | 'runtimeDelegationCallers' | 'stsCallers'
> = {
  authorizationHandoff: null,
  signer: null,
  scopes: utsScopeEntry,
  recordingMailer: null,
  metadataFetcher: (url, init) => fetch(url, init),
};

/** Sandbox PAT lookups never consume the gateway PAT/bot-key limiter's leases. */
const sandboxPatLookupLimiter = lookupLimiter();
const gatewayPatLookupLimiter = lookupLimiter();

const delegationWindows = {
  issue: newExchangeWindows(),
  renew: newExchangeWindows(),
  revoke: newExchangeWindows(),
  workspace: newExchangeWindows(),
};

const BITBUCKET_REVOKE_PATHS = new Map<string, 'workspace-access-token' | 'code-review'>([
  [UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH, 'workspace-access-token'],
  [UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH, 'code-review'],
]);

function readyStore(env: Env): string | null {
  const binding = identityStoreBinding(env);
  return binding.kind === 'ready' ? binding.connectionString : null;
}

function operatorRouteSetup(env: Env, ctx: ExecutionContext, config: UtsConfig, scope: string) {
  const connectionString = readyStore(env);
  if (connectionString === null) return temporarilyUnavailable();
  // These writes require the dedicated operator binding, never the app login.
  const operator = operatorStoreBinding(env);
  if (operator.kind !== 'ready') {
    return jsonResponse({ error: 'operator_store_unconfigured' }, 503, { 'Retry-After': '5' });
  }
  return {
    operatorConnectionString: operator.connectionString,
    staff: staffAdmission({
      config,
      context: ctx,
      connectionString,
      keys: shardAccessTokenKeys(env, config),
      scope,
      sso: stsSsoAuthority(env.STS, config, ctx, () =>
        brokerProofFromEnv(env, 'uts', config.environment)
      ),
    }),
    publish: feedPublisher(env, config, ctx),
  };
}

/**
 * Live (unmemoized) authority ports for routes whose freshness contract requires a direct
 * upstream read per request (such as Discord organization-bound streams), without constructing
 * the OAuth service. A test entry's authority overrides (`mint`) apply as there.
 */
function liveAuthorityPorts(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions | null
): AuthorityPorts {
  return {
    orgs:
      mint?.orgsDirectory ??
      stsOrgsDirectory(env.STS, config, ctx, () =>
        brokerProofFromEnv(env, 'uts', config.environment)
      ),
    sso:
      mint?.ssoAuthority ??
      stsSsoAuthority(env.STS, config, ctx, () =>
        brokerProofFromEnv(env, 'uts', config.environment)
      ),
  };
}

/**
 * The memoized authority ports of a route outside the OAuth service. The memo is per isolate
 * (src/sso-authority/cache.ts), so these answer exactly as the OAuth service's own ports do,
 * without building that service.
 */
function memoizedAuthorityPorts(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions | null
): AuthorityPorts {
  const live = liveAuthorityPorts(env, ctx, config, mint);
  return {
    orgs: memoizeOrgsDirectory(live.orgs),
    sso: memoizeSsoAuthority(live.sso),
  };
}

/**
 * The MCP organization pending-interactions scope gate, shared by the browser-session routes
 * and the OAuth service so `/account/browser-sessions/token` enforces the exact same rollout
 * gate as every other token route: the two MCP scopes stay unserved until the STS policy and
 * both receivers are deployed and `UTS_MCP_ORG_PENDING_INTERACTIONS_MODE=on` is enabled.
 */
function gatedScopes(config: UtsConfig, scopes: ScopeRegistry): ScopeRegistry {
  if (config.mcpOrgPendingInteractions === true) return scopes;
  return scope =>
    scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE ||
    scope === KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE
      ? null
      : scopes(scope);
}

/**
 * The browser-session routes' deps alone, so a BFF request never builds the whole OAuth,
 * sign-in and exchange dependency graph. The memoized authority ports are built only when an
 * organization-bound statement actually invokes one of them; an account-only route (a session
 * read, an end, a device list) never constructs the STS authority closures. A test entry's
 * signer, scopes and authority overrides (`options`) apply exactly as through the OAuth
 * service; the deployed entry's STS callers never reach these routes.
 */
function browserSessionDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  options: MintOptions | null,
  connectionString: string
): WebClientDeps {
  let ports: AuthorityPorts | null = null;
  const builtPorts = (): AuthorityPorts =>
    (ports ??= memoizedAuthorityPorts(env, ctx, config, options));
  const lazyPorts: AuthorityPorts = {
    orgs: input => builtPorts().orgs(input),
    sso: input => builtPorts().sso(input),
  };
  const secrets = requestSecrets(env, config, ctx);
  return {
    config,
    keys: () => webClientKeys(env),
    sessions: webSessionAccess(connectionString, ctx, lazyPorts, {
      personalDomainSsoMode: config.personalDomainSsoMode,
    }),
    sign: options?.signer ?? signerAccess(env, config, ctx),
    scopes: gatedScopes(config, options?.scopes ?? utsScopeEntry),
    publish: feedPublisher(env, config, ctx),
    sealKey: async () => {
      const { emailHashKey } = signInConfigFor(env, await secrets(), config);
      if (emailHashKey.status === 'on') return { status: 'on', key: emailHashKey.hashKey };
      return emailHashKey.status === 'unavailable' ? { status: 'unavailable' } : undefined;
    },
    windows: browserSessionWindows,
    now: Date.now,
  };
}

/** One lookup answer, or the retryable 503 the unprovisioned PAT store answers. */
type LookupAnswer<Answer> = Answer | { status: 'unavailable'; retryAfterSeconds: number };

/**
 * One PAT or bot-key lookup's store wiring: each request reads the lookup of its target, and an
 * unprovisioned store answers a retryable 503 before any connection opens.
 */
function lookupRoute<Store, Answer>(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  store: (connectionString: string, ctx: ExecutionContext, target: PatLookupTarget) => Store,
  lookup: (
    hash: string,
    store: Store,
    inFlightCap: number,
    targetKey: string,
    target: PatLookupTarget
  ) => Promise<Answer>
): (hash: string, target: PatLookupTarget) => Promise<LookupAnswer<Answer>> {
  return async (hash, target) => {
    const binding = patStoreBinding(env);
    if (binding.kind === 'unprovisioned') {
      return { status: 'unavailable', retryAfterSeconds: UNSERVED_RETRY_SECONDS };
    }
    return await lookup(
      hash,
      store(binding.connectionString, ctx, target),
      patLookupsInFlight(config),
      patTargetKey(target),
      target
    );
  };
}

/**
 * The bot-token mint of this environment's `BOT_TOKEN_POLICIES` (src/bot-token/). Its store
 * waits for the identity store's primary config; until then a call from a listed workload
 * answers 503.
 */
function botTokenDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions
): BotTokenDeps {
  const policies = botTokenPolicies(env, mint.scopes);
  const binding = identityStoreBinding(env);
  return {
    config,
    callers: mint.botTokenCallers,
    scopes: mint.scopes,
    sign: mint.signer ?? signerAccess(env, config, ctx),
    mint:
      policies.status === 'on'
        ? {
            status: 'on',
            policies: policies.policies,
            store:
              binding.kind === 'ready'
                ? botTokenAccess(
                    binding.connectionString,
                    ctx,
                    mint.orgsDirectory ??
                      stsOrgsDirectory(env.STS, config, ctx, () =>
                        brokerProofFromEnv(env, 'uts', config.environment)
                      )
                  )
                : null,
          }
        : policies,
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
}

/**
 * The sandbox grant routes (src/sandbox/). The caller allow-list is the STS admission of their
 * two scopes, which admits only the Cloud Agent workload.
 */
function sandboxRouteDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions,
  ports: AuthorityPorts | null
): SandboxRouteDeps {
  const binding = identityStoreBinding(env);
  return {
    config,
    callers: mint.serviceTokens,
    sign: mint.signer ?? signerAccess(env, config, ctx),
    grants:
      binding.kind === 'ready' && ports !== null
        ? sandboxGrantAccess(binding.connectionString, ctx, ports, config.environment)
        : null,
    publish: feedPublisher(env, config, ctx),
    now: () => Date.now(),
  };
}

/**
 * The runtime Session Ingest mint (src/session-ingest-runtime/). Its store waits for the identity
 * store's primary config; until then a call from the runtime workload answers 503.
 */
function runtimeTokenDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions,
  ports: AuthorityPorts | null
): RuntimeTokenDeps {
  const binding = identityStoreBinding(env);
  return {
    config,
    callers: mint.botTokenCallers,
    sign: mint.signer ?? signerAccess(env, config, ctx),
    mint:
      binding.kind === 'ready' && ports !== null
        ? runtimeTokenStore(binding.connectionString, ctx, ports)
        : null,
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
}

/**
 * The workflow-grant consent route (src/workflow-grants/): the policies come from
 * `WORKFLOW_TOKEN_POLICIES`, so the route is off until an environment names them, and the store
 * waits for the identity store's primary config.
 */
function workflowGrantDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions,
  ports: AuthorityPorts | null
): WorkflowGrantDeps {
  const binding = identityStoreBinding(env);
  return {
    config,
    keys: () => webClientKeys(env),
    grants:
      binding.kind === 'ready' && ports !== null
        ? workflowGrantAccess(binding.connectionString, ctx, ports, {
            personalDomainSsoMode: config.personalDomainSsoMode,
          })
        : null,
    workSources:
      binding.kind === 'ready' && ports !== null
        ? workSources(binding.connectionString, ctx, ports, {
            personalDomainSsoMode: config.personalDomainSsoMode,
          })
        : null,
    scopes: mint.scopes,
    policies: workflowTokenPolicies(env, mint.scopes),
    windows: browserSessionWindows,
    now: Date.now,
  };
}

/** The unattended workflow-token mint; the same policies gate it and narrow the caller. */
function workflowTokenDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions,
  ports: AuthorityPorts | null
): WorkflowTokenDeps {
  const binding = identityStoreBinding(env);
  return {
    config,
    callers: mint.botTokenCallers,
    scopes: mint.scopes,
    sign: mint.signer ?? signerAccess(env, config, ctx),
    grants:
      binding.kind === 'ready' && ports !== null
        ? workflowGrantAccess(binding.connectionString, ctx, ports, {
            personalDomainSsoMode: config.personalDomainSsoMode,
          })
        : null,
    policies: workflowTokenPolicies(env, mint.scopes),
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
}

/** The migration routes' grant store, shared by the mint and its policy-free revoke route. */
function workflowMigrationGrants(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions,
  ports: AuthorityPorts | null
): WorkflowGrantServiceDeps['grants'] {
  const binding = identityStoreBinding(env);
  return binding.kind === 'ready' && ports !== null
    ? workflowGrantAccess(binding.connectionString, ctx, ports, {
        personalDomainSsoMode: config.personalDomainSsoMode,
      })
    : null;
}

function workflowGrantServiceDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions,
  ports: AuthorityPorts | null
): WorkflowGrantServiceDeps {
  return {
    config,
    callers: mint.serviceTokens,
    scopes: mint.scopes,
    grants: workflowMigrationGrants(env, ctx, config, mint, ports),
    policies: workflowTokenPolicies(env, mint.scopes),
  };
}

/**
 * The account API is served once the identity store's primary config is bound. A created
 * credential's notice goes out at once by email where the mail settings are on (push has no
 * deployed provider yet); elsewhere, and while STS gives no usable bundle, the minute cron settles
 * it. The notice runs after the answer, so the account routes never wait for STS.
 */
function accountDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  secrets: () => Promise<UtsSecrets>,
  mint: MintOptions
): AccountDeps | null {
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return null;
  // A bot-key action is fenced on Web's live organization list and SSO policy, never on a
  // memoized answer or the organization mirror.
  const ports: AccountPorts = liveAuthorityPorts(env, ctx, config, mint);
  const notices: CredentialNotices = async notice => {
    const email = noticeEmailTransport(await mailSettingsFor(env, secrets, config), platformFetch);
    if (email === null) return;
    await credentialNotices({
      notices: noticesAccess(binding.connectionString, ctx),
      transports: { push: null, email },
      now: () => new Date(),
    })(notice);
  };
  return {
    config,
    account: work =>
      accountAccess(binding.connectionString, ctx, ports, undefined, {
        personalDomainSsoMode: config.personalDomainSsoMode,
      })(work),
    keys: shardAccessTokenKeys(env, config),
    notices,
    publish: feedPublisher(env, config, ctx),
    context: ctx,
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
}

/** RFC 9110 section 9.3.2: a `HEAD` answer is the `GET` answer's status and headers, no body. */
function answerHead(request: Request, response: Response): Response {
  if (request.method !== 'HEAD') return response;
  void response.body?.cancel().catch(() => undefined);
  return new Response(null, { status: response.status, headers: response.headers });
}

/** Paths a machine caller negotiates as JSON even when the request looks like a browser navigation. */
function isMachinePath(pathname: string): boolean {
  return (
    pathname === UTS_TOKEN_PATH ||
    pathname === UTS_REVOKE_PATH ||
    pathname === UTS_INTROSPECT_PATH ||
    pathname === UTS_REGISTRATION_PATH ||
    pathname === UTS_CHALLENGE_PATH ||
    pathname === UTS_PAR_PATH ||
    pathname === UTS_USERINFO_PATH ||
    pathname === UTS_DEVICE_AUTHORIZATION_PATH ||
    pathname === UTS_DEVICE_DECISION_PATH ||
    pathname === UTS_TICKETS_PATH ||
    pathname === UTS_NATIVE_SIGNIN_CHALLENGE_PATH ||
    pathname === UTS_NATIVE_SIGNIN_TOKEN_PATH ||
    pathname === UTS_NATIVE_EMAIL_START_PATH ||
    pathname === UTS_PASSKEY_OPTIONS_PATH ||
    pathname === UTS_PASSKEY_VERIFY_PATH ||
    pathname === UTS_SECRET_CRUD_CONFIRM_START_PATH ||
    pathname === UTS_SECRET_CRUD_CONFIRM_FINISH_PATH ||
    pathname.startsWith('/.well-known/') ||
    pathname.startsWith('/internal/') ||
    pathname === OPENAI_BACKCHANNEL_LOGOUT_PATH ||
    pathname.startsWith('/ssf/') ||
    pathname.startsWith('/webhooks/') ||
    pathname.startsWith('/account/') ||
    pathname.startsWith('/pat/')
  );
}

type OAuthCorsPolicy = { methods: string; headers: string };

const OAUTH_DISCOVERY_CORS: OAuthCorsPolicy = {
  methods: 'GET, HEAD, OPTIONS',
  headers: 'Accept',
};

const OAUTH_MACHINE_CORS: OAuthCorsPolicy = {
  methods: 'POST, OPTIONS',
  headers:
    'Content-Type, Accept, Authorization, DPoP, OAuth-Client-Attestation, OAuth-Client-Attestation-PoP',
};

/** OIDC Core 1.0 section 5.3.1: a browser client may read `/userinfo` by GET or POST. */
const OIDC_USERINFO_CORS: OAuthCorsPolicy = {
  methods: 'GET, POST, OPTIONS',
  headers: 'Authorization, Accept, Content-Type',
};

/**
 * Stateless OAuth discovery and machine token endpoints allowed for cross-origin browser clients.
 * Cookie-authenticated, sign-in, consent, account, and internal paths stay outside this allowlist.
 */
function oauthCorsPolicy(pathname: string): OAuthCorsPolicy | null {
  switch (pathname) {
    case UTS_AUTHORIZATION_SERVER_METADATA_PATH:
    case UTS_OPENID_CONFIGURATION_PATH:
    case UTS_PROTECTED_RESOURCE_METADATA_PATH:
      return OAUTH_DISCOVERY_CORS;
    case UTS_TOKEN_PATH:
    case UTS_REVOKE_PATH:
    case UTS_INTROSPECT_PATH:
    case UTS_PAR_PATH:
    case UTS_DEVICE_AUTHORIZATION_PATH:
    case UTS_CHALLENGE_PATH:
      return OAUTH_MACHINE_CORS;
    case UTS_USERINFO_PATH:
      return OIDC_USERINFO_CORS;
    default:
      return null;
  }
}

function oauthCorsPreflight(policy: OAuthCorsPolicy): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': policy.methods,
      'Access-Control-Allow-Headers': policy.headers,
      'Access-Control-Max-Age': '86400',
      'Cache-Control': 'no-store',
    },
  });
}

function withOAuthCorsHeaders(response: Response, policy: OAuthCorsPolicy): Response {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set(
    'Access-Control-Expose-Headers',
    `Retry-After, WWW-Authenticate, DPoP-Nonce, ${UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER}`
  );
  if (response.status === 405 && headers.has('Allow')) {
    headers.set('Allow', policy.methods);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The mint Worker's fetch handler. Placement runs it next to the identity store's primary, which
 * applies to fetch handlers only, not to RPC methods or named entrypoints (design 5.2). It serves
 * the issuer metadata; the OAuth endpoints, the sign-in pages, the device grant and the tickets
 * once the identity store is bound (src/oauth/routes.ts); the `/internal/` routes of the web app's
 * outbox (src/subjects/routes.ts), which answer 503 until the identity store exists; the bot-token
 * mint (src/bot-token/route.ts), off unless `BOT_TOKEN_POLICIES` lists policies; and the
 * account API once its identity-store config is bound. PAT and org bot key lookups are served
 * only over the scoped HTTPS routes.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  options: MintOptions | null = null
): Promise<Response> {
  const config = readConfig(env);
  const { pathname } = new URL(request.url);
  const cors = oauthCorsPolicy(pathname);
  if (cors !== null && request.method === 'OPTIONS') {
    if (
      pathname !== UTS_AUTHORIZATION_SERVER_METADATA_PATH &&
      pathname !== UTS_OPENID_CONFIGURATION_PATH &&
      identityStoreBinding(env).kind === 'unprovisioned'
    ) {
      return withOAuthCorsHeaders(jsonResponse({ error: 'not_found' }, 404), cors);
    }
    return oauthCorsPreflight(cors);
  }
  const response = await runWithTraceContext(parseTraceContext(request.headers), () =>
    handleMintRequest(request, pathname, config, env, ctx, options)
  );
  return cors === null ? response : withOAuthCorsHeaders(response, cors);
}

async function handleMintRequest(
  request: Request,
  pathname: string,
  config: UtsConfig,
  env: Env,
  ctx: ExecutionContext,
  options: MintOptions | null
): Promise<Response> {
  const favicon = serveUtsFavicon(request.method, pathname);
  if (favicon !== null) return favicon;
  if (pathname === '/') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, {
        status: 405,
        headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' },
      });
    }
    const appOrigin = resourceOriginOf(config.environment, KILO_API_AUDIENCE);
    if (appOrigin !== null) {
      return new Response(null, {
        status: 302,
        headers: { Location: appOrigin, 'Cache-Control': 'no-store' },
      });
    }
  }
  // The styled pages' assets load even while the identity store is unprovisioned: the HTML 404
  // (and every sign-in page) names them, and a missing stylesheet must never strand the browser.
  if (pathname === SIGNIN_STYLE_PATH) return signInStyle(request);
  if (pathname === UTS_SIGNIN_SCRIPT_PATH) return signInScript(request);
  let deployed: ReturnType<typeof deployedStsCallers> | undefined;
  const deployedOf = () => (deployed ??= deployedStsCallers(config, ctx));
  if (pathname === UTS_PAT_LOOKUP_PATH) {
    return await handlePatLookup(request, {
      environment: config.environment,
      callers: deployedOf().patLookupCallers,
      lookup: lookupRoute(
        env,
        ctx,
        config,
        identityStorePatLookup,
        (hash, store, cap, targetKey, target) =>
          lookupPatHash(
            hash,
            store,
            cap,
            target.audience === SANDBOX_V1_PAT_TARGET.audience
              ? sandboxPatLookupLimiter
              : gatewayPatLookupLimiter,
            undefined,
            targetKey,
            memoizedAuthorityPorts(env, ctx, config, options).sso,
            {
              personalDomainSsoMode: config.personalDomainSsoMode,
              waitUntil: ctx,
              primaryEmailLookup:
                env.IDENTITY_STORE_REPLICA !== undefined
                  ? accountPrimaryEmailLookup(
                      env.IDENTITY_STORE_REPLICA.connectionString,
                      ctx,
                      'uts_read.accounts'
                    )
                  : env.IDENTITY_STORE !== undefined
                    ? accountPrimaryEmailLookup(
                        env.IDENTITY_STORE.connectionString,
                        ctx,
                        'uts.accounts'
                      )
                    : undefined,
            }
          )
      ),
      touch: patLastUsedTouch(env, ctx),
    });
  }
  if (pathname === UTS_BOT_KEY_LOOKUP_PATH) {
    return await handleBotKeyLookup(request, {
      environment: config.environment,
      callers: deployedOf().patLookupCallers,
      lookup: lookupRoute(
        env,
        ctx,
        config,
        identityStoreBotKeyLookup,
        (hash, store, cap, targetKey) =>
          lookupBotKeyHash(hash, store, cap, gatewayPatLookupLimiter, undefined, targetKey)
      ),
      touch: botKeyLastUsedTouch(env, ctx),
    });
  }
  if (isBrowserSessionPath(pathname)) {
    const binding = identityStoreBinding(env);
    if (binding.kind === 'unprovisioned') {
      // The web BFF reads this as "not yet", never as "no such session".
      return webClientUnavailable();
    }
    const handled = await handleBrowserSessionRequest(
      request,
      pathname,
      browserSessionDeps(env, ctx, config, options, binding.connectionString)
    );
    if (handled !== null) return handled;
  }
  let deployedMint: MintOptions | undefined;
  const mintOf = () => options ?? (deployedMint ??= { ...DEPLOYED, ...deployedOf() });
  if (pathname === UTS_SIGNUP_JA4_PATH) {
    const binding = identityStoreBinding(env);
    return await handleSignupJa4Registration(
      request,
      config,
      mintOf().serviceTokens,
      binding.kind === 'ready' ? signupJa4Access(binding.connectionString, ctx).register : null
    );
  }
  if (pathname === MANAGER_JWKS_PATH) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET, HEAD' });
    }
    return answerHead(request, await managerKeySet(env, config, ctx));
  }
  if (pathname === GITHUB_SECRET_SCANNING_PATH) {
    const binding = identityStoreBinding(env);
    const noticeSecrets = requestSecrets(env, config, ctx);
    const deliverNotice =
      binding.kind === 'unprovisioned'
        ? null
        : async (noticeId: string) => {
            const email = noticeEmailTransport(
              await mailSettingsFor(env, noticeSecrets, config),
              platformFetch
            );
            if (email === null) return;
            const deps = {
              notices: noticesAccess(binding.connectionString, ctx),
              transports: { push: null, email },
              now: () => new Date(),
            };
            const claimed = await deps.notices(store => store.claimNotice(noticeId));
            if (claimed !== null) await deliverClaimed(deps, claimed);
          };
    return await handleGithubSecretScanning(
      request,
      secretScanningDeps(env, ctx, config, deliverNotice)
    );
  }
  if (pathname === OPENAI_BACKCHANNEL_LOGOUT_PATH) {
    // Served whenever OpenAI sign-in is configured (uses only the plain client ID and public JWKS,
    // never waiting on STS runtime secrets).
    const openAi = readOpenAiBackchannelConfig(env, config);
    if (openAi.status === 'misconfigured') {
      return jsonResponse({ error: 'misconfigured' }, 500);
    }
    if (openAi.status === 'on') {
      return await handleOpenAiBackchannelLogout(
        request,
        openAiBackchannelLogoutDeps(env, ctx, config, openAi)
      );
    }
  }
  if (pathname === SSF_EVENTS_PATH || pathname === SSF_RECEIVER_METADATA_PATH) {
    // The SSF receiver (src/ssf/) is served only once `SSF_TRANSMITTERS` names a transmitter.
    const transmitters = ssfTransmitters(env.SSF_TRANSMITTERS);
    if (transmitters.length > 0) {
      if (pathname === SSF_EVENTS_PATH) {
        return await handleSsfEvents(request, ssfDeps(env, ctx, config, transmitters));
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET, HEAD' });
      }
      const metadata = ssfReceiverMetadata(config.endpoints.issuer);
      return answerHead(
        request,
        jsonResponse(metadata, 200, { 'Cache-Control': 'public, max-age=300' })
      );
    }
  }

  const secrets = requestSecrets(env, config, ctx);
  // The MCP organization pending-interactions scopes stay unserved until the STS policy and both
  // receivers are deployed and `UTS_MCP_ORG_PENDING_INTERACTIONS_MODE=on` is enabled.
  // The mobile scope is part of every mobile sign-in grant, so its issuance is unconditional: only
  // the organization-bound grant's liveness route below stays gated.
  const mobileOrgPendingEnabled = config.mobileOrgPendingInteractions === true;
  const mcpOrgPendingEnabled = config.mcpOrgPendingInteractions === true;
  let oauth: OAuthService | null = null;
  const oauthOf = (): OAuthService =>
    (oauth ??= oauthService(
      env,
      ctx,
      config,
      {
        ...mintOf(),
        scopes: gatedScopes(config, mintOf().scopes),
      },
      secrets
    ));
  // The non-OAuth routes' ports: the same isolate-wide memo the OAuth service reads, without
  // constructing the OAuth service (and its secret deps) for a selected-org current, workflow,
  // sandbox, runtime-handle, preview or work-grant request.
  let light: AuthorityPorts | null = null;
  const lightPorts = (): AuthorityPorts =>
    (light ??= memoizedAuthorityPorts(env, ctx, config, mintOf()));

  const discordStreamPath = Object.keys(DISCORD_RUN_STREAM_PATHS).find(
    (path): path is keyof typeof DISCORD_RUN_STREAM_PATHS => path === pathname
  );
  if (discordStreamPath) {
    const connectionString = readyStore(env);
    if (connectionString === null) return temporarilyUnavailable();
    return handleDiscordStream(
      request,
      discordStreamPath,
      config,
      connectionString,
      ctx,
      mintOf().serviceTokens,
      botRuntimeLinkValidator(env.STS, config, ctx, () =>
        brokerProofFromEnv(env, 'uts', config.environment)
      ),
      liveAuthorityPorts(env, ctx, config, mintOf())
    );
  }
  const exchangeRoute =
    pathname === UTS_BOT_RUNTIME_ISSUE_PATH
      ? ({ kind: 'bot' } as const)
      : pathname === UTS_RUNTIME_DELEGATION_PATHS.renew
        ? ({ kind: 'renew' } as const)
        : pathname === UTS_RUNTIME_DELEGATION_PATHS.revoke
          ? ({ kind: 'revoke' } as const)
          : null;
  if (exchangeRoute !== null) {
    const service = oauthOf();
    if (service.kind !== 'ready') return temporarilyUnavailable();
    const binding = identityStoreBinding(env);
    const botRuntime =
      binding.kind === 'ready'
        ? {
            config,
            store: botRuntimeDelegations(binding.connectionString, ctx, service.deps.ports),
            validateLink: botRuntimeLinkValidator(env.STS, config, ctx, () =>
              brokerProofFromEnv(env, 'uts', config.environment)
            ),
            validateAutomation: automationRuntimeLinkValidator(
              env.STS,
              config,
              ctx,
              env.WEBHOOK_RUNTIME_ADMISSION,
              () => brokerProofFromEnv(env, 'uts', config.environment)
            ),
            publish: feedPublisher(env, config, ctx),
            sign: service.deps.sign,
          }
        : undefined;
    if (botRuntime === undefined) return temporarilyUnavailable();
    const runtime = service.deps.exchange?.runtime;
    if (exchangeRoute.kind === 'bot') {
      const keys = service.deps.exchange?.keys;
      if (runtime === undefined || keys === undefined) return temporarilyUnavailable();
      return await issueBotRuntime(request, botRuntime, {
        callers: mintOf().serviceTokens,
        keys,
        pepper: runtime.pepper,
        now: Date.now,
        windows: delegationWindows.issue,
      });
    }
    return await handleRuntimeDelegation(request, exchangeRoute.kind, {
      config,
      callers: mintOf().runtimeDelegationCallers,
      runtime,
      botRuntime,
      sign: service.deps.sign,
      now: Date.now,
      windows: delegationWindows[exchangeRoute.kind],
    });
  }
  if (pathname === WORKTREE_GRANT_PATH || pathname === SIDEBAR_GRANT_PATH) {
    const worktree = pathname === WORKTREE_GRANT_PATH;
    const binding = identityStoreBinding(env);
    const service = oauthOf();
    if (service.kind !== 'ready' || binding.kind !== 'ready' || !service.deps.exchange) {
      return temporarilyUnavailable();
    }
    const handleGrant = worktree ? handleWorktreeRuntimeGrant : handleWorkspaceSidebarGrant;
    return await handleGrant(request, {
      callers: mintOf().runtimeDelegationCallers,
      keys: service.deps.exchange.keys,
      sign: service.deps.sign,
      config,
      connectionString: binding.connectionString,
      ctx,
      ports: service.deps.ports,
      publish: feedPublisher(env, config, ctx),
      windows: delegationWindows.workspace,
    });
  }
  if (
    pathname === UTS_AUTHORIZATION_SERVER_METADATA_PATH ||
    pathname === UTS_OPENID_CONFIGURATION_PATH
  ) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET, HEAD' });
    }
    const service = oauthOf();
    // Without the identity store no flow answers, and RFC 8414 section 3.2 forbids the empty
    // `response_types_supported` the document would otherwise carry.
    if (service.kind !== 'ready') {
      return answerHead(request, temporarilyUnavailable(RETRY_AFTER_SECONDS));
    }
    const webClientReady = (await service.deps.web.keys()).status === 'ready';
    const secret = await service.deps.secretDeps();
    const device = secret.device.status;
    const nonceState = service.deps.dpopNonce === undefined ? null : await service.deps.dpopNonce();
    const served = {
      webClientReady,
      deviceServed: device === 'served',
      // `/par` stores short opaque pushed requests in the identity store (src/oauth/routes.ts).
      parServed: true,
      challengeServed: nonceState?.status === 'on',
    };
    // Without a usable STS bundle the device grant's state is unknown: the answer leaves it out and
    // is not cached, so the next read lists it again once the bundle is back. The OIDC Discovery
    // document is the same RFC 8414 document plus the OpenID Provider members.
    const metadata =
      pathname === UTS_OPENID_CONFIGURATION_PATH
        ? openIdProviderMetadata(config, service, served)
        : authorizationServerMetadata(config, service, served);
    const response = jsonResponse(metadata, 200, {
      'Cache-Control': device === 'unavailable' ? 'no-store' : 'public, max-age=300',
    });
    return answerHead(request, response);
  }
  if (pathname === UTS_USERINFO_PATH) {
    // Served once the identity store is bound, as every OAuth endpoint; the route reads only the
    // signer keys and one statement, so it never builds the OAuth service.
    const connectionString = readyStore(env);
    if (connectionString === null) return temporarilyUnavailable();
    return await handleUserinfo(request, {
      config,
      keys: shardAccessTokenKeys(env, config),
      readUserinfo: identityStoreUserinfo(connectionString, ctx),
      nowSeconds: () => Math.floor(Date.now() / 1000),
    });
  }
  if (pathname === UTS_PROTECTED_RESOURCE_METADATA_PATH && readyStore(env) !== null) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET, HEAD' });
    }
    const response = jsonResponse(protectedResourceMetadata(config), 200, {
      'Cache-Control': 'public, max-age=300',
    });
    return answerHead(request, response);
  }
  if (isOAuthPath(pathname)) {
    const service = oauthOf();
    if (service.kind === 'ready') {
      const response = await handleOAuthRequest(request, pathname, service.deps);
      if (response !== null) return response;
    }
  }
  if (isInternalSubjectPath(pathname)) {
    const importContinuity = importContinuityFor(env, config, secrets);
    const internal = await handleInternalRequest(request, pathname, {
      bulkRequested: config.accountImportBulkReceiver === true,
      selectedOrganizationMcpCurrent:
        mcpOrgPendingEnabled && pathname === UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH
          ? selectedOrganizationMcpCurrent(env, ctx, lightPorts())
          : undefined,
      selectedOrganizationMobileCurrent:
        mobileOrgPendingEnabled && pathname === UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH
          ? selectedOrganizationMobileCurrent(env, ctx, lightPorts())
          : undefined,
      bulk:
        pathname === UTS_ACCOUNT_IMPORT_PATH ||
        pathname === UTS_AUTHORITY_READINESS_CHECK_PATH ||
        pathname === UTS_AUTHORITY_READINESS_HEARTBEAT_PATH
          ? bulkReadinessDeps(env, config, ctx, importContinuity, mintOf().ssoAuthority)
          : null,
      serviceTokens: mintOf().serviceTokens,
      subjects: subjectDeps(env, ctx, config, mintOf().ssoAuthority),
      importSubjects:
        pathname === UTS_ACCOUNT_IMPORT_PATH
          ? accountImportDeps(env, ctx, config, importContinuity, undefined, mintOf().ssoAuthority)
          : null,
      readImportContinuity: importContinuity.read,
    });
    if (internal !== null) return internal;
  }
  if (isAccountCheckPath(pathname)) {
    const replica = env.IDENTITY_STORE_REPLICA;
    const accountCheck = await handleAccountCheckRequest(request, pathname, {
      serviceTokens: mintOf().serviceTokens,
      check: replica === undefined ? null : replicaAccountCheck(replica.connectionString, ctx),
      emailExists:
        env.IDENTITY_STORE === undefined
          ? undefined
          : primaryAccountEmailCheck(env.IDENTITY_STORE.connectionString, ctx),
      emailReserved:
        env.IDENTITY_STORE === undefined
          ? undefined
          : primaryMailboxReservationCheck(env.IDENTITY_STORE.connectionString, ctx),
    });
    if (accountCheck !== null) return accountCheck;
  }
  if (pathname === UTS_GRANTS_LIVE_PATH) {
    const grantsLive = await handleGrantsLiveRequest(request, pathname, {
      serviceTokens: mintOf().serviceTokens,
      read:
        env.IDENTITY_STORE === undefined
          ? null
          : identityStoreGrantsLive(env.IDENTITY_STORE.connectionString, ctx),
    });
    if (grantsLive !== null) return grantsLive;
  }
  if (pathname === UTS_BOT_TOKEN_PATH) {
    return await handleBotTokenRequest(request, botTokenDeps(env, ctx, config, mintOf()));
  }
  if (pathname === UTS_INTERNAL_BOT_ACCOUNT_PATH) {
    const binding = identityStoreBinding(env);
    return await handleInternalBotAccount(
      request,
      mintOf().serviceTokens,
      binding.kind === 'ready'
        ? bot => ensureInternalBotAccount(binding.connectionString, ctx, config.environment, bot)
        : null
    );
  }
  if (pathname === UTS_SANDBOX_GRANT_PATH || pathname === UTS_SANDBOX_TOKEN_PATH) {
    const sandbox = await handleSandboxRequest(
      request,
      pathname,
      sandboxRouteDeps(env, ctx, config, mintOf(), lightPorts())
    );
    if (sandbox !== null) return sandbox;
  }
  if (pathname === UTS_RUNTIME_HANDLE_PATH || pathname === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
    const binding = identityStoreBinding(env);
    return await handleRuntimeHandleRequest(request, {
      config,
      context: ctx,
      callers: mintOf().serviceTokens,
      connectionString: binding.kind === 'ready' ? binding.connectionString : null,
      ports: lightPorts(),
    });
  }
  if (pathname === UTS_PREVIEW_SESSION_PATH || pathname === UTS_PREVIEW_SESSION_VERIFY_PATH) {
    const binding = identityStoreBinding(env);
    return await handlePreviewSessionRequest(request, {
      config,
      context: ctx,
      callers: mintOf().serviceTokens,
      connectionString: binding.kind === 'ready' ? binding.connectionString : null,
      ports: lightPorts(),
    });
  }
  if (pathname === SESSION_INGEST_RUNTIME_TOKEN_PATH) {
    return await handleRuntimeTokenRequest(
      request,
      runtimeTokenDeps(env, ctx, config, mintOf(), lightPorts())
    );
  }
  if (pathname === UTS_WORKFLOW_GRANTS_PATH) {
    return await handleWorkflowGrantRequest(
      request,
      pathname,
      workflowGrantDeps(env, ctx, config, mintOf(), lightPorts())
    );
  }
  if (pathname === UTS_WORKFLOW_TOKENS_PATH) {
    return await handleWorkflowTokenRequest(
      request,
      workflowTokenDeps(env, ctx, config, mintOf(), lightPorts())
    );
  }
  if (pathname === UTS_FACTORY_WORKFLOW_VERIFY_PATH) {
    return await handleFactoryWorkflowVerifyRequest(
      request,
      workflowGrantServiceDeps(env, ctx, config, mintOf(), lightPorts())
    );
  }
  if (
    pathname === UTS_FACTORY_WORKFLOW_RECOVER_PATH ||
    pathname === UTS_FACTORY_WORKFLOW_REVOKE_PATH
  ) {
    return await handleFactoryWorkflowManageRequest(
      request,
      pathname === UTS_FACTORY_WORKFLOW_RECOVER_PATH ? 'recover' : 'revoke',
      {
        ...workflowGrantServiceDeps(env, ctx, config, mintOf(), lightPorts()),
        publish: feedPublisher(env, config, ctx),
      }
    );
  }
  if (pathname === UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH) {
    return await handleWorkflowGrantMigrateGitForgeRequest(
      request,
      workflowGrantServiceDeps(env, ctx, config, mintOf(), lightPorts())
    );
  }
  if (pathname === UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH) {
    // The revoke handler never reads scopes or policies: build only the deps it names, so
    // this route constructs no unused workflow policies.
    return await handleWorkflowGrantMigrateGitForgeRevokeRequest(request, {
      config,
      callers: mintOf().serviceTokens,
      grants: workflowMigrationGrants(env, ctx, config, mintOf(), lightPorts()),
      publish: feedPublisher(env, config, ctx),
    });
  }
  const bitbucketRevoke = BITBUCKET_REVOKE_PATHS.get(pathname);
  if (bitbucketRevoke !== undefined) {
    return await handleBitbucketGrantRevoke(
      request,
      {
        ...workflowTokenDeps(env, ctx, config, mintOf(), lightPorts()),
        publish: feedPublisher(env, config, ctx),
      },
      bitbucketRevoke
    );
  }
  if (pathname === UTS_WORK_GRANT_DERIVE_PATH) {
    const connectionString = readyStore(env);
    if (connectionString === null) return temporarilyUnavailable();
    return await handleWorkSourceDerive(request, {
      config,
      callers: mintOf().serviceTokens,
      store: workSources(connectionString, ctx, lightPorts(), {
        personalDomainSsoMode: config.personalDomainSsoMode,
      }),
      validateLink: workGrantLinkValidator(env.STS, config, ctx, () =>
        brokerProofFromEnv(env, 'uts', config.environment)
      ),
    });
  }
  if (pathname === UTS_KEYS_REVOKE_KID_PATH) {
    const setup = operatorRouteSetup(env, ctx, config, UTS_KEYS_REVOKE_KID_SCOPE);
    if (setup instanceof Response) return setup;
    return await handleRevokeKid(request, {
      callers: mintOf().serviceTokens,
      staff: setup.staff,
      removeKid: async kid => {
        const signer = signerOfSignerKid(kid);
        if (signer === null) return { status: 'unknown_kid' };
        // A signer object that never answers must not hold the emergency route open: after
        // 5 seconds the race rejects, `handleRevokeKid` logs it and answers its retryable 503,
        // and a retry is safe because `removeKid` answers the same removal receipt. A late
        // rejection of the abandoned call is observed here so it can never surface unhandled.
        const auth = doRpcAuthParam(
          await mintDoRpcAuth(env, config, ctx, {
            class: UTS_SIGNER_DO_CLASS,
            method: 'removeKid',
            object: signerRpcIdentity(config, signer),
          })
        );
        if (auth === 'unavailable') return { status: 'unavailable' };
        const removal = getSignerStub(env, config, signer).removeKid(kid, auth);
        void removal.catch(() => undefined);
        const deadline = Promise.withResolvers<never>();
        const timer = setTimeout(
          () => deadline.reject(new Error('signer removeKid timed out')),
          5_000
        );
        try {
          return await Promise.race([removal, deadline.promise]);
        } finally {
          clearTimeout(timer);
        }
      },
      evictOidcKid: kid => evictOidcKidFromShards(env, config, ctx, kid),
      record: (kid, removal, staff) =>
        withIdentityStore(
          setup.operatorConnectionString,
          ctx,
          store =>
            store.transaction(tx =>
              recordKidRevocation(tx, {
                environment: config.environment,
                kid,
                removal,
                accountId: staff.accountId,
                sessionId: staff.sessionId,
              })
            ),
          { connectionTimeoutMillis: 5_000 }
        ),
      publish: setup.publish,
    });
  }

  if (pathname === UTS_RECOVERY_CLEAR_PATH) {
    const setup = operatorRouteSetup(env, ctx, config, UTS_RECOVERY_CLEAR_SCOPE);
    if (setup instanceof Response) return setup;
    return await handleClearCredentialRecovery(request, {
      callers: mintOf().serviceTokens,
      staff: setup.staff,
      record: input =>
        withIdentityStore(
          setup.operatorConnectionString,
          ctx,
          store =>
            clearCredentialRecovery(store, {
              environment: config.environment,
              subject: input.subject,
              operationId: input.operationId,
              sourceVersion: input.sourceVersion,
              accountId: input.actor.accountId,
              sessionId: input.actor.sessionId,
            }),
          { connectionTimeoutMillis: 5_000 }
        ),
      publish: setup.publish,
    });
  }

  if (pathname === UTS_WORK_GRANT_REVOKE_PATH) {
    const connectionString = readyStore(env);
    if (connectionString === null) return temporarilyUnavailable();
    return await handleWorkSourceRevoke(request, {
      config,
      callers: mintOf().serviceTokens,
      store: workSources(connectionString, ctx, lightPorts(), {
        personalDomainSsoMode: config.personalDomainSsoMode,
      }),
      publish: feedPublisher(env, config, ctx),
      validateWebRevocation: workGrantLinkValidator(env.STS, config, ctx, () =>
        brokerProofFromEnv(env, 'uts', config.environment)
      ),
      revokeGitForgeGrant: (grantId: string, scope: string) =>
        revokeGitForgeGrant(connectionString, ctx, config.environment, grantId, scope),
    });
  }
  if (isAccountPath(pathname)) {
    const account = accountDeps(env, ctx, config, secrets, mintOf());
    if (account !== null) {
      const response = await handleAccountRequest(request, pathname, account);
      if (response !== null) return response;
    }
  }
  if (prefersHtml(request) && !isMachinePath(pathname)) {
    const appOrigin = appOriginOf(config.environment);
    const home =
      appOrigin === null
        ? ''
        : `\n<p><a class="button" href="${escapeHtml(appOrigin)}">Return to Kilo</a></p>`;
    const response = page(
      'Page not found',
      'message',
      `<p>Page not found. Check the address and try again.</p>${home}`,
      404
    );
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Vary', 'Accept, Sec-Fetch-Mode');
    return response;
  }
  return jsonResponse({ error: 'not_found' }, 404, { Vary: 'Accept, Sec-Fetch-Mode' });
}
