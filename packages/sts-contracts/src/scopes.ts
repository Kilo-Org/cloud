import { LOCAL_SERVICE_HOST } from './issuers';
import { AudienceSchema, ScopeSchema, scopeAudience } from './token';
import {
  STS_INTERNAL_READ_PROXY_AXIOM_READ,
  STS_INTERNAL_READ_PROXY_BILLING_READ,
  STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
  STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
  STS_INTERNAL_READ_PROXY_POSTHOG_READ,
  STS_INTERNAL_READ_PROXY_PYLON_READ,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
} from './internal-read-proxy';
import {
  AI_ATTRIBUTION_AUDIENCE,
  PAGES_AUDIENCE,
  PAGES_DEV_AUDIENCE,
  STS_GITHUB_EGRESS_GIT_AUDIENCE,
  STS_GITHUB_EGRESS_GIT_SCOPES,
  STS_GITHUB_EGRESS_REST_AUDIENCE,
  STS_GITHUB_EGRESS_REST_SCOPES,
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  STS_KILO_CHAT_SANDBOX_DESTROY,
  STS_SESSION_INGEST_RPC_CLOUD_AGENT,
  STS_SECRET_CRUD,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_API_CREDENTIALS_REVOKE,
  STS_UTS_AUTHORITY_SYNC,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_BOT_TOKEN_MINT,
  STS_UTS_BROWSER_SESSIONS_END,
  STS_UTS_CI_BOT_ACCOUNT_PROVISION,
  STS_UTS_DELEGATION_RENEW,
  STS_UTS_DEVICE_SESSIONS_END,
  STS_UTS_DISCORD_STREAM_ISSUE,
  STS_UTS_DISCORD_STREAM_REDEEM,
  STS_UTS_DISCORD_STREAM_REGISTER,
  STS_UTS_FEED_REVOCATION_READ,
  STS_UTS_FEED_WIDGET_READ,
  STS_UTS_GRANTS_LIVE_READ,
  STS_UTS_KEYS_REVOKE_KID,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_PREVIEW_SESSION_ISSUE,
  STS_UTS_PREVIEW_SESSION_VERIFY,
  STS_UTS_RECOVERY_CLEAR,
  STS_UTS_RUNTIME_HANDLE_ISSUE,
  STS_UTS_RUNTIME_HANDLE_VERIFY,
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_TOKEN_MINT,
  STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT,
  STS_UTS_SIGNUP_JA4_WRITE,
  STS_UTS_SUBJECTS_REVOKE,
  STS_UTS_TICKETS_REDEEM,
  STS_UTS_TOKEN_EXCHANGE,
  STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE,
  STS_UTS_WORKFLOW_GRANT_VERIFY,
  STS_UTS_FACTORY_WORKFLOW_MANAGE,
  STS_UTS_WORKFLOW_TOKEN_MINT,
  STS_UTS_WORK_GRANT_DERIVE,
  STS_UTS_WORK_GRANT_REVOKE,
  STS_UTS_WORK_GRANT_RUNTIME,
  STS_WEB_BOT_LINK_VALIDATE,
  STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE,
  STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
  STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE,
  STS_WEB_UTS_ORGS_LIST,
  STS_WEB_UTS_SIGN_IN_CREATE,
  STS_WEB_UTS_SIGN_IN_LINK,
  STS_WEB_UTS_SIGN_IN_RESOLVE,
  STS_WEB_UTS_SSO_RESOLVE,
  STS_WEB_WORK_GRANT_LINK_VALIDATE,
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
  USAGE_INGEST_CANARY_TOKEN,
  WEB_CANARY_TOKEN,
  stsScope,
} from './service-names';

export {
  STS_GITHUB_EGRESS_GIT_AUDIENCE,
  STS_GITHUB_EGRESS_GIT_SCOPES,
  STS_GITHUB_EGRESS_REST_AUDIENCE,
  STS_GITHUB_EGRESS_REST_SCOPES,
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  STS_KILO_CHAT_SANDBOX_DESTROY,
  STS_SESSION_INGEST_RPC_CLOUD_AGENT,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_API_CREDENTIALS_REVOKE,
  STS_UTS_AUTHORITY_SYNC,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_BOT_TOKEN_MINT,
  STS_UTS_BROWSER_SESSIONS_END,
  STS_UTS_CI_BOT_ACCOUNT_PROVISION,
  STS_UTS_DELEGATION_RENEW,
  STS_UTS_DEVICE_SESSIONS_END,
  STS_UTS_DISCORD_STREAM_ISSUE,
  STS_UTS_DISCORD_STREAM_REDEEM,
  STS_UTS_DISCORD_STREAM_REGISTER,
  STS_UTS_FEED_REVOCATION_READ,
  STS_UTS_FEED_WIDGET_READ,
  STS_UTS_GRANTS_LIVE_READ,
  STS_UTS_KEYS_REVOKE_KID,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_PREVIEW_SESSION_ISSUE,
  STS_UTS_PREVIEW_SESSION_VERIFY,
  STS_UTS_RECOVERY_CLEAR,
  STS_UTS_RUNTIME_HANDLE_ISSUE,
  STS_UTS_RUNTIME_HANDLE_VERIFY,
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_TOKEN_MINT,
  STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT,
  STS_UTS_SIGNUP_JA4_WRITE,
  STS_UTS_SUBJECTS_REVOKE,
  STS_UTS_TICKETS_REDEEM,
  STS_UTS_TOKEN_EXCHANGE,
  STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE,
  STS_UTS_WORKFLOW_GRANT_VERIFY,
  STS_UTS_FACTORY_WORKFLOW_MANAGE,
  STS_UTS_WORKFLOW_TOKEN_MINT,
  STS_UTS_WORK_GRANT_DERIVE,
  STS_UTS_WORK_GRANT_REVOKE,
  STS_UTS_WORK_GRANT_RUNTIME,
  STS_WEB_BOT_LINK_VALIDATE,
  STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE,
  STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
  STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE,
  STS_WEB_UTS_ORGS_LIST,
  STS_WEB_UTS_SIGN_IN_CREATE,
  STS_WEB_UTS_SIGN_IN_LINK,
  STS_WEB_UTS_SIGN_IN_RESOLVE,
  STS_WEB_UTS_SSO_RESOLVE,
  STS_WEB_WORK_GRANT_LINK_VALIDATE,
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
};

/**
 * STS service-token scopes by audience (design 5.3 scope model, 6.3 default deny). STS mints, and
 * a verifier accepts, an STS token only for a scope listed under its own audience here.
 */
export type StsScopeRegistry = Readonly<Record<string, { readonly scopes: readonly string[] }>>;

/**
 * The STS canary's denied probe: a scope no policy can ever grant. The web app's canary route asks
 * STS for it every run; STS identifies the function and refuses the token by policy, which it
 * records as an `ai.kilo.sts.token.denied` row (services/usage-ingest README, "STS canary").
 */
export const STS_DENIED_PROBE = stsScope('canary', 'denied-probe');

/**
 * Registered scopes no policy may grant: the STS policy loader refuses a policy that lists one,
 * or lists its audience. Being registered, a request for one passes the registry check and is
 * refused as an audience no policy lists (`audience_not_allowed`), never as `unknown_scope`.
 */
export const STS_RESERVED_SCOPES: readonly string[] = [STS_DENIED_PROBE.scope];

/**
 * The AI Gateway forwards a provider request to the AI Gateway Secure Proxy. Only the `ai-gateway`
 * workload may send it; the Secure Proxy accepts it only from that service caller.
 */
export const STS_SECURE_PROXY_FORWARD = stsScope('ai-gateway-secure-proxy', 'request.forward');

export const STS_BYOK_KMS_CREATE = stsScope('byok-kms', 'envelope.create');

export const STS_BYOK_KMS_DECRYPT = stsScope('byok-kms', 'envelope.decrypt');

/** A publisher (the AI Gateway or the web app) sends usage to Usage Ingest's publisher routes. */
export const STS_USAGE_PUBLISH = stsScope('usage-ingest', 'usage.publish');

/** Web publishes completion receipts through the audit relay's dedicated HTTPS ingress. */
export const STS_CREDENTIAL_ISSUANCE_PUBLISH = stsScope(
  'audit-relay',
  'credential-issuance.publish'
);

