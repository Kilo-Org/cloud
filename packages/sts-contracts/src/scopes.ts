import { AudienceSchema, ScopeSchema, scopeAudience } from './token';
import {
  INTERNAL_READ_PROXY_AUDIENCE,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
} from './internal-read-proxy';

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
export const STS_DENIED_PROBE = { audience: 'canary', scope: 'canary:denied-probe' } as const;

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
export const STS_SECURE_PROXY_FORWARD = {
  audience: 'ai-gateway-secure-proxy',
  scope: 'ai-gateway-secure-proxy:request.forward',
} as const;

export const STS_BYOK_KMS_CREATE = {
  audience: 'byok-kms',
  scope: 'byok-kms:envelope.create',
} as const;

export const STS_BYOK_KMS_DECRYPT = {
  audience: 'byok-kms',
  scope: 'byok-kms:envelope.decrypt',
} as const;

/** A publisher (the AI Gateway or the web app) sends usage to Usage Ingest's publisher routes. */
export const STS_USAGE_PUBLISH = {
  audience: 'usage-ingest',
  scope: 'usage-ingest:usage.publish',
} as const;

/** Web publishes completion receipts through the audit relay's dedicated HTTPS ingress. */
export const STS_CREDENTIAL_ISSUANCE_PUBLISH = {
  audience: 'audit-relay',
  scope: 'audit-relay:credential-issuance.publish',
} as const;

/** Usage Ingest's queue consumer records usage at the web app's private record routes. */
export const STS_USAGE_RECORD = { audience: 'web', scope: 'web:usage.record' } as const;

/** The AI Gateway and the web app write API metrics to O11y's ingestion endpoint. */
export const STS_O11Y_API_METRICS_WRITE = {
  audience: 'o11y',
  scope: 'o11y:api-metrics.write',
} as const;

/** The web app's admin alerts router reads O11y's alerting configuration and baselines. */
export const STS_O11Y_ALERTING_READ = { audience: 'o11y', scope: 'o11y:alerting.read' } as const;

/** The web app's admin alerts router changes O11y's alerting configuration and baselines. */
export const STS_O11Y_ALERTING_WRITE = { audience: 'o11y', scope: 'o11y:alerting.write' } as const;

/**
 * The web app's AI attribution debug page reads one file's attribution events and debug data
 * (`GET /admin/attribution-events`, `GET /admin/debug-data`) from the AI Attribution Worker
 * (`apps/web/src/lib/ai-attribution-service.ts`). The Worker's `GET /admin/health` and
 * `GET /admin/attributions` take the same scope. Only the `web` workload may send it.
 */
export const STS_AI_ATTRIBUTION_ADMIN_READ = {
  audience: 'ai-attribution',
  scope: 'ai-attribution:admin.read',
} as const;

/**
 * The same debug page deletes one attribution and its line records
 * (`DELETE /admin/attribution/{id}`). Only the `web` workload may send it.
 */
export const STS_AI_ATTRIBUTION_ADMIN_WRITE = {
  audience: 'ai-attribution',
  scope: 'ai-attribution:admin.write',
} as const;

/** The web app asks Security Sync to enqueue a manual sync. Only the `web` workload may send it. */
export const STS_SECURITY_SYNC_MANUAL_SYNC = {
  audience: 'security-sync',
  scope: 'security-sync:manual-sync.enqueue',
} as const;

/** The web app asks Security Sync to enqueue a finding dismissal. Only the `web` workload may send it. */
export const STS_SECURITY_SYNC_DISMISS_FINDING = {
  audience: 'security-sync',
  scope: 'security-sync:dismiss-finding.enqueue',
} as const;

/**
 * Security Sync asks the web app to dispatch security notifications. Only the Security Sync
 * Worker's workload (`cloudflare-security-sync`) may send it.
 */
export const STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH = {
  audience: 'web',
  scope: 'web:security-notifications.dispatch',
} as const;

/**
 * STS calls GitHub App installation endpoints for Kilo Maintainer through the GitHub App relay,
 * whose fixed address is on the Kilo-Org IP allow list (services/github-app-relay). No external
 * policy grants this scope; STS mints it internally for workload `sts`.
 */
export const STS_GITHUB_APP_RELAY_STS_MINT = {
  audience: 'github-app-relay',
  scope: 'github-app-relay:sts.github-app-mint',
} as const;

/**
 * The web app and the AI gateway call Bouncer (repo Kilo-Org/bouncer) for verdicts: `decide`,
 * `charge-decide` and `release`. Bouncer's `ROUTE_SCOPES` (`src/api-auth.ts`) names the scope of
 * each route; the four Bouncer pairs here match it.
 */
export const STS_BOUNCER_DECIDE = { audience: 'bouncer', scope: 'bouncer:decide' } as const;

/** The web app and the AI gateway report usage and credit events to Bouncer. */
export const STS_BOUNCER_USAGE_WRITE = {
  audience: 'bouncer',
  scope: 'bouncer:usage.write',
} as const;

/** The web app asks Bouncer whether a signup may proceed. */
export const STS_BOUNCER_SIGNUP_DECIDE = {
  audience: 'bouncer',
  scope: 'bouncer:signup.decide',
} as const;

/**
 * Security Auto Analysis pushes a finding's lifecycle event to the web app's
 * `POST /api/internal/security-agent/notifications`. Only the `security-auto-analysis` workload
 * may send it.
 */
export const STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE = {
  audience: 'web',
  scope: 'web:security-notifications.lifecycle',
} as const;

/**
 * The container usage meter asks the web app to send an organization's compute balance alert
 * (`/api/internal/organizations/compute-balance-alert`). Only the `container-usage-meter` workload
 * may send it.
 */
export const STS_WEB_COMPUTE_BALANCE_ALERT = {
  audience: 'web',
  scope: 'web:compute-balance-alert.send',
} as const;

