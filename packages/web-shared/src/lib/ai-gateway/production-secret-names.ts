/**
 * The names the confirmed production Gateway reads from its STS bundle. The app installs the list
 * with `requireCompleteBundle`: one enrolled name the manager does not hold yet fails every read
 * in the deployment. `R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID` is therefore optional: it reads from
 * the bundle whenever the bundle holds it, and keeps the deployment's environment value while the
 * phase-1 grant waits for the rotation that fills the manager. `ANTHROPIC_USER_PROFILE_HASH_KEY`
 * is optional for the same reason; without a value the Gateway creates no Anthropic user profiles.
 */
export const GATEWAY_PRODUCTION_SECRET_NAMES = [
  'AI_GATEWAY_PROVIDER_API_KEY',
  'AUTO_ROUTING_DECISION_SECRET',
  'CLAUDE_FEDERATION_PRIVATE_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY',
  'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
  'ENKRYPT_API_KEY',
  'MAILGUN_API_KEY',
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

/**
 * Names the Gateway reads from STS whenever its bundle holds them, keeping the environment value
 * only while the manager has not published them. The policy grants the metadata access key id
 * ahead of its rotation; as a required name it would fail every read in the deployment until that
 * rotation lands. `MISTRAL_API_KEY` is no longer read by the Gateway (the FIM route was removed);
 * it stays here, optional, until its policy grant is revoked, so a Gateway deployment never
 * requires a name the policy is about to stop granting.
 */
export const GATEWAY_OPTIONAL_SECRET_NAMES = [
  'ANTHROPIC_USER_PROFILE_HASH_KEY',
  'MISTRAL_API_KEY',
  'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
] as const;