/** Usage Ingest's queue consumer records usage at the web app's private record routes. */
export const STS_USAGE_RECORD = stsScope('web', 'usage.record');

/** The AI Gateway and the web app write API metrics to O11y's ingestion endpoint. */
export const STS_O11Y_API_METRICS_WRITE = stsScope('o11y', 'api-metrics.write');

/** The web app's admin alerts router reads O11y's alerting configuration and baselines. */
export const STS_O11Y_ALERTING_READ = stsScope('o11y', 'alerting.read');

/** The web app's admin alerts router changes O11y's alerting configuration and baselines. */
export const STS_O11Y_ALERTING_WRITE = stsScope('o11y', 'alerting.write');

/**
 * The web app's AI attribution debug page reads one file's attribution events and debug data
 * (`GET /admin/attribution-events`, `GET /admin/debug-data`) from the AI Attribution Worker
 * (`apps/web/src/lib/ai-attribution-service.ts`). The Worker's `GET /admin/health` and
 * `GET /admin/attributions` take the same scope. Only the `web` workload may send it.
 */
export const STS_AI_ATTRIBUTION_ADMIN_READ = stsScope(AI_ATTRIBUTION_AUDIENCE, 'admin.read');

/**
 * The same debug page deletes one attribution and its line records
 * (`DELETE /admin/attribution/{id}`). Only the `web` workload may send it.
 */
export const STS_AI_ATTRIBUTION_ADMIN_WRITE = stsScope(AI_ATTRIBUTION_AUDIENCE, 'admin.write');

/** The web app reads Auto Routing's admin routes. Only the `web` workload may send it. */
export const STS_AUTO_ROUTING_ADMIN_READ = stsScope('auto-routing', 'admin.read');

/** The web app writes through Auto Routing's admin routes. Only the `web` workload may send it. */
export const STS_AUTO_ROUTING_ADMIN_WRITE = stsScope('auto-routing', 'admin.write');

/** The AI Gateway asks Auto Routing for a routing decision. Only the `ai-gateway` workload may send it. */
export const STS_AUTO_ROUTING_DECIDE = stsScope('auto-routing', 'decide');

/**
 * The AI Gateway asks Auto Routing for a manual request classification (`POST /classify`). Only
 * the `ai-gateway` workload may send it; a routing decision credential does not reach that route.
 */
export const STS_AUTO_ROUTING_CLASSIFY = stsScope('auto-routing', 'classify');

/**
 * Reads the Auto Routing Benchmark's routing tables. Only the `web`, `ai-gateway` and
 * `auto-routing` workloads may send it: Auto Routing from
 * `services/auto-routing/src/benchmark-origin.ts`; the AI Gateway through web-shared's
 * `auto-routing-table-cache.ts` and `auto-routing-benchmark-admin-client.ts`
 * (`/admin/routing-table`); the web app from the admin `benchmark-routing-table` route,
 * `models-router` and `custom-router-benchmarks-router`. One shared scope fits because all three
 * read the same read-only data, and the token's subject names the caller.
 */
export const STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ = stsScope(
  'auto-routing-benchmark',
  'routing-tables.read'
);

/** Auto Routing forwards an authenticated client's evaluation request to the benchmark Worker. */
export const STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL = stsScope(
  'auto-routing-benchmark',
  'client-eval.execute'
);

/** The web app reads the Auto Routing Benchmark's admin routes. Only the `web` workload may send it. */
export const STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ = stsScope(
  'auto-routing-benchmark',
  'admin.read'
);

/**
 * The web app writes through the Auto Routing Benchmark's admin routes. Only the `web` workload
 * may send it.
 */
export const STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE = stsScope(
  'auto-routing-benchmark',
  'admin.write'
);

/**
 * The AI gateway requests admission for one benchmark case (`POST /internal/case-admit`).
 * Only `ai-gateway` may mint it. The runner's HMAC capability of the same name authorizes a
 * different route and is not an STS token.
 */
export const STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE = stsScope(
  'auto-routing-benchmark',
  'case-inference'
);

/**
 * A GitHub Actions job asks the web app to mint the one-hour catalog API token
 * (`POST /api/internal/mcp-catalog/token`): the MCP catalog dump and the kilo-app changelog jobs.
 */
export const STS_WEB_MCP_CATALOG_TOKEN_MINT = stsScope('web', 'mcp-catalog-token.mint');

/** The web app asks Security Sync to enqueue a manual sync. Only the `web` workload may send it. */
export const STS_SECURITY_SYNC_MANUAL_SYNC = stsScope('security-sync', 'manual-sync.enqueue');

/** The web app asks Security Sync to enqueue a finding dismissal. Only the `web` workload may send it. */
export const STS_SECURITY_SYNC_DISMISS_FINDING = stsScope(
  'security-sync',
  'dismiss-finding.enqueue'
);

/**
 * Security Sync asks the web app to dispatch security notifications. Only the Security Sync
 * Worker's workload (`cloudflare-security-sync`) may send it.
 */
export const STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH = stsScope(
  'web',
  'security-notifications.dispatch'
);

/**
 * STS calls GitHub App installation endpoints for Kilo Maintainer through the GitHub App relay,
 * whose fixed address is on the Kilo-Org IP allow list (services/github-app-relay). No external
 * policy grants this scope; STS mints it internally for workload `sts`.
 */
export const STS_GITHUB_APP_RELAY_STS_MINT = stsScope('github-app-relay', 'sts.github-app-mint');

/**
 * The web app and the AI gateway call Bouncer (repo Kilo-Org/bouncer) for verdicts: `decide`,
 * `charge-decide` and `release`. Bouncer's `ROUTE_SCOPES` (`src/api-auth.ts`) names the scope of
 * each route; the four Bouncer pairs here match it.
 */
export const STS_BOUNCER_DECIDE = stsScope('bouncer', 'decide');

/** The web app and the AI gateway report usage and credit events to Bouncer. */
export const STS_BOUNCER_USAGE_WRITE = stsScope('bouncer', 'usage.write');

/** The web app asks Bouncer whether a signup may proceed. */
export const STS_BOUNCER_SIGNUP_DECIDE = stsScope('bouncer', 'signup.decide');

/**
 * Security Auto Analysis pushes a finding's lifecycle event to the web app's
 * `POST /api/internal/security-agent/notifications`. Only the `security-auto-analysis` workload
 * may send it.
 */
export const STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE = stsScope(
  'web',
  'security-notifications.lifecycle'
);

/**
 * The container usage meter asks the web app to send an organization's compute balance alert
 * (`/api/internal/organizations/compute-balance-alert`). Only the `container-usage-meter` workload
 * may send it.
 */
export const STS_WEB_COMPUTE_BALANCE_ALERT = stsScope('web', 'compute-balance-alert.send');

/**
 * SCIM Sync applies directory changes over the web app's `/api/internal/scim/*` routes. Only the
 * `cloudflare-scim-sync` workload may send it.
 */
export const STS_WEB_SCIM_SYNC = stsScope('web', 'scim.sync');

/**
 * User Data Export tells the web app that an export is ready
 * (`/api/internal/user-data-exports/ready`). Only the `user-data-export` workload may send it.
 */
export const STS_WEB_USER_DATA_EXPORT_READY = stsScope('web', 'user-data-exports.ready');

/** The auto-routing benchmark writes pool pins at the web app. Only `auto-routing-benchmark` may send it. */
export const STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE = stsScope('web', 'auto-routing.pool-pins.write');

/** The auto-routing benchmark reads usage receipts from the web app. Only `auto-routing-benchmark` may send it. */
export const STS_WEB_USAGE_RECEIPTS_READ = stsScope('web', 'usage.receipts.read');

/**
 * The auto-routing benchmark reads the production routing profile from the web app. Only
 * `auto-routing-benchmark` may send it.
 */
export const STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ = stsScope(
  'web',
  'auto-routing.production-profile.read'
);

/**
 * The auto-routing benchmark's grader records its own LLM usage at the web app's
 * `/api/internal/usage/record`. Only `auto-routing-benchmark` may send it.
 */
export const STS_WEB_USAGE_RECORD_BENCHMARK_GRADER = stsScope(
  'web',
  'usage.benchmark-grader.record'
);

