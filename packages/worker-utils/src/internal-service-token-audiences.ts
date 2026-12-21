export const KILO_API_AUDIENCE = 'kilo-api';
export const KILO_GATEWAY_AUDIENCE = 'kilo-gateway';
export const KILO_CHAT_AUDIENCE = 'kilo-chat';
export const EVENT_SERVICE_AUDIENCE = 'event-service';
export const NOTIFICATIONS_AUDIENCE = 'notifications';
export const CLOUD_AGENT_NEXT_AUDIENCE = 'cloud-agent-next';
export const RUNTIME_CREDENTIAL_PROXY_AUDIENCE = 'cloud-agent-next:runtime-credential-proxy';
export const KILOCLAW_AUDIENCE = 'kiloclaw';
export const SESSION_INGEST_AUDIENCE = 'session-ingest';
export const AI_ATTRIBUTION_AUDIENCE = 'ai-attribution';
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
export const USER_DATA_EXPORT_AUDIENCE = 'user-data-export';
export const USER_DATA_EXPORT_ASSERTION_TTL_SECONDS = 5 * 60;
/** The export assertion's clock limit: `iat` at most 30 s ahead for issuer and verifier. */
export const USER_DATA_EXPORT_ASSERTION_MAX_FUTURE_IAT_SECONDS = 30;
export const SESSION_INGEST_USER_DELETION_AUDIENCE = 'session-ingest:user-deletion';