/**
 * SCIM Sync applies directory changes over the web app's `/api/internal/scim/*` routes. Only the
 * `cloudflare-scim-sync` workload may send it.
 */
export const STS_WEB_SCIM_SYNC = { audience: 'web', scope: 'web:scim.sync' } as const;

/**
 * User Data Export tells the web app that an export is ready
 * (`/api/internal/user-data-exports/ready`). Only the `user-data-export` workload may send it.
 */
export const STS_WEB_USER_DATA_EXPORT_READY = {
  audience: 'web',
  scope: 'web:user-data-exports.ready',
} as const;

/** The auto-routing benchmark writes pool pins at the web app. Only `auto-routing-benchmark` may send it. */
export const STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE = {
  audience: 'web',
  scope: 'web:auto-routing.pool-pins.write',
} as const;

/** The auto-routing benchmark reads usage receipts from the web app. Only `auto-routing-benchmark` may send it. */
export const STS_WEB_USAGE_RECEIPTS_READ = {
  audience: 'web',
  scope: 'web:usage.receipts.read',
} as const;

/**
 * The auto-routing benchmark reads the production routing profile from the web app. Only
 * `auto-routing-benchmark` may send it.
 */
export const STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ = {
  audience: 'web',
  scope: 'web:auto-routing.production-profile.read',
} as const;

/**
 * The auto-routing benchmark's grader records its own LLM usage at the web app's
 * `/api/internal/usage/record`. Only `auto-routing-benchmark` may send it.
 */
export const STS_WEB_USAGE_RECORD_BENCHMARK_GRADER = {
  audience: 'web',
  scope: 'web:usage.benchmark-grader.record',
} as const;

/**
 * The auto-routing classifier records its own LLM usage at the web app's
 * `/api/internal/usage/record`. Only the `auto-routing` workload may send it.
 */
export const STS_WEB_USAGE_RECORD_CLASSIFIER = {
  audience: 'web',
  scope: 'web:usage.classifier.record',
} as const;

/**
 * The AI gateway in the US region hands a usage write (usage record and Enkrypt record) to the
 * Frankfurt web app. Only the `ai-gateway` workload may send it: the web app runs in Frankfurt
 * only, and STS refuses a workload its own audience.
 */
export const STS_WEB_USAGE_RECORD_REGION_HANDOFF = {
  audience: 'web',
  scope: 'web:usage.region-handoff.record',
} as const;

/**
 * The notifications Worker reads the glanceable agents snapshot from the web app
 * (`/api/internal/glanceable-agents-snapshot`). Only the `notifications` workload may send it.
 */
export const STS_WEB_GLANCEABLE_SNAPSHOT_READ = {
  audience: 'web',
  scope: 'web:glanceable-snapshot.read',
} as const;

/**
 * Cloud Agent reads a BYOC connection or Vercel credential enrollment at the web app's
 * `/api/internal/byoc/*` `GET` routes. Only the `cloud-agent-next` workload may send it.
 */
export const STS_WEB_BYOC_CREDENTIALS_READ = {
  audience: 'web',
  scope: 'web:byoc-credentials.read',
} as const;

/**
 * Cloud Agent projects a Vercel build status onto a BYOC credential
 * (`PATCH /api/internal/byoc/vercel-credentials/{credentialId}`). Only the `cloud-agent-next`
 * workload may send it.
 */
export const STS_WEB_BYOC_CREDENTIALS_WRITE = {
  audience: 'web',
  scope: 'web:byoc-credentials.write',
} as const;

/**
 * Cloud Agent refreshes a hosted workspace's pull request summary
 * (`POST /api/internal/cloud-agent-next/hosted-workspace-pull-request/refresh`). Only the
 * `cloud-agent-next` workload may send it.
 */
export const STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH = {
  audience: 'web',
  scope: 'web:hosted-workspace-pull-requests.refresh',
} as const;

/**
 * Cloud Agent asks the web app to authorize a bot grant before it starts a session
 * (`/api/internal/work-grants/authorize-cloud-agent-bot`). Only the `cloud-agent-next` workload
 * may send it.
 */
export const STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE = {
  audience: 'web',
  scope: 'web:cloud-agent-bot.authorize',
} as const;

/**
 * The AI gateway, Cloud Agent and UTS ask the web app to validate a bot link
 * (`/api/internal/work-grants/validate-bot-link`).
 */
export const STS_WEB_BOT_LINK_VALIDATE = {
  audience: 'web',
  scope: 'web:bot-link.validate',
} as const;

/**
 * Cloud Agent calls back the web app when a bot session ends
 * (`/api/internal/bot-session-callback/{id}`). Only the `cloud-agent-next` workload may send it.
 */
export const STS_WEB_BOT_SESSION_CALLBACK = {
  audience: 'web',
  scope: 'web:bot-session.callback',
} as const;

/**
 * Cloud Agent calls back the web app with a security analysis result
 * (`/api/internal/security-analysis-callback/{id}`). Only the `cloud-agent-next` workload may
 * send it.
 */
export const STS_WEB_SECURITY_ANALYSIS_CALLBACK = {
  audience: 'web',
  scope: 'web:security-analysis.callback',
} as const;

/**
 * Cloud Agent reports a code review agent's status to the web app
 * (`/api/internal/code-review-status/{reviewId}`). Only the `cloud-agent-next` workload may send
 * it.
 */
export const STS_WEB_CODE_REVIEW_AGENT_CALLBACK = {
  audience: 'web',
  scope: 'web:code-review.agent-callback',
} as const;

/**
 * The Code Review Worker writes a review's status to the web app
 * (`POST /api/internal/code-review-status/{reviewId}`). Only the `kilo-code-review-worker`
 * workload may send it.
 */
export const STS_WEB_CODE_REVIEW_STATUS_CALLBACK = {
  audience: 'web',
  scope: 'web:code-review.status-callback',
} as const;

