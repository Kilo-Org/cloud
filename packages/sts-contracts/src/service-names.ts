/**
 * Canonical spellings of the service-token audience/scope pairs that STS registers and UTS
 * contracts name for the same operations, plus the secret-CRUD approval constraints both
 * boundary parsers share. This is a leaf module: it imports nothing, so `@kilocode/uts-contracts`
 * can consume it through the `@kilocode/sts-contracts/service-names` subpath without pulling in
 * the STS runtime contracts, and no grant, registration or admission rule lives here. STS
 * registers each pair in `scopes.ts`; UTS keeps its own receiver checks and export names.
 */

/** Every STS token for the UTS internal routes names this audience. */
export const STS_UTS_AUTHORITY_SYNC = { audience: 'uts', scope: 'uts:authority.sync' } as const;

/** Subject revocation and unblock at UTS (`POST /internal/subjects/<operation>`). */
export const STS_UTS_SUBJECTS_REVOKE = { audience: 'uts', scope: 'uts:subjects.revoke' } as const;

/** Ends one subject's browser sessions at UTS. */
export const STS_UTS_BROWSER_SESSIONS_END = {
  audience: 'uts',
  scope: 'uts:browser-sessions.end',
} as const;

/** Ends one subject's device sessions at UTS. */
export const STS_UTS_DEVICE_SESSIONS_END = {
  audience: 'uts',
  scope: 'uts:device-sessions.end',
} as const;

/** Revokes one subject's API credentials at UTS. */
export const STS_UTS_API_CREDENTIALS_REVOKE = {
  audience: 'uts',
  scope: 'uts:api-credentials.revoke',
} as const;

/** The RFC 8693 broker exchange at UTS (`uts:token-exchange`). */
export const STS_UTS_TOKEN_EXCHANGE = { audience: 'uts', scope: 'uts:token-exchange' } as const;

/** Renews a personal runtime delegation at UTS (`uts:delegation-renew`). */
export const STS_UTS_DELEGATION_RENEW = { audience: 'uts', scope: 'uts:delegation-renew' } as const;

/** Mints a bot account's UTS access token (`POST /internal/bot-tokens`). */
export const STS_UTS_BOT_TOKEN_MINT = { audience: 'uts', scope: 'uts:bot-token.mint' } as const;

/** Provisions a CI bot account at UTS. */
export const STS_UTS_CI_BOT_ACCOUNT_PROVISION = {
  audience: 'uts',
  scope: 'uts:ci-bot-account.provision',
} as const;

/** Mints an unattended workflow token at UTS (`POST /internal/workflow-tokens`). */
export const STS_UTS_WORKFLOW_TOKEN_MINT = {
  audience: 'uts',
  scope: 'uts:workflow-token.mint',
} as const;

/** The audited git-forge migration mint at UTS; production `web` only. */
export const STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE = {
  audience: 'uts',
  scope: 'uts:workflow-grant.migrate-git-forge',
} as const;

/**
 * The web admin console removes one UTS signing key (`POST /internal/keys/revoke-kid`, design
 * 5.7) after a passkey step-up. Only the production `web` workload is granted it; UTS checks the
 * workload, the scope and the environment again.
 */
export const STS_UTS_KEYS_REVOKE_KID = { audience: 'uts', scope: 'uts:keys.revoke-kid' } as const;

/**
 * The web admin console lifts one account's credential-recovery quarantine
 * (`POST /internal/recovery/clear`, 0051) after the admin console's target-bound passkey
 * step-up. Only the production `web` workload is granted it; UTS checks the workload, the scope
 * and the environment again.
 */
export const STS_UTS_RECOVERY_CLEAR = { audience: 'uts', scope: 'uts:recovery.clear' } as const;

/** Revokes a work grant at UTS (`POST /internal/work-grants/revoke`). */
export const STS_UTS_WORK_GRANT_REVOKE = {
  audience: 'uts',
  scope: 'uts:work-grant.revoke',
} as const;

/** Derives a work grant at UTS (`POST /internal/work-grants/derive`). */
export const STS_UTS_WORK_GRANT_DERIVE = {
  audience: 'uts',
  scope: 'uts:work-grant.derive',
} as const;

/** Issues a bot runtime grant at UTS (`POST /internal/work-grants/runtime`). */
export const STS_UTS_WORK_GRANT_RUNTIME = {
  audience: 'uts',
  scope: 'uts:work-grant.runtime',
} as const;

/** Registers a Discord run stream at UTS (`POST /internal/discord-stream/register`). */
export const STS_UTS_DISCORD_STREAM_REGISTER = {
  audience: 'uts',
  scope: 'uts:discord-stream.register',
} as const;

