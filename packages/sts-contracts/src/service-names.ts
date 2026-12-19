import { z } from 'zod';

/**
 * Canonical audience/scope spellings shared by the STS and UTS contract packages. Leaf: imports
 * only zod, so uts-contracts consumes it via the `service-names` subpath. Registration, grants and
 * receiver checks stay with their owners.
 */
export const UTS_SERVICE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
export const UTS_SCOPE_PATTERN = /^[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9_.-]{0,62}$/;

/**
 * The org bot key lookup (design 5.3, 7): a `kilo_bot_` credential belongs to an organization
 * instead of a person, so its record carries the organization and no subject. The verifier parses
 * the format offline, asks UTS by the SHA-256 of the whole value, then applies the revocation feed
 * and the same audience/scope/organization rules as a PAT.
 */
export const BotKeyRecordSchema = z.strictObject({
  botKeyId: z.string().min(1),
  org: z.string().min(1),
  botUserId: z.string().min(1).nullable().optional(),
  audience: z.string().regex(UTS_SERVICE_NAME_PATTERN),
  scope: z.string().regex(UTS_SCOPE_PATTERN),
  /** Unix seconds: the earlier of the key's expiry and a flagged key's cutoff. */
  validUntil: z.number().int().nonnegative(),
});
export type BotKeyRecord = z.infer<typeof BotKeyRecordSchema>;

export function stsScope<A extends string, S extends string>(
  audience: A,
  name: S
): { readonly audience: A; readonly scope: `${A}:${S}` } {
  return { audience, scope: `${audience}:${name}` };
}

export const STS_UTS_AUTHORITY_SYNC = stsScope('uts', 'authority.sync');
export const STS_UTS_SUBJECTS_REVOKE = stsScope('uts', 'subjects.revoke');
export const STS_UTS_BROWSER_SESSIONS_END = stsScope('uts', 'browser-sessions.end');
export const STS_UTS_DEVICE_SESSIONS_END = stsScope('uts', 'device-sessions.end');
export const STS_UTS_API_CREDENTIALS_REVOKE = stsScope('uts', 'api-credentials.revoke');
export const STS_UTS_TOKEN_EXCHANGE = stsScope('uts', 'token-exchange');
export const STS_UTS_DELEGATION_RENEW = stsScope('uts', 'delegation-renew');
export const STS_UTS_BOT_TOKEN_MINT = stsScope('uts', 'bot-token.mint');
export const STS_UTS_CI_BOT_ACCOUNT_PROVISION = stsScope('uts', 'ci-bot-account.provision');
export const STS_UTS_WORKFLOW_TOKEN_MINT = stsScope('uts', 'workflow-token.mint');
export const STS_UTS_WORKFLOW_GRANT_VERIFY = stsScope('uts', 'workflow-grant.verify');
export const STS_UTS_FACTORY_WORKFLOW_MANAGE = stsScope('uts', 'workflow-grant.factory-manage');
export const STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE = stsScope(
  'uts',
  'workflow-grant.migrate-git-forge'
);
export const STS_UTS_KEYS_REVOKE_KID = stsScope('uts', 'keys.revoke-kid');
export const STS_UTS_RECOVERY_CLEAR = stsScope('uts', 'recovery.clear');
export const STS_UTS_WORK_GRANT_REVOKE = stsScope('uts', 'work-grant.revoke');
export const STS_UTS_WORK_GRANT_DERIVE = stsScope('uts', 'work-grant.derive');
export const STS_UTS_WORK_GRANT_RUNTIME = stsScope('uts', 'work-grant.runtime');
export const STS_UTS_DISCORD_STREAM_REGISTER = stsScope('uts', 'discord-stream.register');
export const STS_UTS_DISCORD_STREAM_ISSUE = stsScope('uts', 'discord-stream.issue');
export const STS_UTS_DISCORD_STREAM_REDEEM = stsScope('uts', 'discord-stream.redeem');
export const STS_UTS_ACCOUNTS_IMPORT = stsScope('uts', 'accounts.import');
export const STS_UTS_ACCOUNTS_READ = stsScope('uts', 'accounts.read');
export const STS_UTS_GRANTS_LIVE_READ = stsScope('uts', 'grants.live.read');
export const STS_UTS_SANDBOX_GRANT_ISSUE = stsScope('uts', 'sandbox-grant.issue');
export const STS_UTS_SANDBOX_TOKEN_MINT = stsScope('uts', 'sandbox-token.mint');
export const STS_UTS_RUNTIME_HANDLE_ISSUE = stsScope('uts', 'runtime-handle.issue');
export const STS_UTS_RUNTIME_HANDLE_VERIFY = stsScope('uts', 'runtime-handle.verify');
export const STS_UTS_PREVIEW_SESSION_ISSUE = stsScope('uts', 'preview-session.issue');
export const STS_UTS_PREVIEW_SESSION_VERIFY = stsScope('uts', 'preview-session.verify');
export const STS_UTS_PAT_LOOKUP = stsScope('uts', 'pats.lookup');
export const STS_UTS_BOT_KEY_LOOKUP = stsScope('uts', 'bot-keys.lookup');
export const STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT = stsScope(
  'uts',
  'selected-organization-grants.current'
);
export const STS_UTS_SIGNUP_JA4_WRITE = stsScope('uts', 'signup-ja4.write');
export const STS_UTS_TICKETS_REDEEM = stsScope('uts', 'tickets.redeem');