/**
 * Cloud Agent calls back Webhook Agent Ingest when an execution ends (`/api/callbacks/execution`).
 * Only the `cloud-agent-next` workload may send it.
 */
export const STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK = {
  audience: 'webhook-agent-ingest',
  scope: 'webhook-agent-ingest:execution.callback',
} as const;

/**
 * Cloud Agent calls back Security Auto Analysis with an analysis result
 * (`/internal/security-analysis-callback/{id}`). Only the `cloud-agent-next` workload may send it.
 */
export const STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK = {
  audience: 'security-auto-analysis',
  scope: 'security-auto-analysis:analysis.callback',
} as const;

/**
 * Cloud Agent calls back Security Auto Analysis with a remediation result
 * (`/internal/security-remediation-callback/{attemptId}`). Only the `cloud-agent-next` workload
 * may send it.
 */
export const STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK = {
  audience: 'security-auto-analysis',
  scope: 'security-auto-analysis:remediation.callback',
} as const;

/** The web app dispatches a review to the Code Review Worker. Only the `web` workload may send it. */
export const STS_CODE_REVIEW_DISPATCH = {
  audience: 'code-review',
  scope: 'code-review:review.dispatch',
} as const;

/** The web app reads a review's status from the Code Review Worker. Only the `web` workload may send it. */
export const STS_CODE_REVIEW_STATUS_READ = {
  audience: 'code-review',
  scope: 'code-review:review.status-read',
} as const;

/** The web app cancels a review at the Code Review Worker. Only the `web` workload may send it. */
export const STS_CODE_REVIEW_CANCEL = {
  audience: 'code-review',
  scope: 'code-review:review.cancel',
} as const;

/** The web app retries a review from fresh at the Code Review Worker. Only the `web` workload may send it. */
export const STS_CODE_REVIEW_RETRY_FRESH = {
  audience: 'code-review',
  scope: 'code-review:review.retry-fresh',
} as const;

/** The web app dispatches a user data export; the user assertion is verified separately. */
export const STS_USER_DATA_EXPORT_DISPATCH = {
  audience: 'user-data-export',
  scope: 'user-data-export:internal.dispatch',
} as const;

/** The web app requests a download URL for a user data export. */
export const STS_USER_DATA_EXPORT_DOWNLOAD = {
  audience: 'user-data-export',
  scope: 'user-data-export:internal.download',
} as const;

/** These scopes authenticate Web as the caller, not the user or organization it acts for. */
export const STS_GIT_TOKEN_SERVICE_AUDIENCE = 'git-token-service';

export const STS_GIT_TOKEN_SERVICE_ROUTES = {
  '/internal/github-user-authorizations/disconnect': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    scope: 'git-token-service:github-user-authorizations.disconnect',
  },
  '/internal/github-user-authorizations/token': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    scope: 'git-token-service:github-user-authorizations.token',
  },
  '/internal/gitlab/credentials': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    scope: 'git-token-service:gitlab-credentials.resolve',
  },
  '/internal/bitbucket/repositories': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    scope: 'git-token-service:bitbucket.repositories.read',
  },
  '/internal/bitbucket/workspace-access-token': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    scope: 'git-token-service:bitbucket.workspace-access-token',
  },
  '/internal/bitbucket/code-review/pull-request': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    scope: 'git-token-service:bitbucket.pull-request.read',
  },
  '/internal/bitbucket/code-review/pull-request-summary': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    // The summary read is the same purpose-bound pull-request read. Reusing the
    // scope keeps every existing Code Reviewer grant valid: no new consent.
    scope: 'git-token-service:bitbucket.pull-request.read',
  },
  '/internal/bitbucket/code-review/webhooks/ensure': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    scope: 'git-token-service:bitbucket.webhooks.ensure',
  },
  '/internal/bitbucket/code-review/webhooks/delete': {
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    scope: 'git-token-service:bitbucket.webhooks.delete',
  },
} as const;

/**
 * The web app invalidates a user's session access at Session Ingest's service-only
 * `POST /internal/session-access/invalidate`. Only the `web` workload may send it. UTS's user
 * scopes under the same audience (`session-ingest:sessions.*`) are a separate registry and never
 * verify as STS tokens.
 */
export const STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE = {
  audience: 'session-ingest',
  scope: 'session-ingest:session-access.invalidate',
} as const;

export const STS_SESSION_INGEST_ACCOUNT_ERASURE = {
  audience: 'session-ingest',
  scope: 'session-ingest:account-erasure.delete-leaf',
} as const;

/** Web reads the active-session list; the user assertion is verified separately. */
export const STS_SESSION_INGEST_ACTIVE_SESSIONS_READ = {
  audience: 'session-ingest',
  scope: 'session-ingest:active-sessions.read',
} as const;

/** Web notifies a CLI connection of a rename; the user assertion is verified separately. */
export const STS_SESSION_INGEST_SESSION_RENAME_NOTIFY = {
  audience: 'session-ingest',
  scope: 'session-ingest:session-rename.notify',
} as const;

export const STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY = {
  audience: 'session-ingest',
  scope: 'session-ingest:workspace-updates.notify',
} as const;

export const STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ = {
  audience: 'session-ingest',
  scope: 'session-ingest:security-analysis.result.read',
} as const;

/** Web alone can close sockets after it commits a device session revocation. */
export const STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE = {
  audience: 'session-ingest',
  scope: 'session-ingest:device-sessions.close',
} as const;

/** Web alone can close sockets after it commits a device session revocation. */
export const STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE = {
  audience: 'event-service',
  scope: 'event-service:device-sessions.close',
} as const;

export const EVENT_SERVICE_PRODUCTION_ORIGIN = 'https://events.kiloapps.io';
export const SESSION_INGEST_PRODUCTION_ORIGIN = 'https://ingest.kilosessions.ai';

