/**
 * The exact secrets each Vercel project reads at runtime through `readServerSecret`
 * (`server-secret.ts`), by project. Each name is also its legacy Vercel environment variable and
 * its STS bundle name: `/workloads/web/<name>` or `/workloads/ai-gateway/<name>` in the manager,
 * except the cross-service `/shared` names. Under `SECRETS_SOURCE=sts` a project reads only its own
 * names from STS and refuses any other name; under `env` every name keeps its environment value.
 * A name added here must also be granted in that workload's STS policy (`services/sts/policy`)
 * before the project switches to `sts`; a listed name without its grant is not switch-ready. The
 * four Vercel database URLs are listed for D67, and the Web-only data-export URL for D67b: Web
 * and the AI gateway read the URLs from their own bundle on first pool use. E7 pooler logins stay
 * outside STS: Workers and Hyperdrive keep their separate `/db-switch/<workload>` path (M8).
 * The data-export entry is dormant: it stays ungranted until a runtime caller uses it.
 *
 * This module stays light: no runtime import, so `sts-secret-reader.ts` can use it without loading
 * the STS transport.
 */
const WEB_SECRET_NAMES = [
  'AI_ATTRIBUTION_ADMIN_SECRET',
  'ANACONDA_CLIENT_SECRET',
  'APPLE_IAP_KEY_ID',
  'APPLE_IAP_PRIVATE_KEY',
  'APPLE_KEY_ID',
  'APPLE_PRIVATE_KEY',
  'ARTIFICIAL_ANALYSIS_API_KEY',
  'BITBUCKET_CLIENT_SECRET',
  'BITBUCKET_CODE_REVIEW_WEBHOOK_SIGNING_KEYS',
  'BOT_TOKEN_MINT_SECRET',
  'BYOK_ENCRYPTION_KEY',
  'BYOK_KMS_SERVICE_TOKEN',
  'BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID',
  'BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY',
  'CALLBACK_TOKEN_SECRET',
  'CF_ANALYTICS_ENGINE_TOKEN',
  'CHURNKEY_API_SECRET',
  'CLAUDE_FEDERATION_KEY_ID',
  'CLAUDE_FEDERATION_PRIVATE_KEY',
  'CLOUDFLARE_ANALYTICS_API_TOKEN',
  'CLOUD_AGENT_DISPATCH_HEALTH_SECRET',
  'CODE_REVIEW_HEALTH_SECRET',
  'CODE_REVIEW_WORKER_AUTH_TOKEN',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
  'CRON_SECRET',
  'CUSTOMERIO_API_KEY',
  'DATA_EXPORT_POSTGRES_URL',
  'DISCORD_BOT_TOKEN',
  'DISCORD_CLIENT_SECRET',
  'DISCORD_OAUTH_BOT_TOKEN',
  'DISCORD_OAUTH_CLIENT_SECRET',
  'DOLTHUB_APP_CLIENT_SECRET',
  'ENKRYPT_API_KEY',
  'EXA_API_KEY',
  'GITHUB_ADMIN_STATS_TOKEN',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
  'GITHUB_CLIENT_SECRET',
  'GITHUB_LITE_APP_CLIENT_SECRET',
  'GITHUB_LITE_APP_PRIVATE_KEY',
  'GITHUB_LITE_APP_WEBHOOK_SECRET',
  'GITLAB_CLIENT_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY',
  'GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON',
  'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET',
  'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY',
  'IMPACT_ACCOUNT_SID',
  'IMPACT_ADVOCATE_ACCOUNT_SID',
  'IMPACT_ADVOCATE_AUTH_TOKEN',
  'IMPACT_AUTH_TOKEN',
  'INTERNAL_API_SECRET',
  'LINEAR_CLIENT_SECRET',
  'LINEAR_WEBHOOK_SECRET',
  'LINKEDIN_CLIENT_SECRET',
  'MAILGUN_API_KEY',
  'MCP_CATALOG_TOKEN_SECRET',
  'MILVUS_TOKEN',
  'MISTRAL_API_KEY',
  'MODELS_HEALTH_SECRET',
  'NEVERBOUNCE_API_KEY',
  'NEXTAUTH_SECRET',
  'O11Y_KILO_GATEWAY_CLIENT_SECRET',
  'OPENAI_CHATGPT_API_KEY',
  'OPENAI_CLIENT_SECRET',
  'OPENROUTER_API_KEY',
  'PAGES_AUTH_SECRET',
  'PAGES_DEV_AUTH_SECRET',
  'POSTGRES_REPLICA_EU_URL',
  'POSTGRES_REPLICA_EU_URL_2',
  'POSTGRES_REPLICA_US_URL',
  'POSTGRES_URL',
  'POSTHOG_PERSONAL_API_KEY',
  'POSTHOG_QUERY_API_KEY',
  'PYLON_API_KEY',
  'PYLON_IDENTITY_SECRET',
  'QDRANT_API_KEY',
  'R2_ACCESS_KEY_ID',
  'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
  'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
  'R2_API_REQUEST_LOG_ACCESS_KEY_ID',
  'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY',
  'R2_SECRET_ACCESS_KEY',
  'REDIS_URL',
  'SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL',
  'SLACK_CLIENT_SECRET',
  'SLACK_CREDENTIAL_KEYSET_JSON',
  'SLACK_ENCRYPTION_KEY',
  'SLACK_SIGNING_SECRET',
  'SLACK_USER_FEEDBACK_WEBHOOK_URL',
  'SNOWFLAKE_PRIVATE_KEY_PEM',
  'SNOWFLAKE_PUBLIC_KEY_FINGERPRINT',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STYTCH_PROJECT_SECRET',
  'SUPABASE_SERVICE_ROLE_KEY',
  'TURNSTILE_SECRET_KEY',
  'UPSTASH_REDIS_REST_TOKEN',
  'UPTIME_PROBE_SECRET',
  'USAGE_INGEST_PUBLISH_SECRET',
  'USER_DELETION_AUDIT_HMAC_KEY',
  'USER_DELETION_ENCRYPTION_KEY',
  'VERCEL_AI_GATEWAY_API_KEY',
  'WORKOS_API_KEY',
] as const;

