import { serveUtsFavicon } from './favicon';
import { handleDiscordStream } from './tickets/discord-stream';
import {
  DISCORD_RUN_STREAM_PATHS,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  SESSION_INGEST_RUNTIME_TOKEN_PATH,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_AUTHORIZATION_SERVER_METADATA_PATH,
  UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH,
  UTS_BOT_RUNTIME_ISSUE_PATH,
  UTS_BOT_TOKEN_PATH,
  UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH,
  UTS_INTERNAL_BOT_ACCOUNT_PATH,
  UTS_BOT_KEY_LOOKUP_PATH,
  UTS_PAT_LOOKUP_PATH,
  UTS_ORGANIZATION_AUTHORITY_HOLD_PATH,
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
  UTS_WORKFLOW_TOKENS_PATH,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { shardAccessTokenKeys } from './account/bearer';
import {
  handleAccountCheckRequest,
  primaryAccountEmailCheck,
  primaryMailboxReservationCheck,
  replicaAccountCheck,
} from './account/check';
import { handleGrantsLiveRequest, identityStoreGrantsLive } from './grants/live';
import { isBrowserSessionPath } from './bff/routes';
import { webClientKeys } from './bff/client-auth';
import { type HandleWindows } from './bff/limits';
import { webClientUnavailable } from './bff/responses';
import { type AccountDeps, handleAccountRequest } from './account/routes';
import { identityStoreAccount } from './account/store';
import { withIdentityStore } from './db/client';
import {
  patLookupsInFlight,
  readConfig,
  runtimeDelegationSurface,
  type Env,
  type UtsConfig,
} from './env';
import { identityStoreBinding } from './grants/binding';
import { authorizationServerMetadata } from './metadata/authorization-server';
import { protectedResourceMetadata } from './metadata/protected-resource';
import { type HandoffChoice, handleOAuthRequest, oauthService } from './oauth/routes';
import type { RecordMintCompletion } from './oauth/token-endpoint';
import { handleBotKeyLookup, handlePatLookup } from './pat/http';
import { botKeyLastUsedTouch, patLastUsedTouch } from './pat/last-used';
import {
  UNSERVED_RETRY_SECONDS,
  identityStoreBotKeyLookup,
  identityStorePatLookup,
  lookupBotKeyHash,
  lookupPatHash,
  patStoreBinding,
} from './pat/lookup';
import { jsonResponse } from './responses';
import { feedPublisher } from './revocation/publish';
import type { ScopeRegistry } from './scopes/policy';
import { type CredentialNotices, credentialNotices } from './notices/credential';
import { noticesAccess } from './notices/store';
import { type UtsSecrets, requestSecrets } from './secrets';
import { noticeEmailTransport, platformFetch } from './signin/email/delivery';
import type { SignInMailer } from './signin/email/mailer';
import { mailSettingsFor } from './signin/providers/config';
import {
  BULK_HEARTBEAT_PATH,
  BULK_READINESS_PATH,
  bulkReadinessDeps,
} from './subjects/bulk-readiness';
import { accountImportDeps, subjectDeps } from './subjects/deps';
import { organizationAuthorityHold } from './subjects/organization-authority-hold';
import { importContinuityFor } from './subjects/import-continuity';
import { handleInternalRequest } from './subjects/routes';
import { selectedOrganizationMcpCurrent } from './subjects/selected-organization-mcp';
import { selectedOrganizationMobileCurrent } from './subjects/selected-organization';
import type { ServiceTokenVerifier } from './subjects/service-tokens';
import type { MetadataFetcher } from './third-party/metadata';
import { type SignerAccess, signerAccess } from './token/mint';
import { WORKTREE_GRANT_PATH } from '@kilocode/worker-utils/worktree-runtime-grant';
import { SIDEBAR_GRANT_PATH } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { handleRuntimeDelegation } from './exchange/delegation-route';
import { botRuntimeDelegations, issueBotRuntime } from './exchange/bot-runtime';
import { handleWorktreeRuntimeGrant } from './exchange/worktree-runtime';
import { handleWorkspaceSidebarGrant } from './exchange/workspace-sidebar';
import { temporarilyUnavailable } from './oauth/errors';
import type { StsCallerVerifier } from './exchange/endpoint';
import { newExchangeWindows } from './exchange/limits';
import { MANAGER_JWKS_PATH } from './manager/config';
import { managerKeySet } from './manager/key-set';
import { deployedStsCallers } from './sts-callers';
import { botTokenPolicies } from './bot-token/policy';
import { type BotTokenDeps, handleBotTokenRequest } from './bot-token/route';
import { botTokenAccess } from './bot-token/store';
import { ensureInternalBotAccount, handleInternalBotAccount } from './bot-token/ci-account';
import { handleSandboxRequest, type SandboxRouteDeps, type SandboxRoutes } from './sandbox/routes';
import { sandboxGrantAccess } from './sandbox/store';
import { type RuntimeTokenDeps, handleRuntimeTokenRequest } from './session-ingest-runtime/route';
import { runtimeTokenStore } from './session-ingest-runtime/store';
import { workflowTokenPolicies } from './workflow-grants/policy';
import {
  type WorkflowGrantDeps,
  type WorkflowTokenDeps,
  handleBitbucketWorkspaceAccessTokenGrantRevoke,
  handleBitbucketCodeReviewGrantRevoke,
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
  runtimeDelegationCallers?: ServiceTokenVerifier;
  metadataFetcher: MetadataFetcher;
  stsCallers: StsCallerVerifier | null;
  recordMintCompletion?: RecordMintCompletion;
};

/** The deployed options; the STS checks need the request's context (`deployedStsCallers`). */
const DEPLOYED: Omit<MintOptions, 'serviceTokens' | 'botTokenCallers' | 'stsCallers'> = {
  authorizationHandoff: null,
  signer: null,
  scopes: utsScopeEntry,
  recordingMailer: null,
  metadataFetcher: (url, init) => fetch(url, init),
};

/**
 * The personal Cloud Agent history hydrate scope is registered but issued only while
 * `UTS_HISTORY_HYDRATE_ISSUANCE === 'true'`. The overlay hides exactly that one scope from the
 * existing authorize and token checks; every other entry answers as the deployed registry does.
 */
const HISTORY_HYDRATE_SCOPE = 'kilo-api:cloud-agent.session-history.hydrate';

export function deployedScopeRegistry(env: Env): ScopeRegistry {
  if (env.UTS_HISTORY_HYDRATE_ISSUANCE === 'true') return utsScopeEntry;
  return scope => (scope === HISTORY_HYDRATE_SCOPE ? null : utsScopeEntry(scope));
}

const delegationWindows = {
  issue: newExchangeWindows(),
  renew: newExchangeWindows(),
  revoke: newExchangeWindows(),
};
/** The workflow-grant create route's per-handle call windows, per isolate (src/bff/limits.ts). */
const workflowWindows: HandleWindows = new Map();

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
    sign: mint.signer ?? signerAccess(env, config),
    mint:
      policies.status === 'on'
        ? {
            status: 'on',
            policies: policies.policies,
            store: binding.kind === 'ready' ? botTokenAccess(binding.connectionString, ctx) : null,
          }
        : policies,
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
}