/**
 * The web app calls Security Auto Analysis's web-called `/internal/*` routes, except the Cloud
 * Agent callbacks (`/internal/security-analysis-callback/*` and
 * `/internal/security-remediation-callback/*`), which accept only their own callback scopes. Only
 * the `web` workload may send it.
 */
export const STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL = {
  audience: 'security-auto-analysis',
  scope: 'security-auto-analysis:internal.call',
} as const;

/**
 * The web app calls Model Eval Ingest's web-called `/internal/*` routes. Only the `web` workload
 * may send it.
 */
export const STS_MODEL_EVAL_INGEST_INTERNAL_CALL = {
  audience: 'model-eval-ingest',
  scope: 'model-eval-ingest:internal.call',
} as const;

/**
 * The web app calls Webhook Agent Ingest's web-called `/internal/*` routes. Only the `web`
 * workload may send it.
 */
export const STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL = {
  audience: 'webhook-agent-ingest',
  scope: 'webhook-agent-ingest:internal.call',
} as const;

/**
 * The web app calls Session Sync's web-called `/internal/*` routes. Only the `web` workload may
 * send it.
 */
export const STS_SESSION_SYNC_INTERNAL_CALL = {
  audience: 'session-sync',
  scope: 'session-sync:internal.call',
} as const;

/**
 * The Cloud Agent control plane owns the hosted session lifecycle in Session Sync: it precreates a
 * session before a sandbox exists, moves the producer lease on sandbox replacement, updates hosted
 * metadata, and brokers deletion (`/internal/sessions/:id/*`). `session-ingest` may also send it, to
 * tombstone a session through its durable worktree-deletion journal and to carry a user rename; it
 * never creates or advances a hosted session. The web app has no hosted lifecycle authority.
 */
export const STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE = {
  audience: 'session-sync',
  scope: 'session-sync:hosted-lifecycle.write',
} as const;

/**
 * The web app and the Cloud Agent control plane read one user's compact session summary index
 * (`/internal/users/:userID/sessions/*`) instead of fanning out to per-session objects. Only those
 * two workloads may send it.
 */
export const STS_SESSION_SYNC_SUMMARIES_READ = {
  audience: 'session-sync',
  scope: 'session-sync:summaries.read',
} as const;

/**
 * The web app calls the Notifications Worker's web-called `/internal/*` routes. Only the `web`
 * workload may send it.
 */
export const STS_NOTIFICATIONS_INTERNAL_CALL = {
  audience: 'notifications',
  scope: 'notifications:internal.call',
} as const;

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
export const STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH = {
  audience: 'notifications',
  scope: 'notifications:low-balance.dispatch',
} as const;

/**
 * The web app posts a message into a user's bot conversation on the user's behalf
 * (`POST /internal/v1/post-message-as-user`, services/kilo-chat/src/routes/internal.ts). Only the
 * `web` workload may send it, from `postMessageAsUser` in
 * `apps/web/src/lib/kiloclaw/kilo-chat-internal-client.ts`, which the kiloclaw router's
 * `installFromSource` reaches through `apps/web/src/lib/kiloclaw/install-dispatch.ts`. Two Workers
 * reach Kilo Chat over RPC service bindings to its `KiloChatService` entrypoint instead, outside
 * STS and with no token: Webhook Agent Ingest posts the same way through `postMessageAsUser`, and
 * KiloClaw calls `destroySandboxData` through its `KILO_CHAT` binding
 * (`services/kiloclaw/wrangler.jsonc`).
 */
export const STS_KILO_CHAT_MESSAGES_POST_AS_USER = {
  audience: 'kilo-chat',
  scope: 'kilo-chat:messages.post-as-user',
} as const;

/** The web app reads Auto Routing's admin routes. Only the `web` workload may send it. */
export const STS_AUTO_ROUTING_ADMIN_READ = {
  audience: 'auto-routing',
  scope: 'auto-routing:admin.read',
} as const;

/** The web app writes through Auto Routing's admin routes. Only the `web` workload may send it. */
export const STS_AUTO_ROUTING_ADMIN_WRITE = {
  audience: 'auto-routing',
  scope: 'auto-routing:admin.write',
} as const;

/** The AI Gateway asks Auto Routing for a routing decision. Only the `ai-gateway` workload may send it. */
export const STS_AUTO_ROUTING_DECIDE = {
  audience: 'auto-routing',
  scope: 'auto-routing:decide',
} as const;

/** Auto Routing reads the gateway's organization model policy for a member. */
export const STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ = {
  audience: 'ai-gateway',
  scope: 'ai-gateway:auto-routing.denied-models.read',
} as const;

/** A persisted benchmark assignment forwarded by the Benchmark Worker. */
export const STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE = {
  audience: 'ai-gateway',
  scope: 'ai-gateway:benchmark-case.inference',
} as const;

/**
 * Reads the Auto Routing Benchmark's routing tables. Only the `web`, `ai-gateway` and
 * `auto-routing` workloads may send it: Auto Routing from
 * `services/auto-routing/src/benchmark-origin.ts`; the AI Gateway through web-shared's
 * `auto-routing-table-cache.ts` and `auto-routing-benchmark-admin-client.ts`
 * (`/admin/routing-table`); the web app from the admin `benchmark-routing-table` route,
 * `models-router` and `custom-router-benchmarks-router`. One shared scope fits because all three
 * read the same read-only data, and the token's subject names the caller.
 */
export const STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ = {
  audience: 'auto-routing-benchmark',
  scope: 'auto-routing-benchmark:routing-tables.read',
} as const;

/** Auto Routing forwards an authenticated client's evaluation request to the benchmark Worker. */
export const STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL = {
  audience: 'auto-routing-benchmark',
  scope: 'auto-routing-benchmark:client-eval.execute',
} as const;

/** The web app reads the Auto Routing Benchmark's admin routes. Only the `web` workload may send it. */
export const STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ = {
  audience: 'auto-routing-benchmark',
  scope: 'auto-routing-benchmark:admin.read',
} as const;

