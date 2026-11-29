/** @typedef {Readonly<Record<string, 'store' | 'text'>>} WorkerExportSources */

/** @type {Readonly<Partial<Record<string, WorkerExportSources>>>} */
const SOURCES_BY_SERVICE = Object.freeze({
  'kilo-code-review-worker': Object.freeze({
    INTERNAL_API_SECRET: 'text',
    CALLBACK_TOKEN_SECRET: 'text',
    BACKEND_AUTH_TOKEN: 'text',
  }),
  'session-sync': Object.freeze({
    NEXTAUTH_SECRET: 'store',
    INTERNAL_API_SECRET_PROD: 'store',
    SESSION_SYNC_SECRET: 'store',
  }),
  'user-data-export': Object.freeze({
    INTERNAL_API_SECRET: 'text',
    NEXTAUTH_SECRET: 'text',
    R2_ACCESS_KEY_ID: 'text',
    R2_SECRET_ACCESS_KEY: 'text',
  }),
  'kilo-ai-attribution': Object.freeze({
    ADMIN_SECRET: 'store',
    NEXTAUTH_SECRET: 'store',
  }),
  'auto-routing': Object.freeze({
    INTERNAL_API_SECRET_PROD: 'store',
    OPENROUTER_API_KEY: 'store',
    O11Y_CF_AE_API_TOKEN: 'store',
    NEXTAUTH_SECRET: 'store',
    AUTO_ROUTING_DECISION_SECRET: 'store',
  }),
  'auto-routing-benchmark': Object.freeze({
    INTERNAL_API_SECRET_PROD: 'store',
    OPENROUTER_API_KEY: 'store',
    BOT_TOKEN_MINT_SECRET: 'store',
  }),
  'kiloclaw-billing': Object.freeze({
    INTERNAL_API_SECRET: 'text',
    SNOWFLAKE_PRIVATE_KEY_PEM: 'text',
    SNOWFLAKE_PUBLIC_KEY_FINGERPRINT: 'text',
  }),
  'cloudflare-scim-sync': Object.freeze({
    WORKOS_API_KEY: 'store',
    WORKOS_CLIENT_ID: 'store',
    INTERNAL_API_SECRET: 'store',
  }),
  'git-token-service': Object.freeze({
    NEXTAUTH_SECRET: 'store',
    SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: 'store',
    BITBUCKET_CLIENT_ID: 'store',
    BITBUCKET_CLIENT_SECRET: 'store',
    GITHUB_APP_PRIVATE_KEY: 'text',
    GITHUB_LITE_APP_PRIVATE_KEY: 'text',
    GITHUB_APP_CLIENT_SECRET: 'text',
    GITLAB_CLIENT_SECRET: 'text',
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: 'text',
    USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: 'text',
  }),
  'kilo-chat': Object.freeze({
    NEXTAUTH_SECRET: 'store',
    GATEWAY_TOKEN_SECRET: 'store',
    R2_ACCESS_KEY_ID: 'store',
    R2_SECRET_ACCESS_KEY: 'store',
    INTERNAL_API_SECRET: 'store',
  }),
  'session-ingest': Object.freeze({
    NEXTAUTH_SECRET_PROD: 'store',
    INTERNAL_API_SECRET_PROD: 'store',
    SESSION_SHARE_JWT_SECRET_PROD: 'store',
  }),
  'cloud-agent-next': Object.freeze({
    INTERNAL_API_SECRET: 'text',
    NEXTAUTH_SECRET: 'text',
    AGENT_ENV_VARS_PRIVATE_KEY: 'text',
    R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: 'text',
    INTERNAL_API_SECRET_PROD: 'store',
  }),
  'kilo-ops': Object.freeze({
    CF_ANALYTICS_API_KEY: 'store',
    GF_SECRET_KEY: 'store',
  }),
});

/** @param {unknown} service */
export function workerExportSources(service) {
  return typeof service === 'string' && Object.hasOwn(SOURCES_BY_SERVICE, service)
    ? SOURCES_BY_SERVICE[service]
    : undefined;
}