/**
 * The sandbox grant routes (src/sandbox/), off unless `UTS_SANDBOX_GRANT_ROUTES` is `on`. The
 * caller allow-list is the STS admission of their two scopes, which admits only the Cloud Agent
 * workload; production's internal list is empty until its activation.
 */
function sandboxRouteDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions
): SandboxRoutes {
  if (env.UTS_SANDBOX_GRANT_ROUTES !== 'on') return { status: 'off' };
  const binding = identityStoreBinding(env);
  const deps: SandboxRouteDeps = {
    config,
    callers: mint.serviceTokens,
    sign: mint.signer ?? signerAccess(env, config),
    grants: binding.kind === 'ready' ? sandboxGrantAccess(binding.connectionString, ctx) : null,
    publish: feedPublisher(env, config, ctx),
    now: () => Date.now(),
  };
  return { status: 'on', deps };
}

/**
 * The runtime Session Ingest mint (src/session-ingest-runtime/), off unless
 * `UTS_SESSION_INGEST_RUNTIME_MINT` is `on`. Its store waits for the identity store's primary
 * config; until then a call from the runtime workload answers 503.
 */
function runtimeTokenDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions
): RuntimeTokenDeps {
  const binding = identityStoreBinding(env);
  return {
    config,
    callers: mint.botTokenCallers,
    sign: mint.signer ?? signerAccess(env, config),
    mint:
      env.UTS_SESSION_INGEST_RUNTIME_MINT === 'on'
        ? {
            status: 'on',
            store:
              binding.kind === 'ready' ? runtimeTokenStore(binding.connectionString, ctx) : null,
          }
        : { status: 'off' },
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
  mint: MintOptions
): WorkflowGrantDeps {
  const binding = identityStoreBinding(env);
  return {
    config,
    keys: () => webClientKeys(env),
    grants: binding.kind === 'ready' ? workflowGrantAccess(binding.connectionString, ctx) : null,
    ...(env.UTS_WORK_SOURCES === 'on' && config.environment !== 'staging'
      ? {
          workSources: binding.kind === 'ready' ? workSources(binding.connectionString, ctx) : null,
        }
      : {}),
    scopes: mint.scopes,
    policies: workflowTokenPolicies(env, mint.scopes),
    windows: workflowWindows,
    now: Date.now,
  };
}

/** The unattended workflow-token mint; the same policies gate it and narrow the caller. */
function workflowTokenDeps(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  mint: MintOptions
): WorkflowTokenDeps {
  const binding = identityStoreBinding(env);
  return {
    config,
    callers: mint.botTokenCallers,
    scopes: mint.scopes,
    sign: mint.signer ?? signerAccess(env, config),
    grants: binding.kind === 'ready' ? workflowGrantAccess(binding.connectionString, ctx) : null,
    policies: workflowTokenPolicies(env, mint.scopes),
    nowSeconds: () => Math.floor(Date.now() / 1000),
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
  secrets: () => Promise<UtsSecrets>
): AccountDeps | null {
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return null;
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
      withIdentityStore(binding.connectionString, ctx, store => work(identityStoreAccount(store))),
    keys: shardAccessTokenKeys(env, config),
    notices,
    publish: feedPublisher(env, config, ctx),
    context: ctx,
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
}

/**
 * The mint Worker's fetch handler. Placement runs it next to the identity store's primary, which
 * applies to fetch handlers only, not to RPC methods or named entrypoints (design 5.2). It serves
 * the issuer metadata; the OAuth endpoints, the sign-in pages, the device grant and the tickets
 * once the identity store is bound (src/oauth/routes.ts); the `/internal/` routes of the web app's
 * outbox (src/subjects/routes.ts), which answer 503 until the identity store exists; the bot-token
 * mint (src/bot-token/route.ts), off unless `BOT_TOKEN_POLICIES` lists policies; and the
 * account API once its identity-store config is bound. The Gateway uses the scoped HTTPS PAT
 * lookup; local Worker verifiers use the `PatLookup` entrypoint.
 * `SignerKeys` and `SubjectRevocation` are available only as Worker entrypoints.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  options: MintOptions | null = null
): Promise<Response> {
  const config = readConfig(env);
  const { pathname } = new URL(request.url);
  const favicon = serveUtsFavicon(request.method, pathname);
  if (favicon !== null) return favicon;
  if (pathname === UTS_PAT_LOOKUP_PATH) {
    return await handlePatLookup(request, {
      environment: config.environment,
      callers: deployedStsCallers(config, ctx).patLookupCallers,
      lookup: async (hash, target) => {
        const binding = patStoreBinding(env);
        if (binding.kind === 'unprovisioned') {
          return { status: 'unavailable', retryAfterSeconds: UNSERVED_RETRY_SECONDS };
        }
        return await lookupPatHash(
          hash,
          identityStorePatLookup(binding.connectionString, ctx, target),
          patLookupsInFlight(env)
        );
      },
      touch: patLastUsedTouch(env, ctx),
    });
  }
  if (pathname === UTS_BOT_KEY_LOOKUP_PATH) {
    return await handleBotKeyLookup(request, {
      environment: config.environment,
      callers: deployedStsCallers(config, ctx).patLookupCallers,
      lookup: async (hash, target) => {
        const binding = patStoreBinding(env);
        if (binding.kind === 'unprovisioned') {
          return { status: 'unavailable', retryAfterSeconds: UNSERVED_RETRY_SECONDS };
        }
        return await lookupBotKeyHash(
          hash,
          identityStoreBotKeyLookup(binding.connectionString, ctx, target),
          patLookupsInFlight(env)
        );
      },
      touch: botKeyLastUsedTouch(env, ctx),
    });
  }
  const mint = options ?? {
    ...DEPLOYED,
    scopes: deployedScopeRegistry(env),
    ...deployedStsCallers(
      config,
      ctx,
      undefined,
      env.UTS_WEB_AUTHORITY_CALLERS === 'on',
      env.UTS_SANDBOX_GRANT_ROUTES === 'on'
    ),
  };
  if (pathname === MANAGER_JWKS_PATH) {
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    return await managerKeySet(env, config);
  }
  const discordStreamPath = Object.keys(DISCORD_RUN_STREAM_PATHS).find(
    (path): path is keyof typeof DISCORD_RUN_STREAM_PATHS => path === pathname
  );
  if (discordStreamPath) {
    if (env.UTS_DISCORD_RUN_STREAMS !== 'on') return new Response(null, { status: 404 });
    const binding = identityStoreBinding(env);
    if (binding.kind !== 'ready') return temporarilyUnavailable();
    return handleDiscordStream(
      request,
      discordStreamPath,
      config,
      binding.connectionString,
      ctx,
      mint.serviceTokens,
      botRuntimeLinkValidator(env.STS, config, ctx)
    );
  }

  const secrets = requestSecrets(env, config, ctx);
  const mobileOrgPendingEnabled = env.UTS_MOBILE_ORG_PENDING_INTERACTIONS_MODE === 'on';
  const mcpOrgPendingEnabled = env.UTS_MCP_ORG_PENDING_INTERACTIONS_MODE === 'on';
  const oauth = oauthService(
    env,
    ctx,
    config,
    {
      ...mint,
      scopes(scope) {
        if (scope === KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE && !mobileOrgPendingEnabled) {
          return null;
        }
        if (
          (scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE ||
            scope === KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE) &&
          !mcpOrgPendingEnabled
        ) {
          return null;
        }
        return mint.scopes(scope);
      },
    },
    secrets
  );
  const delegationOperation =
    pathname === UTS_RUNTIME_DELEGATION_PATHS.renew
      ? 'renew'
      : pathname === UTS_RUNTIME_DELEGATION_PATHS.revoke
        ? 'revoke'
        : null;
  const botIssue = pathname === UTS_BOT_RUNTIME_ISSUE_PATH;
  if (botIssue || delegationOperation !== null) {
    const surface = runtimeDelegationSurface(env, config.environment);
    const botEnabled = surface.botIssue;
    const automationEnabled =
      surface.runtime &&
      env.UTS_WORK_SOURCES === 'on' &&
      env.UTS_AUTOMATION_RUNTIME_DELEGATIONS === 'on' &&
      config.environment !== 'staging';
    const workspaceRuntimeEnabled = botEnabled || automationEnabled;
    if (botIssue ? !workspaceRuntimeEnabled : !surface.runtime && !surface.botStore) {
      return jsonResponse({ error: 'not_found' }, 404);
    }
    if (oauth.kind !== 'ready') return temporarilyUnavailable();
    const needsBotStore =
      surface.botStore ||
      automationEnabled ||
      (delegationOperation === 'revoke' && surface.workspaceRevoke);
    const binding = needsBotStore ? identityStoreBinding(env) : null;
    const botRuntime =
      binding?.kind === 'ready'
        ? {
            config,
            store: botRuntimeDelegations(binding.connectionString, ctx, automationEnabled),
            validateLink: botEnabled
              ? botRuntimeLinkValidator(env.STS, config, ctx)
              : async () => 'invalid' as const,
            ...(automationEnabled
              ? {
                  validateAutomation: automationRuntimeLinkValidator(
                    env.STS,
                    config,
                    ctx,
                    env.WEBHOOK_RUNTIME_ADMISSION
                  ),
                }
              : {}),
            publish: feedPublisher(env, config, ctx),
            sign: oauth.deps.sign,
          }
        : undefined;
    if (needsBotStore && botRuntime === undefined) return temporarilyUnavailable();
    const runtime = oauth.deps.exchange?.runtime;
    if (botIssue) {
      const keys = oauth.deps.exchange?.keys;
      if (botRuntime === undefined || runtime === undefined || keys === undefined)
        return temporarilyUnavailable();
      return await issueBotRuntime(request, botRuntime, {
        callers: mint.serviceTokens,
        keys,
        allowBot: botEnabled,
        pepper: runtime.pepper,
        now: Date.now,
        windows: delegationWindows.issue,
      });
    }
    if (delegationOperation !== null) {
      return await handleRuntimeDelegation(request, delegationOperation, {
        config,
        callers: mint.runtimeDelegationCallers,
        runtime,
        ...(botRuntime === undefined ? {} : { botRuntime }),
        botRenewalEnabled: workspaceRuntimeEnabled,
        sign: oauth.deps.sign,
        now: Date.now,
        windows: delegationWindows[delegationOperation],
      });
    }
  }
  if (pathname === WORKTREE_GRANT_PATH || pathname === SIDEBAR_GRANT_PATH) {
    const worktree = pathname === WORKTREE_GRANT_PATH;
    const enabled = worktree ? env.UTS_WORKTREE_RUNTIME_GRANTS : env.UTS_WORKSPACE_SIDEBAR_GRANTS;
    if (enabled !== 'on') {
      return jsonResponse({ error: 'not_found' }, 404);
    }
    const binding = identityStoreBinding(env);
    const callers = mint.runtimeDelegationCallers;
    if (oauth.kind !== 'ready' || binding.kind !== 'ready' || !oauth.deps.exchange || !callers) {
      return temporarilyUnavailable();
    }
    const handleGrant = worktree ? handleWorktreeRuntimeGrant : handleWorkspaceSidebarGrant;
    return await handleGrant(request, {
      callers,
      keys: oauth.deps.exchange.keys,
      sign: oauth.deps.sign,
      config,
      connectionString: binding.connectionString,
      ctx,
    });
  }
  if (pathname === UTS_AUTHORIZATION_SERVER_METADATA_PATH) {
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    const webClientReady =
      oauth.kind === 'ready' && (await oauth.deps.web.keys()).status === 'ready';
    const device = oauth.kind === 'ready' ? (await oauth.deps.secretDeps()).device.status : 'off';
    // Without a usable STS bundle the device grant's state is unknown: the answer leaves it out and
    // is not cached, so the next read lists it again once the bundle is back.
    return jsonResponse(
      authorizationServerMetadata(config, oauth, webClientReady, device === 'served'),
      200,
      { 'Cache-Control': device === 'unavailable' ? 'no-store' : 'public, max-age=300' }
    );
  }
  const account = accountDeps(env, ctx, config, secrets);
  if (pathname === UTS_PROTECTED_RESOURCE_METADATA_PATH && account !== null) {
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    return jsonResponse(protectedResourceMetadata(config), 200, {
      'Cache-Control': 'public, max-age=300',
    });
  }
  if (oauth.kind === 'ready') {
    const response = await handleOAuthRequest(request, pathname, oauth.deps);
    if (response !== null) return response;
  } else if (isBrowserSessionPath(pathname)) {
    // The web BFF reads this as "not yet", never as "no such session".
    return webClientUnavailable();
  }
  const canary = {
    environment: config.environment,
    appUserId: env.UTS_ACCOUNT_IMPORT_CANARY_ID ?? null,
  };
  const importContinuity = importContinuityFor(env, config, secrets);
  const webAccountCopyEnabled =
    config.webBrowserSignIn === true || env.UTS_WEB_ACCOUNT_COPY === 'on';
  const internal = await handleInternalRequest(request, pathname, {
    authoritySyncEnabled: env.UTS_AUTHORITY_SYNC_MODE === 'on',
    webAccountCopyEnabled,
    credentialRemovalEnabled:
      webAccountCopyEnabled || env.UTS_CREDENTIAL_REMOVAL_SYNC_MODE === 'on',
    authorityHoldEnabled: env.UTS_AUTHORITY_HOLD_MODE === 'on',
    bulkRequested: env.UTS_ACCOUNT_IMPORT_BULK_RECEIVER === 'on',
    readinessRequested:
      env.UTS_ACCOUNT_IMPORT_BULK_RECEIVER === 'on' ||
      env.UTS_ORGANIZATION_AUTHORITY_HOLD_MODE === 'on',
    organizationHold:
      pathname === UTS_ORGANIZATION_AUTHORITY_HOLD_PATH
        ? organizationAuthorityHold(env, ctx, config)
        : undefined,
    selectedOrganizationMcpCurrent:
      mcpOrgPendingEnabled && pathname === UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH
        ? selectedOrganizationMcpCurrent(env, ctx)
        : undefined,
    selectedOrganizationMobileCurrent:
      mobileOrgPendingEnabled && pathname === UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH
        ? selectedOrganizationMobileCurrent(env, ctx)
        : undefined,
    bulk:
      pathname === UTS_ACCOUNT_IMPORT_PATH ||
      pathname === BULK_READINESS_PATH ||
      pathname === BULK_HEARTBEAT_PATH
        ? bulkReadinessDeps(env, config, ctx, importContinuity)
        : null,
    importSsoPolicyEnabled: env.UTS_ACCOUNT_IMPORT_SSO_POLICY_MODE === 'on',
    exactReplayEnabled: config.webBrowserSignIn === true,
    serviceTokens: mint.serviceTokens,
    canary,
    subjects: subjectDeps(env, ctx, config),
    importSubjects:
      pathname === UTS_ACCOUNT_IMPORT_PATH
        ? accountImportDeps(env, ctx, config, importContinuity)
        : null,
    readImportContinuity: importContinuity.read,
  });
  if (internal !== null) return internal;
  const replica = env.IDENTITY_STORE_REPLICA;
  const accountCheck = await handleAccountCheckRequest(request, pathname, {
    serviceTokens: mint.serviceTokens,
    canary,
    check: replica === undefined ? null : replicaAccountCheck(replica.connectionString, ctx),
    emailExists:
      webAccountCopyEnabled && env.IDENTITY_STORE
        ? primaryAccountEmailCheck(env.IDENTITY_STORE.connectionString, ctx)
        : undefined,
    emailReserved:
      webAccountCopyEnabled && env.IDENTITY_STORE
        ? primaryMailboxReservationCheck(env.IDENTITY_STORE.connectionString, ctx)
        : undefined,
  });
  if (accountCheck !== null) return accountCheck;
  const grantsLive = await handleGrantsLiveRequest(request, pathname, {
    serviceTokens: mint.serviceTokens,
    read:
      env.IDENTITY_STORE === undefined
        ? null
        : identityStoreGrantsLive(env.IDENTITY_STORE.connectionString, ctx),
  });
  if (grantsLive !== null) return grantsLive;
  if (pathname === UTS_BOT_TOKEN_PATH) {
    return await handleBotTokenRequest(request, botTokenDeps(env, ctx, config, mint));
  }
  if (pathname === UTS_INTERNAL_BOT_ACCOUNT_PATH) {
    const binding = identityStoreBinding(env);
    return await handleInternalBotAccount(
      request,
      env.UTS_INTERNAL_BOT_ENSURE_MODE,
      mint.serviceTokens,
      binding.kind === 'ready'
        ? bot => ensureInternalBotAccount(binding.connectionString, ctx, config.environment, bot)
        : null
    );
  }
  if (pathname === UTS_SANDBOX_GRANT_PATH || pathname === UTS_SANDBOX_TOKEN_PATH) {
    const sandbox = await handleSandboxRequest(
      request,
      pathname,
      sandboxRouteDeps(env, ctx, config, mint)
    );
    if (sandbox !== null) return sandbox;
  }
  if (pathname === UTS_RUNTIME_HANDLE_PATH || pathname === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
    if (env.UTS_SANDBOX_GRANT_ROUTES !== 'on') return jsonResponse({ error: 'not_found' }, 404);
    const binding = identityStoreBinding(env);
    return await handleRuntimeHandleRequest(request, {
      config,
      context: ctx,
      callers: mint.serviceTokens,
      connectionString: binding.kind === 'ready' ? binding.connectionString : null,
    });
  }
  if (pathname === UTS_PREVIEW_SESSION_PATH || pathname === UTS_PREVIEW_SESSION_VERIFY_PATH) {
    if (env.UTS_PREVIEW_SESSION_ROUTES !== 'on') return jsonResponse({ error: 'not_found' }, 404);
    const binding = identityStoreBinding(env);
    return await handlePreviewSessionRequest(request, {
      config,
      context: ctx,
      callers: mint.serviceTokens,
      connectionString: binding.kind === 'ready' ? binding.connectionString : null,
    });
  }
  if (pathname === SESSION_INGEST_RUNTIME_TOKEN_PATH) {
    return await handleRuntimeTokenRequest(request, runtimeTokenDeps(env, ctx, config, mint));
  }
  if (pathname === UTS_WORKFLOW_GRANTS_PATH) {
    return await handleWorkflowGrantRequest(
      request,
      pathname,
      workflowGrantDeps(env, ctx, config, mint)
    );
  }
  if (pathname === UTS_WORKFLOW_TOKENS_PATH) {
    return await handleWorkflowTokenRequest(request, workflowTokenDeps(env, ctx, config, mint));
  }
  if (pathname === UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH) {
    return await handleBitbucketWorkspaceAccessTokenGrantRevoke(request, {
      ...workflowTokenDeps(env, ctx, config, mint),
      publish: feedPublisher(env, config, ctx),
    });
  }
  if (pathname === UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH) {
    return await handleBitbucketCodeReviewGrantRevoke(request, {
      ...workflowTokenDeps(env, ctx, config, mint),
      publish: feedPublisher(env, config, ctx),
    });
  }
  if (pathname === UTS_WORK_GRANT_DERIVE_PATH && env.UTS_WORK_SOURCES === 'on') {
    const binding = identityStoreBinding(env);
    if (binding.kind !== 'ready') return temporarilyUnavailable();
    return await handleWorkSourceDerive(request, {
      config,
      callers: mint.serviceTokens,
      store: workSources(binding.connectionString, ctx),
      validateLink: workGrantLinkValidator(env.STS, config, ctx),
      securityEnabled: env.UTS_SECURITY_WORK_GRANTS === 'on',
    });
  }
  if (pathname === UTS_WORK_GRANT_REVOKE_PATH && env.UTS_WORK_SOURCES === 'on') {
    const binding = identityStoreBinding(env);
    if (binding.kind !== 'ready') return temporarilyUnavailable();
    return await handleWorkSourceRevoke(request, {
      config,
      callers: mint.serviceTokens,
      store: workSources(binding.connectionString, ctx),
      publish: feedPublisher(env, config, ctx),
      validateWebRevocation: workGrantLinkValidator(env.STS, config, ctx),
      revokeGitForgeGrant: (grantId: string, scope: string) =>
        revokeGitForgeGrant(binding.connectionString, ctx, config.environment, grantId, scope),
    });
  }
  if (account !== null) {
    const response = await handleAccountRequest(request, pathname, account);
    if (response !== null) return response;
  }
  return jsonResponse({ error: 'not_found' }, 404);
}
