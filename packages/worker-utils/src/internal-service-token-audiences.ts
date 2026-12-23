import { STS_USER_DATA_EXPORT_DISPATCH } from '@kilocode/sts-contracts/service-names';

export { AI_ATTRIBUTION_AUDIENCE } from '@kilocode/sts-contracts/service-names';

export const KILO_API_AUDIENCE = 'kilo-api';
export const KILO_GATEWAY_AUDIENCE = 'kilo-gateway';
export const KILO_CHAT_AUDIENCE = 'kilo-chat';
export const EVENT_SERVICE_AUDIENCE = 'event-service';
export const NOTIFICATIONS_AUDIENCE = 'notifications';
export const CLOUD_AGENT_NEXT_AUDIENCE = 'cloud-agent-next';
export { RUNTIME_CREDENTIAL_PROXY_AUDIENCE } from '@kilocode/sts-contracts/service-names';
export const KILOCLAW_AUDIENCE = 'kiloclaw';
export const SESSION_INGEST_AUDIENCE = 'session-ingest';

export const PAGES_AUDIENCE = 'pages';
export const PAGES_DEV_AUDIENCE = 'pages-dev';

export const BITBUCKET_REPOSITORY_LIST_AUDIENCE = 'git-token-service:bitbucket-repositories';
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE =
  'git-token-service:bitbucket-workspace-access-token';
export const BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE =
  'git-token-service:bitbucket-code-review:pull-request';
export const BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE =
  'git-token-service:bitbucket-code-review:pull-request-summary';
export const BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE =
  'git-token-service:bitbucket-code-review:webhook-ensure';
export const BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE =
  'git-token-service:bitbucket-code-review:webhook-delete';
export const GITLAB_CREDENTIAL_BROKER_AUDIENCE = 'git-token-service:gitlab-credentials';
export const GITHUB_USER_ACCESS_TOKEN_AUDIENCE = 'git-token-service:github-user-access-token';
export const GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE =
  'git-token-service:github-user-authorizations:disconnect';
export const USER_DATA_EXPORT_AUDIENCE = STS_USER_DATA_EXPORT_DISPATCH.audience;
export const USER_DATA_EXPORT_ASSERTION_TTL_SECONDS = 5 * 60;
/** The legacy assertion's clock limit: `iat` at most 30 s ahead. */
export const USER_DATA_EXPORT_MAX_FUTURE_IAT_SECONDS = 30;

/**
 * Whether a callback assertion stays inside the export protocol's bounds: `iat` at most 30 s
 * ahead of the verifier, and at most 5 minutes from `iat` to `exp`. One predicate serves the
 * legacy verifier, UTS gate path, dispatch-target verifier, and web token minting.
 */
export function withinExportAssertionBounds(
  claims: { iat: number; exp: number },
  nowSeconds: number = Math.floor(Date.now() / 1000)
): boolean {
  return (
    claims.iat <= nowSeconds + USER_DATA_EXPORT_MAX_FUTURE_IAT_SECONDS &&
    claims.exp - claims.iat <= USER_DATA_EXPORT_ASSERTION_TTL_SECONDS
  );
}
export const SESSION_INGEST_USER_DELETION_AUDIENCE = 'session-ingest:user-deletion';

/** Lifetime ceiling for bounded internal assertions addressed to Session Ingest. */
export const SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS = 60 * 60;
/** Lifetime ceiling for every other bounded internal assertion audience. */
export const DEFAULT_INTERNAL_ASSERTION_MAX_LIFETIME_SECONDS = 5 * 60;

/** The canonical lifetime ceiling for an internal assertion addressed to `audience`. */
export function internalAssertionMaxLifetimeSeconds(audience?: string): number {
  return audience === SESSION_INGEST_AUDIENCE
    ? SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS
    : DEFAULT_INTERNAL_ASSERTION_MAX_LIFETIME_SECONDS;
}