/**
 * The auto-routing classifier records its own LLM usage at the web app's
 * `/api/internal/usage/record`. Only the `auto-routing` workload may send it.
 */
export const STS_WEB_USAGE_RECORD_CLASSIFIER = stsScope('web', 'usage.classifier.record');

/**
 * The AI gateway in the US region hands a usage write (usage record and Enkrypt record) to the
 * Frankfurt web app. Only the `ai-gateway` workload may send it: the web app runs in Frankfurt
 * only, and STS refuses a workload its own audience.
 */
export const STS_WEB_USAGE_RECORD_REGION_HANDOFF = stsScope('web', 'usage.region-handoff.record');

/**
 * The notifications Worker reads the glanceable agents snapshot from the web app
 * (`/api/internal/glanceable-agents-snapshot`). Only the `notifications` workload may send it.
 */
export const STS_WEB_GLANCEABLE_SNAPSHOT_READ = stsScope('web', 'glanceable-snapshot.read');

/**
 * Cloud Agent reads a BYOC connection or Vercel credential enrollment at the web app's
 * `/api/internal/byoc/*` `GET` routes. Only the `cloud-agent-next` workload may send it.
 */
export const STS_WEB_BYOC_CREDENTIALS_READ = stsScope('web', 'byoc-credentials.read');

/**
 * Cloud Agent projects a Vercel build status onto a BYOC credential
 * (`PATCH /api/internal/byoc/vercel-credentials/{credentialId}`). Only the `cloud-agent-next`
 * workload may send it.
 */
export const STS_WEB_BYOC_CREDENTIALS_WRITE = stsScope('web', 'byoc-credentials.write');

/**
 * Cloud Agent refreshes a hosted workspace's pull request summary
 * (`POST /api/internal/cloud-agent-next/hosted-workspace-pull-request/refresh`). Only the
 * `cloud-agent-next` workload may send it.
 */
export const STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH = stsScope(
  'web',
  'hosted-workspace-pull-requests.refresh'
);

/**
 * Cloud Agent asks the web app to authorize a bot grant before it starts a session
 * (`/api/internal/work-grants/authorize-cloud-agent-bot`). Only the `cloud-agent-next` workload
 * may send it.
 */
export const STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE = stsScope('web', 'cloud-agent-bot.authorize');

/**
 * Cloud Agent calls back the web app when a bot session ends
 * (`/api/internal/bot-session-callback/{id}`). Only the `cloud-agent-next` workload may send it.
 */
export const STS_WEB_BOT_SESSION_CALLBACK = stsScope('web', 'bot-session.callback');

/**
 * Cloud Agent calls back the web app with a security analysis result
 * (`/api/internal/security-analysis-callback/{id}`). Only the `cloud-agent-next` workload may
 * send it.
 */
export const STS_WEB_SECURITY_ANALYSIS_CALLBACK = stsScope('web', 'security-analysis.callback');

/**
 * Cloud Agent reports a code review agent's status to the web app
 * (`/api/internal/code-review-status/{reviewId}`). Only the `cloud-agent-next` workload may send
 * it.
 */
export const STS_WEB_CODE_REVIEW_AGENT_CALLBACK = stsScope('web', 'code-review.agent-callback');

/**
 * The Code Review Worker writes a review's status to the web app
 * (`POST /api/internal/code-review-status/{reviewId}`). Only the `kilo-code-review-worker`
 * workload may send it.
 */
export const STS_WEB_CODE_REVIEW_STATUS_CALLBACK = stsScope('web', 'code-review.status-callback');

/**
 * Cloud Agent calls back Webhook Agent Ingest when an execution ends (`/api/callbacks/execution`).
 * Only the `cloud-agent-next` workload may send it.
 */
export const STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK = stsScope(
  'webhook-agent-ingest',
  'execution.callback'
);

/** The web app dispatches a review to the Code Review Worker. Only the `web` workload may send it. */
export const STS_CODE_REVIEW_DISPATCH = stsScope('code-review', 'review.dispatch');

/** The web app reads a review's status from the Code Review Worker. Only the `web` workload may send it. */
export const STS_CODE_REVIEW_STATUS_READ = stsScope('code-review', 'review.status-read');

/** The web app cancels a review at the Code Review Worker. Only the `web` workload may send it. */
export const STS_CODE_REVIEW_CANCEL = stsScope('code-review', 'review.cancel');

/** The web app retries a review from fresh at the Code Review Worker. Only the `web` workload may send it. */
export const STS_CODE_REVIEW_RETRY_FRESH = stsScope('code-review', 'review.retry-fresh');

export const STS_KILOCLAW_PLATFORM_WEB_CALL = stsScope('kiloclaw', 'platform.web.call');

/** Gmail Push reads instance status at KiloClaw's platform API. */
export const STS_KILOCLAW_PLATFORM_STATUS_READ = stsScope('kiloclaw', 'platform.status.read');

/** Gmail Push reads the instance gateway token at KiloClaw's platform API. Only `cloudflare-gmail-push` may send it. */
export const STS_KILOCLAW_PLATFORM_GATEWAY_TOKEN_READ = stsScope(
  'kiloclaw',
  'platform.gateway-token.read'
);

/** Gmail Push records a Gmail history id at KiloClaw's platform API. Only `cloudflare-gmail-push` may send it. */
export const STS_KILOCLAW_PLATFORM_GMAIL_HISTORY_WRITE = stsScope(
  'kiloclaw',
  'platform.gmail-history.write'
);

/** Gmail Push reads the Gmail OIDC email of a user at KiloClaw's platform API. */
export const STS_KILOCLAW_PLATFORM_GMAIL_OIDC_READ = stsScope(
  'kiloclaw',
  'platform.gmail-oidc.read'
);

/** KiloClaw Inbound Email delivers one inbound email at KiloClaw's platform API. */
export const STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER = stsScope(
  'kiloclaw',
  'platform.inbound-email.deliver'
);

/** KiloClaw Billing starts, stops and destroys instances at KiloClaw's platform API. */
export const STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE = stsScope(
  'kiloclaw',
  'platform.lifecycle.write'
);

/**
 * KiloClaw Billing writes billing side effects at the web app
 * (`POST /api/internal/kiloclaw/billing-side-effects`). Only `kiloclaw-billing` may send it.
 */
export const STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE = stsScope(
  'web',
  'kiloclaw.billing-side-effects.write'
);

/**
 * KiloClaw reports an instance ready at the web app
 * (`POST /api/internal/kiloclaw/instance-ready`). Only `kiloclaw` may send it.
 */
export const STS_WEB_KILOCLAW_INSTANCE_READY_WRITE = stsScope(
  'web',
  'kiloclaw.instance-ready.write'
);

/**
 * KiloClaw writes scheduled-action side effects at the web app
 * (`POST /api/internal/kiloclaw/scheduled-action-side-effects`). Only `kiloclaw` may send it.
 */
export const STS_WEB_KILOCLAW_SCHEDULED_ACTIONS_WRITE = stsScope(
  'web',
  'kiloclaw.scheduled-actions.write'
);

/** These scopes authenticate Web as the caller, not the user or organization it acts for. */
export const STS_GIT_TOKEN_SERVICE_AUDIENCE = 'git-token-service';

/**
 * The canonical Git token service RPC authorization routes and their STS permissions. Every
 * receiver, test proxy and Cloud Agent caller derives its permission from this table.
 */
export const GIT_TOKEN_RPC_SCOPES = {
  'tokens.read': STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  'cloud-agent': STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
} as const;
export type GitTokenRpcRoute = keyof typeof GIT_TOKEN_RPC_SCOPES;