/** Issues a Discord run stream ticket at UTS (`POST /internal/discord-stream/issue`). */
export const STS_UTS_DISCORD_STREAM_ISSUE = {
  audience: 'uts',
  scope: 'uts:discord-stream.issue',
} as const;

/** Redeems a Discord run stream ticket at UTS (`POST /internal/discord-stream/redeem`). */
export const STS_UTS_DISCORD_STREAM_REDEEM = {
  audience: 'uts',
  scope: 'uts:discord-stream.redeem',
} as const;

/**
 * The web app imports one explicitly approved app account into UTS
 * (`POST /internal/accounts/import`, `packages/uts-contracts` `UTS_ACCOUNT_IMPORT_SCOPE`). Only
 * the production `web` workload is granted it (D151); UTS checks the workload again.
 */
export const STS_UTS_ACCOUNTS_IMPORT = { audience: 'uts', scope: 'uts:accounts.import' } as const;

/**
 * The web app asks UTS whether one app account exists (`POST /internal/accounts/check`), the
 * read beside the import. Only the production `web` workload is granted it (D151).
 */
export const STS_UTS_ACCOUNTS_READ = { audience: 'uts', scope: 'uts:accounts.read' } as const;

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

/** Hash-only PAT lookup on the UTS issuer; workload grants are separate. */
export const STS_UTS_PAT_LOOKUP = { audience: 'uts', scope: 'uts:pats.lookup' } as const;

/** Hash-only org bot key lookup on the UTS issuer; workload grants are separate. */
export const STS_UTS_BOT_KEY_LOOKUP = { audience: 'uts', scope: 'uts:bot-keys.lookup' } as const;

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
 * The web app registers the browser's Vercel JA4 fingerprint for one `kilo-web` authorization
 * transaction (`POST /internal/signup-ja4`, `UTS_SIGNUP_JA4_SCOPE`) before redirecting to UTS.
 * Only the exact production `web` deployment holds this grant.
 */
export const STS_UTS_SIGNUP_JA4_WRITE = {
  audience: 'uts',
  scope: 'uts:signup-ja4.write',
} as const;

/** The token usage-ingest presents to the web app's STS canary route. */
export const WEB_CANARY_TOKEN = { audience: 'web', scope: 'web:sts.canary' } as const;

/** The token the web app presents to usage-ingest's STS canary verify route. */
export const USAGE_INGEST_CANARY_TOKEN = {
  audience: 'usage-ingest',
  scope: 'usage-ingest:sts.canary',
} as const;

/** UTS resolves a security-analysis principal at the web app. */
export const STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE = {
  audience: 'web',
  scope: 'web:security-analysis.principal.resolve',
} as const;

/** UTS validates a work-grant link at the web app. */
export const STS_WEB_WORK_GRANT_LINK_VALIDATE = {
  audience: 'web',
  scope: 'web:work-grant-link.validate',
} as const;

/** Cloud Agent asks the web app to authorize an automation (`web:cloud-agent-automation.authorize`). */
export const STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE = {
  audience: 'web',
  scope: 'web:cloud-agent-automation.authorize',
} as const;

/**
 * The AI gateway, Cloud Agent and UTS ask the web app to validate a bot link
 * (`/api/internal/work-grants/validate-bot-link`).
 */
export const STS_WEB_BOT_LINK_VALIDATE = {
  audience: 'web',
  scope: 'web:bot-link.validate',
} as const;

/** UTS resolves a sign-in at the web app (`web:uts-sign-in.resolve`). */
export const STS_WEB_UTS_SIGN_IN_RESOLVE = {
  audience: 'web',
  scope: 'web:uts-sign-in.resolve',
} as const;

/** UTS asks the web app to create the Web account for a first-time sign-up. */
export const STS_WEB_UTS_SIGN_IN_CREATE = {
  audience: 'web',
  scope: 'web:uts-sign-in.create',
} as const;

/** UTS resolves an organization's SSO authority at the web app (`web:uts-sso.resolve`). */
export const STS_WEB_UTS_SSO_RESOLVE = {
  audience: 'web',
  scope: 'web:uts-sso.resolve',
} as const;

/** UTS lists the organizations a Web account may act in (`web:uts-orgs.list`). */
export const STS_WEB_UTS_ORGS_LIST = { audience: 'web', scope: 'web:uts-orgs.list' } as const;