/**
 * The web app writes through the Auto Routing Benchmark's admin routes. Only the `web` workload
 * may send it.
 */
export const STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE = {
  audience: 'auto-routing-benchmark',
  scope: 'auto-routing-benchmark:admin.write',
} as const;

/**
 * The AI gateway requests admission for one benchmark case (`POST /internal/case-admit`).
 * Only `ai-gateway` may mint it. The runner's HMAC capability of the same name authorizes a
 * different route and is not an STS token.
 */
export const STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE = {
  audience: 'auto-routing-benchmark',
  scope: 'auto-routing-benchmark:case-inference',
} as const;

/**
 * Prepares a Cloud Agent session through the internal `prepareSession` tRPC procedure
 * (`services/cloud-agent-next/src/router/handlers/session-prepare.ts`). The receiver admits web,
 * Code Review, and Webhook Agent Ingest. Security Auto Analysis still uses its existing path.
 */
export const STS_CLOUD_AGENT_NEXT_SESSION_PREPARE = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:session.prepare',
} as const;

/**
 * Points an existing Cloud Agent session at a new callback target through the internal
 * `updateSession` tRPC procedure
 * (`services/cloud-agent-next/src/router/handlers/session-prepare.ts`). Only the
 * `kilo-code-review-worker` workload may send it, from the `CodeReviewOrchestrator` follow-up
 * review (`services/code-review-infra/src/code-review-orchestrator.ts`). The web app's
 * `CloudAgentNextClient.updateSession` has no caller, so `web` is not a sender.
 */
export const STS_CLOUD_AGENT_NEXT_SESSION_UPDATE = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:session.update',
} as const;

/**
 * Deletes a Cloud Agent session's runtime resources through the internal `cleanupSession` tRPC
 * procedure (`services/cloud-agent-next/src/router/handlers/session-management.ts`). Only the
 * `web` workload may send it, through `CloudAgentNextClient.cleanupSession` after a failed
 * initiate: from `apps/web/src/lib/bot/tools/spawn-cloud-agent-session.ts`,
 * `apps/web/src/lib/cloud-agent-next/run-session.ts` and
 * `apps/web/src/lib/security-agent/services/analysis-service.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:session.cleanup',
} as const;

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
export const STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:balance.bypass',
} as const;

/**
 * Reads whether code review compute billing is on for a user or organization
 * (`GET /internal/code-review/billing/{type}/{id}`). Only the `web` workload may send it, from
 * `apps/web/src/lib/code-reviews/compute-billing.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:code-review-billing.read',
} as const;

/**
 * Reads an owner's Cloud Agent container billing mode for one instance size. The route is
 * `GET /internal/containers/billing/{type}/{id}/{instance}` and accepts any billing owner type;
 * the only sender calls `GET /internal/containers/billing/user/{id}/{instance}`. Only the `web`
 * workload may send it, from `apps/web/src/lib/cloud-agent/compute-billing-mode.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:container-billing.read',
} as const;

/**
 * Reads whether an organization or a user is enrolled in Vercel compute
 * (`GET /internal/byoc/vercel-enrollment/{organizationId}` and
 * `GET /internal/byoc/vercel-enrollment/user/{userId}`). Only the `web` workload may send it, from
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:byoc-enrollment.read',
} as const;

/**
 * Reads the current Vercel runtime wrapper identity: version, release date and digest
 * (`GET /internal/byoc/vercel-runtime-identity`). Only the `web` workload may send it, from
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:byoc-runtime-identity.read',
} as const;

/**
 * Starts a BYOC Vercel snapshot build for an enrolled owner
 * (`POST /internal/byoc/vercel-snapshot-build/start`). Only the `web` workload may send it, from
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:byoc-snapshot-build.start',
} as const;

/**
 * Cleans up a BYOC Vercel snapshot build's resources
 * (`POST /internal/byoc/vercel-snapshot-build/cleanup`). Only the `web` workload may send it, from
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:byoc-snapshot-build.cleanup',
} as const;

/**
 * Runs the AWS setup actions for a BYOC AWS connection (`POST /internal/byoc/aws/setup`). Only the
 * `web` workload may send it, from `apps/web/src/lib/cloud-agent-next/aws-setup-client.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:byoc.aws-setup',
} as const;

/**
 * Closes a removed organization member's live Cloud Agent streams
 * (`POST /internal/streams/close`). Only the `web` workload may send it, from organization member
 * removal through `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:streams.close',
} as const;

/**
 * Reads the approval binding and command of the oldest pending permission on an owned session for
 * the home widget (`POST /internal/widgets/approval-key`). Only the `web` workload may send it,
 * from the glanceable agents snapshot through
 * `apps/web/src/lib/cloud-agent-next/cloud-agent-internal-api.ts`.
 */
export const STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:widget-approval-key.read',
} as const;

export const STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD = {
  audience: 'cloud-agent-next',
  scope: 'cloud-agent-next:org-pending-interactions.forward',
} as const;

/**
 * A GitHub Actions job asks the web app to mint the one-hour catalog API token
 * (`POST /api/internal/mcp-catalog/token`): the MCP catalog dump and the kilo-app changelog jobs.
 */
export const STS_WEB_MCP_CATALOG_TOKEN_MINT = {
  audience: 'web',
  scope: 'web:mcp-catalog-token.mint',
} as const;

export const STS_WEB_MODELS_HEALTH_READ = {
  audience: 'web',
  scope: 'web:models-health.read',
} as const;

export const MODELS_HEALTH_OUTCOME_HEADER = 'x-kilo-models-health-outcome';

/** The `web-health-check` Worker probes the web app's uptime endpoint (`GET /api/up`). */
export const STS_WEB_UPTIME_READ = { audience: 'web', scope: 'web:uptime.read' } as const;