/** The trailing `auth` argument index each Git token service RPC method expects. */
export const GIT_TOKEN_RPC_METHODS = {
  getTokenForRepo: { route: 'tokens.read', authIndex: 1 },
  getTokenForRepositoryId: { route: 'tokens.read', authIndex: 1 },
  getToken: { route: 'tokens.read', authIndex: 4 },
  getRepositoryToken: { route: 'tokens.read', authIndex: 4 },
  getTokenForIntegration: { route: 'tokens.read', authIndex: 1 },
  authorizeCloudAgentGitHubRepo: { route: 'cloud-agent', authIndex: 1 },
  listHostedWorkspaceGitHubRepositories: { route: 'cloud-agent', authIndex: 1 },
  resolveHostedWorkspaceGitHubRepositories: { route: 'cloud-agent', authIndex: 1 },
  getCloudAgentAuthForRepo: { route: 'cloud-agent', authIndex: 1 },
  issueGitHubSessionCapability: { route: 'cloud-agent', authIndex: 1 },
  redeemGitHubSessionCapability: { route: 'cloud-agent', authIndex: 1 },
  getGitLabToken: { route: 'cloud-agent', authIndex: 1 },
  getBitbucketToken: { route: 'cloud-agent', authIndex: 1 },
  issueBitbucketSessionCapability: { route: 'cloud-agent', authIndex: 1 },
  redeemBitbucketSessionCapability: { route: 'cloud-agent', authIndex: 1 },
  issueGitLabSessionCapability: { route: 'cloud-agent', authIndex: 1 },
  redeemGitLabSessionCapability: { route: 'cloud-agent', authIndex: 1 },
} as const satisfies Record<string, { route: GitTokenRpcRoute; authIndex: number }>;
export type GitTokenRpcMethod = keyof typeof GIT_TOKEN_RPC_METHODS;

/** The redemption RPC each SCM provider uses; all three share the `cloud-agent` route. */
export const GIT_TOKEN_RPC_SCM_REDEMPTION_METHODS = {
  github: 'redeemGitHubSessionCapability',
  gitlab: 'redeemGitLabSessionCapability',
  bitbucket: 'redeemBitbucketSessionCapability',
} as const satisfies Record<string, GitTokenRpcMethod>;

export const STS_GIT_TOKEN_SERVICE_ROUTES = {
  '/internal/github-user-authorizations/disconnect': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'github-user-authorizations.disconnect'
  ),
  '/internal/github-user-authorizations/token': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'github-user-authorizations.token'
  ),
  '/internal/gitlab/credentials': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'gitlab-credentials.resolve'
  ),
  '/internal/bitbucket/repositories': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'bitbucket.repositories.read'
  ),
  '/internal/bitbucket/workspace-access-token': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'bitbucket.workspace-access-token'
  ),
  '/internal/bitbucket/code-review/pull-request': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'bitbucket.pull-request.read'
  ),
  // The summary read is the same purpose-bound pull-request read. Reusing the
  // scope keeps every existing Code Reviewer grant valid: no new consent.
  '/internal/bitbucket/code-review/pull-request-summary': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'bitbucket.pull-request.read'
  ),
  '/internal/bitbucket/code-review/webhooks/ensure': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'bitbucket.webhooks.ensure'
  ),
  '/internal/bitbucket/code-review/webhooks/delete': stsScope(
    STS_GIT_TOKEN_SERVICE_AUDIENCE,
    'bitbucket.webhooks.delete'
  ),
} as const;

/**
 * The web app invalidates a user's session access at Session Ingest's service-only
 * `POST /internal/session-access/invalidate`. Only the `web` workload may send it. UTS's user
 * scopes under the same audience (`session-ingest:sessions.*`) are a separate registry and never
 * verify as STS tokens.
 */
export const STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE = stsScope(
  'session-ingest',
  'session-access.invalidate'
);

export const STS_SESSION_INGEST_ACCOUNT_ERASURE = stsScope(
  'session-ingest',
  'account-erasure.delete-leaf'
);

/** Web reads the active-session list; the user assertion is verified separately. */
export const STS_SESSION_INGEST_ACTIVE_SESSIONS_READ = stsScope(
  'session-ingest',
  'active-sessions.read'
);

/** Web notifies a CLI connection of a rename; the user assertion is verified separately. */
export const STS_SESSION_INGEST_SESSION_RENAME_NOTIFY = stsScope(
  'session-ingest',
  'session-rename.notify'
);

export const STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY = stsScope(
  'session-ingest',
  'workspace-updates.notify'
);

export const STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ = stsScope(
  'session-ingest',
  'security-analysis.result.read'
);

/** User Data Export reads a session transcript for a data export; only the `user-data-export` workload may send it. */
export const STS_SESSION_INGEST_USER_DATA_EXPORT_READ = stsScope(
  'session-ingest',
  'user-data-export.read'
);

/** Web alone can close sockets after it commits a device session revocation. */
export const STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE = stsScope(
  'session-ingest',
  'device-sessions.close'
);

/** Web alone can close sockets after it commits a device session revocation. */
export const STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE = stsScope(
  'event-service',
  'device-sessions.close'
);

export const GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN = 'https://git-token-service.kilosessions.ai';
export const EVENT_SERVICE_PRODUCTION_ORIGIN = 'https://events.kiloapps.io';
export const SESSION_SYNC_PRODUCTION_ORIGIN = 'https://session-sync.kiloapps.io';
export const SESSION_INGEST_PRODUCTION_ORIGIN = 'https://ingest.kilosessions.ai';
export const USAGE_INGEST_PRODUCTION_ORIGIN = 'https://usage-ingest.engineering-e11.workers.dev';
export const MODEL_EVAL_INGEST_PRODUCTION_ORIGIN =
  'https://model-eval-ingest.engineering-e11.workers.dev';
export const CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN = 'https://cloud-agent-next.kilosessions.ai';
export const CODE_REVIEW_PRODUCTION_ORIGIN =
  'https://kilo-code-review-worker.engineering-e11.workers.dev';
export const PAGES_PRODUCTION_ORIGIN = 'https://pages.kiloapps.io';
export const O11Y_PRODUCTION_ORIGIN = 'https://o11y.kiloapps.io';
export { LOCAL_SERVICE_HOST as O11Y_LOCAL_HOST };
export const O11Y_LOCAL_PORT = 8829;
export const O11Y_LOCAL_ORIGIN = `http://${LOCAL_SERVICE_HOST}:${O11Y_LOCAL_PORT}`;
export const PAGES_DEV_PRODUCTION_ORIGIN = 'https://pages-dev.kiloapps.io';

/** One Pages deployment's canonical audience, public origin, workload identity and UTS scope. */
export type PagesDeployment = {
  readonly audience: string;
  readonly origin: string;
  readonly workload: string;
  readonly utsScope: string;
};

/**
 * The Pages deployments that may sign people in with their Kilo session, keyed by audience. Each
 * deployment's public origin, STS workload identity and UTS scope live here once.
 */
export const PAGES_DEPLOYMENTS = {
  [PAGES_AUDIENCE]: {
    audience: PAGES_AUDIENCE,
    origin: PAGES_PRODUCTION_ORIGIN,
    workload: PAGES_AUDIENCE,
    utsScope: `${PAGES_AUDIENCE}:tools.use`,
  },
  [PAGES_DEV_AUDIENCE]: {
    audience: PAGES_DEV_AUDIENCE,
    origin: PAGES_DEV_PRODUCTION_ORIGIN,
    workload: PAGES_DEV_AUDIENCE,
    utsScope: `${PAGES_DEV_AUDIENCE}:tools.use`,
  },
} as const satisfies Readonly<Record<string, PagesDeployment>>;

/**
 * The web app calls Security Auto Analysis's web-called `/internal/*` routes. The Cloud Agent
 * callbacks go over the service binding instead, so no callback scope is granted. Only the `web`
 * workload may send it.
 */
export const STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL = stsScope(
  'security-auto-analysis',
  'internal.call'
);

/**
 * The web app calls Model Eval Ingest's web-called `/internal/*` routes. Only the `web` workload
 * may send it.
 */
export const STS_MODEL_EVAL_INGEST_INTERNAL_CALL = stsScope('model-eval-ingest', 'internal.call');

/**
 * The web app calls Webhook Agent Ingest's web-called `/internal/*` routes. Only the `web`
 * workload may send it.
 */
export const STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL = stsScope(
  'webhook-agent-ingest',
  'internal.call'
);

/**
 * The web app calls Session Sync's web-called `/internal/*` routes. Only the `web` workload may
 * send it.
 */
export const STS_SESSION_SYNC_INTERNAL_CALL = stsScope('session-sync', 'internal.call');

/**
 * The Cloud Agent control plane owns the hosted session lifecycle in Session Sync: it precreates a
 * session before a sandbox exists, moves the producer lease on sandbox replacement, updates hosted
 * metadata, and brokers deletion (`/internal/sessions/:id/*`). `session-ingest` may also send it, to
 * tombstone a session through its durable worktree-deletion journal and to carry a user rename; it
 * never creates or advances a hosted session. The web app has no hosted lifecycle authority.
 */
