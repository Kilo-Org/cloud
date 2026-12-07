/**
 * The names the confirmed production Gateway reads from its STS bundle. The app installs the list
 * with `requireCompleteBundle`: one enrolled name the manager does not hold yet fails every read
 * in the deployment. `R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID` stays out until the manager holds its
 * rotation value, even though `services/sts/policy/ai-gateway.yaml` already grants it; the
 * metadata bucket reads the deployment's environment value for it meanwhile.
 */
export const GATEWAY_PRODUCTION_SECRET_NAMES = [
  'AI_GATEWAY_PROVIDER_API_KEY',
  'AUTO_ROUTING_DECISION_SECRET',
  'CLAUDE_FEDERATION_PRIVATE_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
  'ENKRYPT_API_KEY',
  'MAILGUN_API_KEY',
  'MISTRAL_API_KEY',
  'NEXTAUTH_SECRET',
  'OPENAI_CHATGPT_API_KEY',
  'OPENAI_CLIENT_SECRET',
  'OPENROUTER_API_KEY',
  'POSTGRES_REPLICA_EU_URL',
  'POSTGRES_REPLICA_EU_URL_2',
  'POSTGRES_REPLICA_US_URL',
  'POSTGRES_URL',
  'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY',
  'R2_API_REQUEST_LOG_ACCESS_KEY_ID',
  'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY',
  'SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL',
  'STRIPE_SECRET_KEY',
  'UPSTASH_REDIS_REST_TOKEN',
] as const;