/** The `web-health-check` Worker probes the code review health endpoint (`GET /api/code-reviews/up`). */
export const STS_WEB_CODE_REVIEWS_HEALTH_READ = {
  audience: 'web',
  scope: 'web:code-reviews-health.read',
} as const;

/** The `web-health-check` Worker probes the Cloud Agent dispatch health endpoint. */
export const STS_WEB_DISPATCH_HEALTH_READ = {
  audience: 'web',
  scope: 'web:dispatch-health.read',
} as const;

/**
 * The three web health endpoints state their own verdict in this header beside the HTTP status
 * they have always answered with, so a reader never mistakes a status some earlier layer produced
 * (a refused credential, a key-set fault) or a response that completed without a verdict for the
 * endpoint's answer.
 */
export const WEB_HEALTH_OUTCOME_HEADER = 'x-kilo-health-outcome';

export type WebHealthOutcome = 'healthy' | 'unhealthy' | 'indeterminate';

/** Lets Bouncer Watch request its own short-lived CLI credential from the web app. */
export const STS_WEB_WATCH_BOT_TOKEN_MINT = {
  audience: 'web',
  scope: 'web:bot-token.watch.mint',
} as const;

/** Lets Auto Routing Benchmark request its approved bot's existing token from Web. */
export const STS_WEB_BENCHMARK_BOT_TOKEN_MINT = {
  audience: 'web',
  scope: 'web:bot-token.benchmark.mint',
} as const;

/**
 * The web app imports one explicitly approved app account into UTS
 * (`POST /internal/accounts/import`, `packages/uts-contracts` `UTS_ACCOUNT_IMPORT_SCOPE`). Only
 * the production `web` workload is granted it (D151); UTS checks the workload again.
 */
export const STS_UTS_ACCOUNTS_IMPORT = {
  audience: 'uts',
  scope: 'uts:accounts.import',
} as const;

/**
 * The web app asks UTS whether one app account exists (`POST /internal/accounts/check`), the
 * read beside the import. Only the production `web` workload is granted it (D151).
 */
export const STS_UTS_ACCOUNTS_READ = {
  audience: 'uts',
  scope: 'uts:accounts.read',
} as const;

/**
 * The notifications Worker asks UTS which mobile delivery registrations' grants are live
 * (`POST /internal/grants/live`) before it sends to one, and the web app asks before a
 * registration replaces another account's row. Only the production `notifications` and `web`
 * workloads are granted it; UTS checks the workload again.
 */
export const STS_UTS_GRANTS_LIVE_READ = {
  audience: 'uts',
  scope: 'uts:grants.live.read',
} as const;

/**
 * The web admin console removes one UTS signing key
 * (`POST /internal/keys/revoke-kid`, design 5.7) after a passkey step-up. Only the production
 * `web` workload is granted it; UTS checks the workload, the scope and the environment again.
 */
export const STS_UTS_KEYS_REVOKE_KID = {
  audience: 'uts',
  scope: 'uts:keys.revoke-kid',
} as const;

/**
 * The web admin console lifts one account's credential-recovery quarantine
 * (`POST /internal/recovery/clear`, 0051) after the admin console's target-bound passkey step-up.
 * Only the production `web` workload is granted it; UTS checks the workload, the scope and the
 * environment again.
 */
export const STS_UTS_RECOVERY_CLEAR = {
  audience: 'uts',
  scope: 'uts:recovery.clear',
} as const;
/**
 * The web app registers the browser's Vercel JA4 fingerprint for one `kilo-web` authorization
 * transaction (`POST /internal/signup-ja4`, `UTS_SIGNUP_JA4_SCOPE`) before redirecting to UTS.
 * Only the exact production and custom staging `web` deployments hold this grant.
 */
export const STS_UTS_SIGNUP_JA4_WRITE = {
  audience: 'uts',
  scope: 'uts:signup-ja4.write',
} as const;

/** Hash-only PAT lookup on the UTS issuer; workload grants are separate. */
export const STS_UTS_PAT_LOOKUP = { audience: 'uts', scope: 'uts:pats.lookup' } as const;
/** Hash-only org bot key lookup on the UTS issuer; workload grants are separate. */
export const STS_UTS_BOT_KEY_LOOKUP = {
  audience: 'uts',
  scope: 'uts:bot-keys.lookup',
} as const;
/**
 * Hash-only lookup of a `/v1` Sandbox API PAT on the UTS issuer. The Cloud Agent workload grants
 * it, and the route answers only the three `cloud-agent-next:sandboxes.v1.*` targets, so that
 * workload never resolves an inference PAT and the gateway never reaches the sandbox route.
 */
export const STS_UTS_SANDBOX_PAT_LOOKUP = {
  audience: 'uts',
  scope: 'uts:sandbox-pats.lookup',
} as const;
export const STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT = {
  audience: 'uts',
  scope: 'uts:selected-organization-grants.current',
} as const;

/**
 * The Cloud Agent workload issues one sandbox grant at launch
 * (`POST /internal/sandbox-grants`, `packages/uts-contracts` `UTS_SANDBOX_GRANT_ISSUE_SCOPE`).
 * Registered so a policy can grant it; no shipped policy grants it yet.
 */
export const STS_UTS_SANDBOX_GRANT_ISSUE = {
  audience: 'uts',
  scope: 'uts:sandbox-grant.issue',
} as const;

/**
 * The same workload's sandbox broker mints one token per destination scope
 * (`POST /internal/sandbox-tokens`, `UTS_SANDBOX_TOKEN_MINT_SCOPE`). Registered so a policy can
 * grant it; no shipped policy grants it yet.
 */
export const STS_UTS_SANDBOX_TOKEN_MINT = {
  audience: 'uts',
  scope: 'uts:sandbox-token.mint',
} as const;

export const STS_UTS_RUNTIME_HANDLE_ISSUE = {
  audience: 'uts',
  scope: 'uts:runtime-handle.issue',
} as const;