export const STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE = stsScope(
  'session-sync',
  'hosted-lifecycle.write'
);

/**
 * The web app and the Cloud Agent control plane read one user's compact session summary index
 * (`/internal/users/:userID/sessions/*`) instead of fanning out to per-session objects. Only those
 * two workloads may send it.
 */
export const STS_SESSION_SYNC_SUMMARIES_READ = stsScope('session-sync', 'summaries.read');

/**
 * Web and Session Ingest read one session's transcript from Session Sync (`GET
 * /v1/sessions/:id[/entities|/blobs/:hash]`) with a structured claims header that
 * Session Sync bounds-checks.
 */
export const STS_SESSION_SYNC_TRANSCRIPT_READ = stsScope('session-sync', 'transcript.read');

/**
 * The web app calls the Notifications Worker's web-called `/internal/*` routes. Only the `web`
 * workload may send it.
 */
export const STS_NOTIFICATIONS_INTERNAL_CALL = stsScope('notifications', 'internal.call');

/**
 * The AI gateway asks the Notifications Worker to push an organization's low-balance alert
 * (`POST /internal/v1/dispatch` with kind `low_balance`, services/notifications/src/index.ts). Only
 * the `ai-gateway` workload may send it, from `dispatchLowBalancePush`
 * (`packages/web-shared/src/lib/notifications-worker-client.ts`). The gateway's usage accounting
 * (`packages/web-shared/src/lib/ai-gateway/processUsage.ts` and
 * `packages/web-shared/src/lib/ai-gateway/enkrypt-guardrail/usage.ts`) calls it through
 * `sendOrganizationLowBalanceAlert` in
 * `packages/web-shared/src/lib/organizations/organization-usage.ts` when an organization crosses its
 * minimum balance. The receiver admits it on its own STS-only contract, for kind `low_balance`
 * only, with exactly the `ai-gateway` workload. The web app's own low-balance dispatches stay
 * under `notifications:internal.call`.
 */
export const STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH = stsScope(
  'notifications',
  'low-balance.dispatch'
);

/**
 * The web app posts a message into a user's bot conversation on the user's behalf
 * (`POST /internal/v1/post-message-as-user`, services/kilo-chat/src/routes/internal.ts).
 * Webhook Agent Ingest uses the same scope for the `postMessageAsUser` RPC.
 */
export const STS_KILO_CHAT_MESSAGES_POST_AS_USER = stsScope('kilo-chat', 'messages.post-as-user');

/** Auto Routing reads the gateway's organization model policy for a member. */
export const STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ = stsScope(
  'ai-gateway',
  'auto-routing.denied-models.read'
);

/** A persisted benchmark assignment forwarded by the Benchmark Worker. */
export const STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE = stsScope(
  'ai-gateway',
  'benchmark-case.inference'
);

/**
 * Prepares a Cloud Agent session through the internal `prepareSession` tRPC procedure
 * (`services/cloud-agent-next/src/router/handlers/session-prepare.ts`). The receiver admits web,
 * Code Review, and Webhook Agent Ingest. Security Auto Analysis still uses its existing path.
 */
export const STS_CLOUD_AGENT_NEXT_SESSION_PREPARE = stsScope('cloud-agent-next', 'session.prepare');

/**
 * Points an existing Cloud Agent session at a new callback target through the internal
 * `updateSession` tRPC procedure
 * (`services/cloud-agent-next/src/router/handlers/session-prepare.ts`). Only the
 * `kilo-code-review-worker` workload may send it, from the `CodeReviewOrchestrator` follow-up
 * review (`services/code-review-infra/src/code-review-orchestrator.ts`). The web app's
 * `CloudAgentNextClient.updateSession` has no caller, so `web` is not a sender.
 */
export const STS_CLOUD_AGENT_NEXT_SESSION_UPDATE = stsScope('cloud-agent-next', 'session.update');

/**
 * Deletes a Cloud Agent session's runtime resources through the internal `cleanupSession` tRPC
 * procedure (`services/cloud-agent-next/src/router/handlers/session-management.ts`). Only the
 * `web` workload may send it, through `CloudAgentNextClient.cleanupSession` after a failed
 * initiate: from `apps/web/src/lib/bot/tools/spawn-cloud-agent-session.ts` and
 * `apps/web/src/lib/cloud-agent-next/run-session.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP = stsScope('cloud-agent-next', 'session.cleanup');

/**
 * Skips Cloud Agent's balance check (`x-skip-balance-check`). The caller asserts that the session
 * does not bill the Kilo balance, an authority separate from the action's own. The scope is not
 * tied to a session or an owner: it names only the calling workload. STS policy decides which
 * workloads can mint it. The token grants no new authority: it replaces the legacy internal key
 * as the proof where the legacy path permits a bypass.
 * - (1) In a request with an STS action token, which today means only `session.prepare` through
 *   the authority preflight, the bypass token's workload must equal the action token's workload.
 *   `updateSession` never reads `x-skip-balance-check`, so a bypass sent with `session.update`
 *   (as the code-review worker does today) has no effect.
 * - (2) In a request with no action token, authenticated by a user Bearer, the header is honoured
 *   only when `x-kilo-balance-bypass-authorization` holds a valid STS token: STS key-set
 *   signature, audience `cloud-agent-next`, this scope, not expired. The user-Bearer callers
 *   that rely on it are the `CodeReviewOrchestrator`'s `initiateFromKilocodeSessionV2` and
 *   `sendMessageV2` (`services/code-review-infra/src/code-review-orchestrator.ts`) and the web
 *   app's skipped-balance `CloudAgentNextClient`
 *   (`apps/web/src/lib/cloud-agent-next/cloud-agent-client.ts`).
 * - (3) With neither a valid action token nor a user Bearer, it is never honoured.
 * - (4) Each honoured bypass logs the workload and the user subject; each refusal logs a reason;
 *   neither logs token data.
 * - (5) The token is honoured only where a bypass exists today, both under
 *   `services/cloud-agent-next/src`: `middleware/balance.ts` and the authority preflight in
 *   `router/handlers/session-creation-preflight.ts`. The two public Kilo prompt mutations in
 *   `kilo-facade/user-kilo-facade.ts` always refuse `x-skip-balance-check` with a 400 (M246), for
 *   every caller, a valid bypass token included; they are not token-check points.
 * Webhook Agent Ingest's token is accepted only for a single, non-batched
 * `initiateFromKilocodeSessionV2` with customer authorization.
 */
export const STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS = stsScope('cloud-agent-next', 'balance.bypass');

/**
 * Reads whether code review compute billing is on for a user or organization
 * (`GET /internal/code-review/billing/{type}/{id}`). Only the `web` workload may send it, from
 * `apps/web/src/lib/code-reviews/compute-billing.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ = stsScope(
  'cloud-agent-next',
  'code-review-billing.read'
);

/**
 * Reads an owner's Cloud Agent container billing mode for one instance size. The route is
 * `GET /internal/containers/billing/{type}/{id}/{instance}` and accepts any billing owner type;
 * the only sender calls `GET /internal/containers/billing/user/{id}/{instance}`. Only the `web`
 * workload may send it, from `apps/web/src/lib/cloud-agent/compute-billing-mode.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ = stsScope(
  'cloud-agent-next',
  'container-billing.read'
);

/**
 * Reads whether an organization or a user is enrolled in Vercel compute
 * (`GET /internal/byoc/vercel-enrollment/{organizationId}` and
 * `GET /internal/byoc/vercel-enrollment/user/{userId}`). Only the `web` workload may send it, from
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ = stsScope(
  'cloud-agent-next',
  'byoc-enrollment.read'
);

/**
 * Reads the current Vercel runtime wrapper identity: version, release date and digest
 * (`GET /internal/byoc/vercel-runtime-identity`). Only the `web` workload may send it, from
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ = stsScope(
  'cloud-agent-next',
  'byoc-runtime-identity.read'
);

/**
 * Starts a BYOC Vercel snapshot build for an enrolled owner
 * (`POST /internal/byoc/vercel-snapshot-build/start`). Only the `web` workload may send it, from
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START = stsScope(
  'cloud-agent-next',
  'byoc-snapshot-build.start'
);

/**
 * Cleans up a BYOC Vercel snapshot build's resources
 * (`POST /internal/byoc/vercel-snapshot-build/cleanup`). Only the `web` workload may send it, from
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP = stsScope(
  'cloud-agent-next',
  'byoc-snapshot-build.cleanup'
);

/**
 * Runs the AWS setup actions for a BYOC AWS connection (`POST /internal/byoc/aws/setup`). Only the
 * `web` workload may send it, from `apps/web/src/lib/cloud-agent-next/aws-setup-client.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP = stsScope('cloud-agent-next', 'byoc.aws-setup');

/**
 * Closes a removed organization member's live Cloud Agent streams
 * (`POST /internal/streams/close`). Only the `web` workload may send it, from organization member
 * removal through `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE = stsScope('cloud-agent-next', 'streams.close');

/**
 * Reads the approval binding and command of the oldest pending permission on an owned session for
 * the home widget (`POST /internal/widgets/approval-key`). Only the `web` workload may send it,
 * from the glanceable agents snapshot through
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ = stsScope(
  'cloud-agent-next',
  'widget-approval-key.read'
);

export const STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD = stsScope(
  'cloud-agent-next',
  'org-pending-interactions.forward'
);

/**
 * The production operator workflow (`prod-operator-script.yml`, `production-operator-scripts-read`)
 * calls `apps/web` internal operator routes (`POST /api/internal/operator/*`) in `dry-run` mode.
 */