/** The STS token for the authenticated HTTPS revocation feed (audience `uts-feed`). */
export const STS_UTS_FEED_REVOCATION_READ = {
  audience: 'uts-feed',
  scope: 'uts-feed:revocation.read',
} as const;

/** Authorizes REST and GraphQL calls to `api.github.com` through the GitHub egress. */
export const STS_GITHUB_EGRESS_REST_AUDIENCE = 'github-egress-rest' as const;

/** Authorizes git smart-HTTP calls to `github.com` through the GitHub egress. */
export const STS_GITHUB_EGRESS_GIT_AUDIENCE = 'github-egress-git' as const;

/**
 * One scope per caller of the GitHub egress REST audience, `<audience>:<caller>`. These are the
 * v1 installation-token callers; a workload may mint one only after its STS policy grants it.
 * `@kilocode/github-egress-client` names the same two audiences; the caller pairs stay explicit
 * here and must not gain a caller by derivation.
 */
export const STS_GITHUB_EGRESS_REST_SCOPES = [
  { audience: STS_GITHUB_EGRESS_REST_AUDIENCE, scope: 'github-egress-rest:git-token-service' },
  { audience: STS_GITHUB_EGRESS_REST_AUDIENCE, scope: 'github-egress-rest:cloud-agent-next' },
  { audience: STS_GITHUB_EGRESS_REST_AUDIENCE, scope: 'github-egress-rest:web' },
  {
    audience: STS_GITHUB_EGRESS_REST_AUDIENCE,
    scope: 'github-egress-rest:cloudflare-security-sync',
  },
  {
    audience: STS_GITHUB_EGRESS_REST_AUDIENCE,
    scope: 'github-egress-rest:security-auto-analysis',
  },
] as const;

/** One scope per caller of the GitHub egress Git audience; the REST pairs are a separate audience. */
export const STS_GITHUB_EGRESS_GIT_SCOPES = [
  { audience: STS_GITHUB_EGRESS_GIT_AUDIENCE, scope: 'github-egress-git:git-token-service' },
  { audience: STS_GITHUB_EGRESS_GIT_AUDIENCE, scope: 'github-egress-git:web' },
  { audience: STS_GITHUB_EGRESS_GIT_AUDIENCE, scope: 'github-egress-git:cloudflare-security-sync' },
  { audience: STS_GITHUB_EGRESS_GIT_AUDIENCE, scope: 'github-egress-git:security-auto-analysis' },
] as const;

/** The audience of every `services/internal-read-proxy` token. */
export const INTERNAL_READ_PROXY_AUDIENCE = 'internal-read-proxy' as const;

export const STS_INTERNAL_READ_PROXY_TOKENS_MANAGE = {
  audience: INTERNAL_READ_PROXY_AUDIENCE,
  scope: 'internal-read-proxy:tokens.manage',
} as const;

export const STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE = {
  audience: INTERNAL_READ_PROXY_AUDIENCE,
  scope: 'internal-read-proxy:subjects.revoke',
} as const;

export const STS_INTERNAL_READ_PROXY_SENTRY_READ = {
  audience: INTERNAL_READ_PROXY_AUDIENCE,
  scope: 'internal-read-proxy:sentry.read',
} as const;

export const STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ = {
  audience: 'web',
  scope: 'web:internal-read-proxy.eligibility.read',
} as const;

/** The UTS-issued staff scope for internal-read-proxy token management. */
export const INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE =
  'internal-read-proxy:staff.manage' as const;

/** The web workload's STS token for STS's own secret-CRUD routes. */
export const STS_SECRET_CRUD = { audience: 'sts', scope: 'sts:secret-crud' } as const;

/**
 * The UTS-issued staff scope for secret-CRUD approval decisions: registered in
 * `@kilocode/uts-contracts` with `stepUp: true`, so UTS itself refuses the mint without a fresh
 * passkey ceremony on the staff browser session. STS requires this scope (not the base scope) on
 * challenge/approve/reject, on top of its own nonce + spent-`jti` binding.
 */
export const STS_SECRET_CRUD_APPROVE = {
  audience: 'sts',
  scope: 'sts:secret-crud.approve',
} as const;

/** Shortest approval nonce either boundary parser accepts. */
export const SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH = 32;

/** Longest approval nonce either boundary parser accepts. */
export const SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH = 128;

/** The action vocabulary of UTS's signed `decision_binding` claim. */
export const SECRET_CRUD_APPROVAL_ACTIONS = ['secret_crud_approve', 'secret_crud_reject'] as const;

/** The decision vocabulary of STS's secret-CRUD approval routes. */
export const SECRET_CRUD_DECISIONS = ['approve', 'reject'] as const;