export const WEB_CANARY_TOKEN = stsScope('web', 'sts.canary');
export const USAGE_INGEST_CANARY_TOKEN = stsScope('usage-ingest', 'sts.canary');

export const STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE = stsScope(
  'web',
  'security-analysis.principal.resolve'
);
export const STS_WEB_WORK_GRANT_LINK_VALIDATE = stsScope('web', 'work-grant-link.validate');
export const STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE = stsScope(
  'web',
  'cloud-agent-automation.authorize'
);
export const STS_WEB_BOT_LINK_VALIDATE = stsScope('web', 'bot-link.validate');
export const STS_WEB_UTS_SIGN_IN_RESOLVE = stsScope('web', 'uts-sign-in.resolve');
export const STS_WEB_UTS_SIGN_IN_CREATE = stsScope('web', 'uts-sign-in.create');
export const STS_WEB_UTS_SIGN_IN_LINK = stsScope('web', 'uts-sign-in.link');
export const STS_WEB_UTS_SSO_RESOLVE = stsScope('web', 'uts-sso.resolve');
export const STS_WEB_UTS_ORGS_LIST = stsScope('web', 'uts-orgs.list');
export const STS_UTS_FEED_REVOCATION_READ = stsScope('uts-feed', 'revocation.read');
/** FeedReader.widgetRevocations; workload grants are separate from registration. */
export const STS_UTS_FEED_WIDGET_READ = stsScope('uts-feed', 'widget-revocations.read');

export const STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ = stsScope(
  'git-token-service',
  'rpc.tokens.read'
);
export const STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT = stsScope(
  'git-token-service',
  'rpc.cloud-agent'
);
export const STS_SESSION_INGEST_RPC_CLOUD_AGENT = stsScope('session-ingest', 'rpc.cloud-agent');
export const STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION = stsScope(
  'webhook-agent-ingest',
  'runtime-admission.authorize'
);
export const STS_KILO_CHAT_SANDBOX_DESTROY = stsScope('kilo-chat', 'sandbox.destroy');

export const STS_GITHUB_EGRESS_REST_AUDIENCE = 'github-egress-rest' as const;
export const STS_GITHUB_EGRESS_GIT_AUDIENCE = 'github-egress-git' as const;
export const STS_GITHUB_EGRESS_REST_SCOPES = [
  'git-token-service',
  'cloud-agent-next',
  'web',
  'cloudflare-security-sync',
  'security-auto-analysis',
].map(caller => stsScope(STS_GITHUB_EGRESS_REST_AUDIENCE, caller));
export const STS_GITHUB_EGRESS_GIT_SCOPES = [
  'git-token-service',
  'web',
  'cloudflare-security-sync',
  'security-auto-analysis',
].map(caller => stsScope(STS_GITHUB_EGRESS_GIT_AUDIENCE, caller));

export const INTERNAL_READ_PROXY_AUDIENCE = 'internal-read-proxy' as const;
export const STS_INTERNAL_READ_PROXY_TOKENS_MANAGE = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'tokens.manage'
);
export const STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'subjects.revoke'
);
export const STS_INTERNAL_READ_PROXY_SENTRY_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'sentry.read'
);
export const STS_INTERNAL_READ_PROXY_AXIOM_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'axiom.read'
);
export const STS_INTERNAL_READ_PROXY_DB_EXPLAIN = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'db.explain'
);
export const STS_INTERNAL_READ_PROXY_BILLING_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'billing.read'
);
export const STS_INTERNAL_READ_PROXY_POSTHOG_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'posthog.read'
);
export const STS_INTERNAL_READ_PROXY_PYLON_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'pylon.read'
);

export const STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ = stsScope(
  'web',
  'internal-read-proxy.eligibility.read'
);
export const INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'staff.manage'
).scope;

export const STS_SECRET_CRUD = stsScope('sts', 'secret-crud');
export const STS_SECRET_CRUD_APPROVE = stsScope('sts', 'secret-crud.approve');
export const SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH = 32;
export const SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH = 128;
export const SECRET_CRUD_APPROVAL_ACTIONS = ['secret_crud_approve', 'secret_crud_reject'] as const;
export const SECRET_CRUD_DECISIONS = ['approve', 'reject'] as const;