export const STS_WEB_OPERATOR_READ = stsScope('web', 'operator.read');

/**
 * The peer-approved production operator workflow (`prod-operator-script.yml`,
 * `production-operator-scripts-write`) calls `apps/web` internal operator routes
 * (`POST /api/internal/operator/*`) in `apply` mode.
 */
export const STS_WEB_OPERATOR_WRITE = stsScope('web', 'operator.write');

export const STS_WEB_MODELS_HEALTH_READ = stsScope('web', 'models-health.read');

export const MODELS_HEALTH_OUTCOME_HEADER = 'x-kilo-models-health-outcome';

/** The `web-health-check` Worker probes the web app's uptime endpoint (`GET /api/up`). */
export const STS_WEB_UPTIME_READ = stsScope('web', 'uptime.read');

/** The `web-health-check` Worker probes the code review health endpoint (`GET /api/code-reviews/up`). */
export const STS_WEB_CODE_REVIEWS_HEALTH_READ = stsScope('web', 'code-reviews-health.read');

/** The `web-health-check` Worker probes the Cloud Agent dispatch health endpoint. */
export const STS_WEB_DISPATCH_HEALTH_READ = stsScope('web', 'dispatch-health.read');

/**
 * The three web health endpoints state their own verdict in this header beside the HTTP status
 * they have always answered with, so a reader never mistakes a status some earlier layer produced
 * (a refused credential, a key-set fault) or a response that completed without a verdict for the
 * endpoint's answer.
 */
export const WEB_HEALTH_OUTCOME_HEADER = 'x-kilo-health-outcome';

export type WebHealthOutcome = 'healthy' | 'unhealthy' | 'indeterminate';

/** The HTTP status each web health outcome is answered with. */
export const WEB_HEALTH_OUTCOME_STATUS = {
  healthy: 200,
  unhealthy: 503,
  indeterminate: 200,
} as const satisfies Readonly<Record<WebHealthOutcome, number>>;

/**
 * The endpoint's outcome when its HTTP status and outcome header agree, otherwise null. A missing,
 * unknown, or mismatched pair is not a verdict the endpoint completed with.
 */
export function classifyWebHealthResponse(
  status: number,
  outcomeHeader: string | null
): WebHealthOutcome | null {
  if (outcomeHeader === null || !Object.hasOwn(WEB_HEALTH_OUTCOME_STATUS, outcomeHeader)) {
    return null;
  }
  const outcome = outcomeHeader as WebHealthOutcome;
  return status === WEB_HEALTH_OUTCOME_STATUS[outcome] ? outcome : null;
}

/**
 * The Pages Worker exchanges a sign-in code at the web app's `/api/pages-auth/exchange` with a
 * scoped token instead of the shared deployment secret. Only the `pages` and `pages-dev`
 * workloads may send it.
 */
export const STS_WEB_PAGES_AUTH_EXCHANGE = stsScope('web', 'pages-auth.exchange');

/**
 * The Kilo Chaos platform backend exchanges a sign-in code at the web app's
 * `/api/chaos-auth/exchange` with a token scoped to this exchange. Only the `kilo-chaos`
 * workload may send it.
 */
export const STS_WEB_CHAOS_AUTH_EXCHANGE = stsScope('web', 'chaos-auth.exchange');

/**
 * The same Worker searches or resolves one organization member at
 * `/api/pages-auth/organization-members`. Only the `pages` and `pages-dev` workloads may send it.
 */
export const STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ = stsScope(
  'web',
  'pages-auth.organization-members.read'
);

/**
 * The workloads each mapped scope may be granted to: the single allowlist shared by STS policy
 * validation and the receivers that admit these tokens. A policy granting a mapped scope to any
 * other workload is refused, and a receiver checks the same list as defense in depth.
 */