const AI_GATEWAY_SECRET_NAMES = [
  'AUTO_ROUTING_DECISION_SECRET',
  'BYOK_KMS_SERVICE_TOKEN',
  'CLAUDE_FEDERATION_KEY_ID',
  'CLAUDE_FEDERATION_PRIVATE_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
  'ENKRYPT_API_KEY',
  'INTERNAL_API_SECRET',
  'MAILGUN_API_KEY',
  'MISTRAL_API_KEY',
  'NEVERBOUNCE_API_KEY',
  'O11Y_KILO_GATEWAY_CLIENT_SECRET',
  'OPENAI_CHATGPT_API_KEY',
  'OPENAI_CLIENT_SECRET',
  'OPENROUTER_API_KEY',
  'POSTGRES_REPLICA_EU_URL',
  'POSTGRES_REPLICA_EU_URL_2',
  'POSTGRES_REPLICA_US_URL',
  'POSTGRES_URL',
  'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
  'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
  'R2_API_REQUEST_LOG_ACCESS_KEY_ID',
  'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY',
  'SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL',
  'STRIPE_SECRET_KEY',
  'UPSTASH_REDIS_REST_TOKEN',
  'USAGE_INGEST_PUBLISH_SECRET',
  'VERCEL_AI_GATEWAY_API_KEY',
] as const;

/** The Vercel project of a process that installed the selected read in `instrumentation.ts`. */
export type ServerSecretProject = 'web' | 'ai-gateway';

export type WebSecretName = (typeof WEB_SECRET_NAMES)[number];
export type AiGatewaySecretName = (typeof AI_GATEWAY_SECRET_NAMES)[number];

/**
 * A secret either project reads. Shared code in `packages/web-shared` that both apps run must name a
 * secret both lists hold; the project's own list decides at runtime.
 */
export type ServerSecretName = WebSecretName | AiGatewaySecretName;

const NAMES_BY_PROJECT: Record<ServerSecretProject, ReadonlySet<ServerSecretName>> = {
  web: new Set(WEB_SECRET_NAMES),
  'ai-gateway': new Set(AI_GATEWAY_SECRET_NAMES),
};

/** Whether `project` reads `name` at all; the STS read of any other name is refused. */
export function projectReadsSecret(project: ServerSecretProject, name: ServerSecretName): boolean {
  return NAMES_BY_PROJECT[project].has(name);
}

/** The exact names of `project`, for its STS policy grant and the copy manifest. */
export function serverSecretNames(project: ServerSecretProject): readonly ServerSecretName[] {
  return project === 'web' ? WEB_SECRET_NAMES : AI_GATEWAY_SECRET_NAMES;
}