export const STS_UTS_RUNTIME_HANDLE_VERIFY = {
  audience: 'uts',
  scope: 'uts:runtime-handle.verify',
} as const;

export const STS_UTS_PREVIEW_SESSION_ISSUE = {
  audience: 'uts',
  scope: 'uts:preview-session.issue',
} as const;

export const STS_UTS_PREVIEW_SESSION_VERIFY = {
  audience: 'uts',
  scope: 'uts:preview-session.verify',
} as const;

/**
 * The pages-dev Worker exchanges a sign-in code at the web app's `/api/pages-auth/exchange` with a
 * scoped token instead of the shared deployment secret. Only the `pages-dev` workload may send it.
 */
export const STS_WEB_PAGES_AUTH_EXCHANGE = {
  audience: 'web',
  scope: 'web:pages-auth.exchange',
} as const;

/**
 * The same Worker searches or resolves one organization member at
 * `/api/pages-auth/organization-members`. Only `pages-dev` may send it.
 */
export const STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ = {
  audience: 'web',
  scope: 'web:pages-auth.organization-members.read',
} as const;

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
export const STS_SCOPE_REGISTRY: StsScopeRegistry = {
  web: {
    scopes: [
      'web:sts.canary',
      STS_USAGE_RECORD.scope,
      STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH.scope,
      STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE.scope,
      STS_WEB_COMPUTE_BALANCE_ALERT.scope,
      STS_WEB_SCIM_SYNC.scope,
      STS_WEB_USER_DATA_EXPORT_READY.scope,
      STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE.scope,
      STS_WEB_USAGE_RECEIPTS_READ.scope,
      STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ.scope,
      STS_WEB_USAGE_RECORD_BENCHMARK_GRADER.scope,
      STS_WEB_USAGE_RECORD_CLASSIFIER.scope,
      STS_WEB_USAGE_RECORD_REGION_HANDOFF.scope,
      STS_WEB_GLANCEABLE_SNAPSHOT_READ.scope,
      STS_WEB_BYOC_CREDENTIALS_READ.scope,
      STS_WEB_BYOC_CREDENTIALS_WRITE.scope,
      STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH.scope,
      STS_WEB_BOT_SESSION_CALLBACK.scope,
      STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE.scope,
      STS_WEB_SECURITY_ANALYSIS_CALLBACK.scope,
      'web:security-analysis.principal.resolve',
      'web:work-grant-link.validate',
      'web:cloud-agent-automation.authorize',
      STS_WEB_BOT_LINK_VALIDATE.scope,
      'web:uts-sign-in.resolve',
      'web:uts-sign-in.create',
      'web:uts-sso.resolve',
      'web:uts-orgs.list',
      STS_WEB_CODE_REVIEW_AGENT_CALLBACK.scope,
      STS_WEB_CODE_REVIEW_STATUS_CALLBACK.scope,
      STS_WEB_MCP_CATALOG_TOKEN_MINT.scope,
      STS_WEB_MODELS_HEALTH_READ.scope,
      STS_WEB_UPTIME_READ.scope,
      STS_WEB_CODE_REVIEWS_HEALTH_READ.scope,
      STS_WEB_DISPATCH_HEALTH_READ.scope,
      STS_WEB_WATCH_BOT_TOKEN_MINT.scope,
      STS_WEB_BENCHMARK_BOT_TOKEN_MINT.scope,
      STS_WEB_PAGES_AUTH_EXCHANGE.scope,
      STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ.scope,
      STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ.scope,
    ],
  },
  'usage-ingest': { scopes: ['usage-ingest:sts.canary', STS_USAGE_PUBLISH.scope] },
  [STS_CREDENTIAL_ISSUANCE_PUBLISH.audience]: { scopes: [STS_CREDENTIAL_ISSUANCE_PUBLISH.scope] },
  [STS_DENIED_PROBE.audience]: { scopes: [STS_DENIED_PROBE.scope] },
  'uts-feed': { scopes: ['uts-feed:revocation.read'] },
  uts: {
    scopes: [
      'uts:authority.sync',
      'uts:subjects.revoke',
      'uts:browser-sessions.end',
      'uts:device-sessions.end',
      'uts:api-credentials.revoke',
      'uts:token-exchange',
      'uts:delegation-renew',
      'uts:bot-token.mint',
      'uts:ci-bot-account.provision',
      'uts:workflow-token.mint',
      'uts:workflow-grant.migrate-git-forge',
      STS_UTS_KEYS_REVOKE_KID.scope,
      STS_UTS_RECOVERY_CLEAR.scope,
      'uts:work-grant.revoke',
      'uts:work-grant.derive',
      'uts:work-grant.runtime',
      'uts:discord-stream.register',
      'uts:discord-stream.issue',
      'uts:discord-stream.redeem',
      STS_UTS_ACCOUNTS_IMPORT.scope,
      STS_UTS_ACCOUNTS_READ.scope,
      STS_UTS_GRANTS_LIVE_READ.scope,
      STS_UTS_SANDBOX_GRANT_ISSUE.scope,
      STS_UTS_SANDBOX_TOKEN_MINT.scope,
      STS_UTS_RUNTIME_HANDLE_ISSUE.scope,
      STS_UTS_RUNTIME_HANDLE_VERIFY.scope,
      STS_UTS_PREVIEW_SESSION_ISSUE.scope,
      STS_UTS_PREVIEW_SESSION_VERIFY.scope,
      STS_UTS_PAT_LOOKUP.scope,
      STS_UTS_BOT_KEY_LOOKUP.scope,
      STS_UTS_SANDBOX_PAT_LOOKUP.scope,
      STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT.scope,
      STS_UTS_SIGNUP_JA4_WRITE.scope,
    ],
  },
  [STS_SECURE_PROXY_FORWARD.audience]: { scopes: [STS_SECURE_PROXY_FORWARD.scope] },
  [STS_BYOK_KMS_CREATE.audience]: {
    scopes: [STS_BYOK_KMS_CREATE.scope, STS_BYOK_KMS_DECRYPT.scope],
  },
  o11y: {
    scopes: [
      STS_O11Y_API_METRICS_WRITE.scope,
      STS_O11Y_ALERTING_READ.scope,
      STS_O11Y_ALERTING_WRITE.scope,
    ],
  },
  'ai-attribution': {
    scopes: [STS_AI_ATTRIBUTION_ADMIN_READ.scope, STS_AI_ATTRIBUTION_ADMIN_WRITE.scope],
  },
  'security-sync': {
    scopes: [STS_SECURITY_SYNC_MANUAL_SYNC.scope, STS_SECURITY_SYNC_DISMISS_FINDING.scope],
  },
  [STS_GITHUB_APP_RELAY_STS_MINT.audience]: {
    scopes: [STS_GITHUB_APP_RELAY_STS_MINT.scope],
  },
  // One scope per caller of the GitHub egress, `<audience>:<caller>`. These are the v1
  // installation-token callers; a workload may mint one only after its STS policy grants it.
  'github-egress-rest': {
    scopes: [
      'github-egress-rest:git-token-service',
      'github-egress-rest:cloud-agent-next',
      'github-egress-rest:web',
      'github-egress-rest:cloudflare-security-sync',
      'github-egress-rest:security-auto-analysis',
    ],
  },
  'github-egress-git': {
    scopes: [
      'github-egress-git:git-token-service',
      'github-egress-git:cloud-agent-next',
      'github-egress-git:web',
      'github-egress-git:cloudflare-security-sync',
      'github-egress-git:security-auto-analysis',
    ],
  },
  [STS_BOUNCER_DECIDE.audience]: {
    scopes: [
      STS_BOUNCER_DECIDE.scope,
      STS_BOUNCER_USAGE_WRITE.scope,
      STS_BOUNCER_SIGNUP_DECIDE.scope,
    ],
  },
  'webhook-agent-ingest': {
    scopes: [
      STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK.scope,
      STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL.scope,
    ],
  },
  'security-auto-analysis': {
    scopes: [
      STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK.scope,
      STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK.scope,
      STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL.scope,
    ],
  },
  'code-review': {
    scopes: [
      STS_CODE_REVIEW_DISPATCH.scope,
      STS_CODE_REVIEW_STATUS_READ.scope,
      STS_CODE_REVIEW_CANCEL.scope,
      STS_CODE_REVIEW_RETRY_FRESH.scope,
    ],
  },
  'user-data-export': {
    scopes: [STS_USER_DATA_EXPORT_DISPATCH.scope, STS_USER_DATA_EXPORT_DOWNLOAD.scope],
  },
  [STS_GIT_TOKEN_SERVICE_AUDIENCE]: {
    // Two routes can share one purpose-bound read scope (the pull-request read
    // and its summary read), so the registry lists each scope once.
    scopes: [...new Set(Object.values(STS_GIT_TOKEN_SERVICE_ROUTES).map(route => route.scope))],
  },
  'event-service': { scopes: [STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE.scope] },
  'session-ingest': {
    scopes: [
      STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE.scope,
      STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE.scope,
      STS_SESSION_INGEST_ACCOUNT_ERASURE.scope,
      STS_SESSION_INGEST_ACTIVE_SESSIONS_READ.scope,
      STS_SESSION_INGEST_SESSION_RENAME_NOTIFY.scope,
      STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY.scope,
      STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ.scope,
    ],
  },
  'model-eval-ingest': {
    scopes: [STS_MODEL_EVAL_INGEST_INTERNAL_CALL.scope],
  },
  'session-sync': {
    scopes: [
      STS_SESSION_SYNC_INTERNAL_CALL.scope,
      STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.scope,
      STS_SESSION_SYNC_SUMMARIES_READ.scope,
    ],
  },
  notifications: {
    scopes: [STS_NOTIFICATIONS_INTERNAL_CALL.scope, STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH.scope],
  },
  'kilo-chat': { scopes: [STS_KILO_CHAT_MESSAGES_POST_AS_USER.scope] },
  'auto-routing': {
    scopes: [
      STS_AUTO_ROUTING_ADMIN_READ.scope,
      STS_AUTO_ROUTING_ADMIN_WRITE.scope,
      STS_AUTO_ROUTING_DECIDE.scope,
    ],
  },
  'ai-gateway': {
    scopes: [
      STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ.scope,
      STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE.scope,
    ],
  },
  'auto-routing-benchmark': {
    scopes: [
      STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ.scope,
      STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ.scope,
      STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE.scope,
      STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE.scope,
      STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL.scope,
    ],
  },
  'cloud-agent-next': {
    scopes: [
      STS_CLOUD_AGENT_NEXT_SESSION_PREPARE.scope,
      STS_CLOUD_AGENT_NEXT_SESSION_UPDATE.scope,
      STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP.scope,
      STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS.scope,
      STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ.scope,
      STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ.scope,
      STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ.scope,
      STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ.scope,
      STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START.scope,
      STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP.scope,
      STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP.scope,
      STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE.scope,
      STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ.scope,
      STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD.scope,
    ],
  },
  // STS's own internal secret-CRUD routes (`secret-crud.ts`); only the `web` workload's
  // production grant may mint it, and STS verifies the token on those routes itself.
  sts: { scopes: ['sts:secret-crud'] },
  // Internal Read Proxy (`services/internal-read-proxy`): admin read-replica token management
  // and demotion revocation; granted to `web` in production and custom staging only.
  [INTERNAL_READ_PROXY_AUDIENCE]: {
    scopes: [
      STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope,
      STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE.scope,
    ],
  },
};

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