export const STS_SCOPE_WORKLOADS = {
  [STS_O11Y_API_METRICS_WRITE.scope]: ['ai-gateway', 'web'],
  [STS_O11Y_ALERTING_READ.scope]: ['web'],
  [STS_O11Y_ALERTING_WRITE.scope]: ['web'],
  [STS_AI_ATTRIBUTION_ADMIN_READ.scope]: ['web'],
  [STS_AI_ATTRIBUTION_ADMIN_WRITE.scope]: ['web'],
  [STS_AUTO_ROUTING_ADMIN_READ.scope]: ['web'],
  [STS_AUTO_ROUTING_ADMIN_WRITE.scope]: ['web'],
  [STS_AUTO_ROUTING_DECIDE.scope]: ['ai-gateway'],
  [STS_AUTO_ROUTING_CLASSIFY.scope]: ['ai-gateway'],
  [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ.scope]: ['ai-gateway', 'auto-routing', 'web'],
  [STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ.scope]: ['web'],
  [STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE.scope]: ['web'],
  [STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE.scope]: ['ai-gateway'],
  [STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL.scope]: ['auto-routing'],
  [STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION.scope]: ['cloud-agent-next', 'uts'],
  [STS_WEB_MCP_CATALOG_TOKEN_MINT.scope]: [
    'ci-cloud-catalog-merge',
    'ci-kilo-app-changelog-history',
    'ci-kilo-app-release-notes',
  ],
  // Cloud Agent Next internal procedures, HTTP routes and balance bypass.
  [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE.scope]: [
    'web',
    'kilo-code-review-worker',
    'security-auto-analysis',
    'cloudflare-webhook-agent-ingest',
  ],
  [STS_CLOUD_AGENT_NEXT_SESSION_UPDATE.scope]: ['kilo-code-review-worker'],
  [STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP.scope]: ['web'],
  [STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS.scope]: [
    'web',
    'kilo-code-review-worker',
    'cloudflare-webhook-agent-ingest',
  ],
  [STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ.scope]: ['web'],
  [STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ.scope]: ['web'],
  [STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP.scope]: ['web'],
  [STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE.scope]: ['web'],
  [STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ.scope]: ['web'],
  [STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD.scope]: ['web'],
  // Internal Read Proxy management, revocation and read-only data-plane routes.
  [STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope]: ['web'],
  [STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE.scope]: ['web'],
  [STS_INTERNAL_READ_PROXY_SENTRY_READ.scope]: ['kwf-scanner'],
  [STS_INTERNAL_READ_PROXY_AXIOM_READ.scope]: ['kwf-scanner'],
  [STS_INTERNAL_READ_PROXY_DB_EXPLAIN.scope]: ['kwf-scanner'],
  [STS_INTERNAL_READ_PROXY_BILLING_READ.scope]: ['kwf-scanner'],
  [STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope]: ['kwf-scanner', 'kwf-fixer-launcher'],
  [STS_INTERNAL_READ_PROXY_PYLON_READ.scope]: ['kwf-scanner'],
  [STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope]: ['kwf-scanner'],
  // Web receiver edges: one sender workload per route family.
  [STS_WEB_BOT_SESSION_CALLBACK.scope]: ['cloud-agent-next'],
  [STS_WEB_SECURITY_ANALYSIS_CALLBACK.scope]: ['cloud-agent-next'],
  [STS_WEB_CODE_REVIEW_STATUS_CALLBACK.scope]: ['kilo-code-review-worker'],
  [STS_WEB_CODE_REVIEW_AGENT_CALLBACK.scope]: ['cloud-agent-next'],
  [STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE.scope]: ['auto-routing-benchmark'],
  [STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ.scope]: ['auto-routing-benchmark'],
  [STS_WEB_USAGE_RECEIPTS_READ.scope]: ['auto-routing-benchmark'],
  [STS_WEB_BYOC_CREDENTIALS_READ.scope]: ['cloud-agent-next'],
  [STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH.scope]: ['cloud-agent-next'],
  [STS_WEB_GLANCEABLE_SNAPSHOT_READ.scope]: ['notifications'],
  [STS_WEB_COMPUTE_BALANCE_ALERT.scope]: ['container-usage-meter'],
  [STS_WEB_SCIM_SYNC.scope]: ['cloudflare-scim-sync'],
  [STS_WEB_USER_DATA_EXPORT_READY.scope]: ['user-data-export'],
  [STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ.scope]: ['internal-read-proxy'],
  [STS_WEB_OPERATOR_READ.scope]: ['ci-prod-operator-read'],
  [STS_WEB_OPERATOR_WRITE.scope]: ['ci-prod-operator-write'],
  [STS_WEB_MODELS_HEALTH_READ.scope]: ['models-health-check'],
  [STS_WEB_UPTIME_READ.scope]: ['web-health-check'],
  [STS_WEB_CODE_REVIEWS_HEALTH_READ.scope]: ['web-health-check'],
  [STS_WEB_DISPATCH_HEALTH_READ.scope]: ['web-health-check'],
  [STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE.scope]: ['kiloclaw-billing'],
  [STS_WEB_KILOCLAW_INSTANCE_READY_WRITE.scope]: ['kiloclaw'],
  [STS_WEB_KILOCLAW_SCHEDULED_ACTIONS_WRITE.scope]: ['kiloclaw'],
  [STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH.scope]: ['cloudflare-security-sync'],
  [STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE.scope]: ['security-auto-analysis'],
  [STS_WEB_CHAOS_AUTH_EXCHANGE.scope]: ['kilo-chaos'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/**
 * The additional workloads a development-only local policy may grant: the `dev-stack` driver
 * presents these service tokens locally but never holds a deployed policy.
 */
export const STS_LOCAL_SCOPE_WORKLOADS = {
  [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE.scope]: ['dev-stack'],
  [STS_CLOUD_AGENT_NEXT_SESSION_UPDATE.scope]: ['dev-stack'],
  [STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS.scope]: ['dev-stack'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/**
 * The pilot pair (decision D6c): usage-ingest's canary calls the web app and the web app calls
 * usage-ingest back, each with a token of the other's canary scope. `canary` holds only the
 * reserved denied probe. The UTS scopes are those UTS and its feed accept from a service: the web
 * app reads the revocation feed and ends or revokes a subject's sessions and credentials;
 * `uts:token-exchange` authenticates kilo-mcp's RFC 8693 exchange and the web app's exchange of a
 * user's installation-bound bot work grant; `uts:accounts.import` and
 * `uts:accounts.read` are the web app's one-account import and its existence read (D151). The
 * service-only scopes of phase 4 are the Secure Proxy forward (`STS_SECURE_PROXY_FORWARD`), the
 * usage publish to Usage Ingest (`STS_USAGE_PUBLISH`), the usage record at the web app
 * (`STS_USAGE_RECORD`), O11y's
 * API-metrics write and alerting read and write (`STS_O11Y_*`), Security Sync's manual sync and
 * finding dismissal (`STS_SECURITY_SYNC_*`), the web app's security notification dispatch
 * (`STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH`) and the Bouncer scopes (`STS_BOUNCER_*`). The
 * CI scopes are the web app's catalog token mint (`STS_WEB_MCP_CATALOG_TOKEN_MINT`). The
 * pages-auth pair (`STS_WEB_PAGES_AUTH_*`) is the pages-dev Worker's sign-in code exchange and
 * member search at the web app.
 * The phase 2 C1 scopes are each one sender's call to the web app (the other `STS_WEB_*` pairs),
 * Cloud Agent's callbacks to Webhook Agent Ingest and Security Auto Analysis, the web app's calls
 * to the Code Review Worker (`STS_CODE_REVIEW_*`), its session access invalidation at Session
 * Ingest, and its calls to other Workers' web-called `/internal/*` routes (`STS_*_INTERNAL_CALL`),
 * the AI gateway's low-balance dispatch to the Notifications Worker
 * (`STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH`) and the web app's post-as-user call to Kilo Chat
 * (`STS_KILO_CHAT_MESSAGES_POST_AS_USER`).
 * The Cloud Agent scopes (`STS_CLOUD_AGENT_NEXT_*`) are calls to Cloud Agent's internal routes
 * and procedures, one scope per action.
 * STS mints each one only where a policy grants it (default deny).
 */
/**
 * Every registered scope, listed once: the named `STS_*` pairs above, plus the scopes with no
 * named export as audience/scope literals. Adding a scope is one entry here (and its named
 * export above, when callers need one); `STS_SCOPE_REGISTRY` groups this list by audience in
 * first-use order, listing each scope once (two git-token-service routes share a read scope).
 */
const REGISTERED_SCOPES: readonly { audience: string; scope: string }[] = [
  WEB_CANARY_TOKEN,
  STS_USAGE_RECORD,
  STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
  STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE,
  STS_WEB_COMPUTE_BALANCE_ALERT,
  STS_WEB_SCIM_SYNC,
  STS_WEB_USER_DATA_EXPORT_READY,
  STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE,
  STS_WEB_USAGE_RECEIPTS_READ,
  STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
  STS_WEB_USAGE_RECORD_BENCHMARK_GRADER,
  STS_WEB_USAGE_RECORD_CLASSIFIER,
  STS_WEB_USAGE_RECORD_REGION_HANDOFF,
  STS_WEB_GLANCEABLE_SNAPSHOT_READ,
  STS_WEB_BYOC_CREDENTIALS_READ,
  STS_WEB_BYOC_CREDENTIALS_WRITE,
  STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
  STS_WEB_BOT_SESSION_CALLBACK,
  STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE,
  STS_WEB_SECURITY_ANALYSIS_CALLBACK,
  STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE,
  STS_WEB_WORK_GRANT_LINK_VALIDATE,
  STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE,
  STS_WEB_BOT_LINK_VALIDATE,
  STS_WEB_UTS_SIGN_IN_RESOLVE,
  STS_WEB_UTS_SIGN_IN_CREATE,
  STS_WEB_UTS_SIGN_IN_LINK,
  STS_WEB_UTS_SSO_RESOLVE,
  STS_WEB_UTS_ORGS_LIST,
  STS_WEB_CODE_REVIEW_AGENT_CALLBACK,
  STS_WEB_CODE_REVIEW_STATUS_CALLBACK,
  STS_WEB_MCP_CATALOG_TOKEN_MINT,
  STS_WEB_OPERATOR_READ,
  STS_WEB_OPERATOR_WRITE,
  STS_WEB_MODELS_HEALTH_READ,
  STS_WEB_UPTIME_READ,
  STS_WEB_CODE_REVIEWS_HEALTH_READ,
  STS_WEB_DISPATCH_HEALTH_READ,
  STS_WEB_PAGES_AUTH_EXCHANGE,
  STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ,
  STS_WEB_CHAOS_AUTH_EXCHANGE,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
  USAGE_INGEST_CANARY_TOKEN,
  STS_USAGE_PUBLISH,
  STS_CREDENTIAL_ISSUANCE_PUBLISH,
  STS_DENIED_PROBE,
  STS_UTS_FEED_REVOCATION_READ,
  STS_UTS_FEED_WIDGET_READ,
  STS_UTS_AUTHORITY_SYNC,
  STS_UTS_SUBJECTS_REVOKE,
  STS_UTS_BROWSER_SESSIONS_END,
  STS_UTS_DEVICE_SESSIONS_END,
  STS_UTS_API_CREDENTIALS_REVOKE,
  STS_UTS_TOKEN_EXCHANGE,
  STS_UTS_DELEGATION_RENEW,
  STS_UTS_BOT_TOKEN_MINT,
  STS_UTS_CI_BOT_ACCOUNT_PROVISION,
  STS_UTS_WORKFLOW_TOKEN_MINT,
  STS_UTS_WORKFLOW_GRANT_VERIFY,
  STS_UTS_FACTORY_WORKFLOW_MANAGE,
  STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE,
  STS_UTS_KEYS_REVOKE_KID,
  STS_UTS_RECOVERY_CLEAR,
  STS_UTS_WORK_GRANT_REVOKE,
  STS_UTS_WORK_GRANT_DERIVE,
  STS_UTS_WORK_GRANT_RUNTIME,
  STS_UTS_DISCORD_STREAM_REGISTER,
  STS_UTS_DISCORD_STREAM_ISSUE,
  STS_UTS_DISCORD_STREAM_REDEEM,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_GRANTS_LIVE_READ,
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_TOKEN_MINT,
  STS_UTS_RUNTIME_HANDLE_ISSUE,
  STS_UTS_RUNTIME_HANDLE_VERIFY,
  STS_UTS_PREVIEW_SESSION_ISSUE,
  STS_UTS_PREVIEW_SESSION_VERIFY,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT,
  STS_UTS_SIGNUP_JA4_WRITE,
  STS_UTS_TICKETS_REDEEM,
  STS_SECURE_PROXY_FORWARD,
  STS_BYOK_KMS_CREATE,
  STS_BYOK_KMS_DECRYPT,
  STS_O11Y_API_METRICS_WRITE,
  STS_O11Y_ALERTING_READ,
  STS_O11Y_ALERTING_WRITE,
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
  STS_SECURITY_SYNC_MANUAL_SYNC,
  STS_SECURITY_SYNC_DISMISS_FINDING,
  STS_GITHUB_APP_RELAY_STS_MINT,
  // One scope per caller of the GitHub egress, `<audience>:<caller>`. These are the v1
  // installation-token callers; a workload may mint one only after its STS policy grants it.
  ...STS_GITHUB_EGRESS_REST_SCOPES,
  ...STS_GITHUB_EGRESS_GIT_SCOPES,
  STS_BOUNCER_DECIDE,
  STS_BOUNCER_USAGE_WRITE,
  STS_BOUNCER_SIGNUP_DECIDE,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
  STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
  STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
  STS_CODE_REVIEW_DISPATCH,
  STS_CODE_REVIEW_STATUS_READ,
  STS_CODE_REVIEW_CANCEL,
  STS_CODE_REVIEW_RETRY_FRESH,
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
  STS_KILOCLAW_PLATFORM_WEB_CALL,
  STS_KILOCLAW_PLATFORM_STATUS_READ,
  STS_KILOCLAW_PLATFORM_GATEWAY_TOKEN_READ,
  STS_KILOCLAW_PLATFORM_GMAIL_HISTORY_WRITE,
  STS_KILOCLAW_PLATFORM_GMAIL_OIDC_READ,
  STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER,
  STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE,
  STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE,
  STS_WEB_KILOCLAW_INSTANCE_READY_WRITE,
  STS_WEB_KILOCLAW_SCHEDULED_ACTIONS_WRITE,
  ...Object.values(STS_GIT_TOKEN_SERVICE_ROUTES),
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE,
  STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE,
  STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE,
  STS_SESSION_INGEST_ACCOUNT_ERASURE,
  STS_SESSION_INGEST_ACTIVE_SESSIONS_READ,
  STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
  STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
  STS_SESSION_INGEST_USER_DATA_EXPORT_READ,
  STS_SESSION_INGEST_RPC_CLOUD_AGENT,
  STS_MODEL_EVAL_INGEST_INTERNAL_CALL,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE,
  STS_SESSION_SYNC_SUMMARIES_READ,
  STS_SESSION_SYNC_TRANSCRIPT_READ,
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
  STS_KILO_CHAT_MESSAGES_POST_AS_USER,
  STS_KILO_CHAT_SANDBOX_DESTROY,
  STS_AUTO_ROUTING_ADMIN_READ,
  STS_AUTO_ROUTING_ADMIN_WRITE,
  STS_AUTO_ROUTING_DECIDE,
  STS_AUTO_ROUTING_CLASSIFY,
  STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE,
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
  STS_CLOUD_AGENT_NEXT_SESSION_UPDATE,
  STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP,
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP,
  STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP,
  STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE,
  STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
  STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD,
  // STS's own internal secret-CRUD routes (`secret-crud.ts`); only the `web` workload's
  // production grant may mint it, and STS verifies the token on those routes itself.
  STS_SECRET_CRUD,
  // Internal Read Proxy (`services/internal-read-proxy`): admin read-replica token management
  // and demotion revocation; granted to `web` in production only.
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  // Internal Read Proxy Sentry read (`internal-read-proxy:sentry.read`); granted ONLY to
  // `kwf-scanner` in production (never to `web` or untrusted fixer VMs).
  STS_INTERNAL_READ_PROXY_SENTRY_READ,

  // Internal Read Proxy Axiom APL, Postgres EXPLAIN, and cloud billing/usage read scopes;
  // granted ONLY to `kwf-scanner` in production (never to `web` or untrusted fixer VMs).
  STS_INTERNAL_READ_PROXY_AXIOM_READ,
  STS_INTERNAL_READ_PROXY_BILLING_READ,
  STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
  // Internal Read Proxy PostHog feature-flag read (`internal-read-proxy:posthog.read`); granted
  // ONLY to `kwf-scanner` and `kwf-fixer-launcher` in production (never to `web`).
  STS_INTERNAL_READ_PROXY_POSTHOG_READ,
  // Internal Read Proxy Pylon support-issue read (`internal-read-proxy:pylon.read`); granted
  // ONLY to `kwf-scanner` in production (never to `web` or untrusted fixer VMs).
  STS_INTERNAL_READ_PROXY_PYLON_READ,
  // Internal Read Proxy performance-profile pprof/trace read (`internal-read-proxy:perf-profile.read`);
  // granted ONLY to `kwf-scanner` in production (never to `web` or untrusted fixer VMs).
  STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
];

export const STS_SCOPE_REGISTRY: StsScopeRegistry = Object.fromEntries(
  [
    ...REGISTERED_SCOPES.reduce<Map<string, string[]>>((byAudience, { audience, scope }) => {
      const scopes = byAudience.get(audience) ?? [];
      if (!scopes.includes(scope)) scopes.push(scope);
      byAudience.set(audience, scopes);
      return byAudience;
    }, new Map()).entries(),
  ].map(([audience, scopes]) => [audience, { scopes }])
);

/** Whether `scope` is registered under `audience`. Inherited object keys never match. */
export function isRegisteredStsScope(
  audience: string,
  scope: string,
  registry: StsScopeRegistry = STS_SCOPE_REGISTRY
): boolean {
  if (!Object.hasOwn(registry, audience)) return false;
  return registry[audience]?.scopes.includes(scope) ?? false;
}

/** Every rule a registry breaks: an invalid audience or scope, a scope under another audience, a duplicate. */
export function stsScopeRegistryProblems(registry: StsScopeRegistry): string[] {
  const problems: string[] = [];
  for (const [audience, entry] of Object.entries(registry)) {
    if (!AudienceSchema.safeParse(audience).success) {
      problems.push(`audience ${JSON.stringify(audience)} is not a valid audience`);
    }
    const seen = new Set<string>();
    for (const scope of entry.scopes) {
      if (!ScopeSchema.safeParse(scope).success) {
        problems.push(`${audience}: scope ${JSON.stringify(scope)} is not a valid scope`);
      } else if (scopeAudience(scope) !== audience) {
        problems.push(`${audience}: scope ${scope} belongs to audience ${scopeAudience(scope)}`);
      }
      if (seen.has(scope)) problems.push(`${audience}: scope ${scope} is listed twice`);
      seen.add(scope);
    }
  }
  return problems;
}
