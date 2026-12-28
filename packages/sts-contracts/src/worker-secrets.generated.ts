/**
 * Generated from `services/sts/policy/*.yaml` by `services/sts/scripts/compile-policies.mjs`.
 * Do not edit by hand; run `pnpm --filter cloudflare-sts run compile:policies`.
 */

export const WORKER_SECRET_POLICY_GRANTS = {
  'auto-routing': {
    baseSecrets: [
      'AI_GATEWAY_PROVIDER_API_KEY',
      'AUTO_ROUTING_DECISION_SECRET',
      'NEXTAUTH_SECRET',
      'O11Y_CF_AE_API_TOKEN',
      'OPENROUTER_API_KEY',
    ],
    productionSecrets: [],
    aliases: {},
    localOnlySecrets: [],
  },
  o11y: {
    baseSecrets: [
      'O11Y_SLACK_WEBHOOK_PAGE',
      'O11Y_SLACK_WEBHOOK_TICKET',
      'O11Y_CF_CONTAINERS_API_TOKEN',
      'O11Y_AXIOM_QUERY_TOKEN',
      'KWF_O11Y_INTAKE_TOKEN',
    ],
    productionSecrets: ['CF_ANALYTICS_ENGINE_TOKEN'],
    aliases: {},
    localOnlySecrets: [],
  },
  uts: {
    baseSecrets: [
      'DEVICE_USER_CODE_KEY',
      'SIGNIN_EMAIL_HASH_KEY',
      'SIGNIN_GITHUB_CLIENT_SECRET',
      'SIGNIN_GOOGLE_CLIENT_SECRET',
      'SIGNIN_GITLAB_CLIENT_SECRET',
      'SIGNIN_DISCORD_CLIENT_SECRET',
      'SIGNIN_LINKEDIN_CLIENT_SECRET',
      'SIGNIN_APPLE_PRIVATE_KEY',
      'SIGNIN_OPENAI_CLIENT_SECRET',
      'SIGNIN_ANACONDA_CLIENT_SECRET',
      'SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY',
      'SIGNIN_WORKOS_API_KEY',
      'UTS_MAILGUN_SENDING_KEY',
      'UTS_TURNSTILE_SECRET_KEY',
      'CLIENT_GEO_HASH_KEY',
      'UTS_DO_RPC_HMAC_KEY',
      'UTS_DO_RPC_HMAC_KEY_PREVIOUS',
    ],
    productionSecrets: ['UTS_RUNTIME_DELEGATION_PEPPER'],
    aliases: {
      SIGNIN_OPENAI_CLIENT_SECRET: 'OPENAI_CLIENT_SECRET',
      SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'CLAUDE_FEDERATION_PRIVATE_KEY',
      UTS_MAILGUN_SENDING_KEY: 'MAILGUN_API_KEY',
      SIGNIN_WORKOS_API_KEY: 'WORKOS_API_KEY',
      SIGNIN_LINKEDIN_CLIENT_SECRET: 'LINKEDIN_CLIENT_SECRET',
      SIGNIN_DISCORD_CLIENT_SECRET: 'DISCORD_OAUTH_CLIENT_SECRET',
    },
    localOnlySecrets: [],
  },
  'kilo-ai-attribution': {
    baseSecrets: ['NEXTAUTH_SECRET'],
    productionSecrets: [],
    aliases: {},
    localOnlySecrets: [],
  },
  'security-auto-analysis': {
    baseSecrets: ['CALLBACK_TOKEN_SECRET', 'NEXTAUTH_SECRET'],
    productionSecrets: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET'],
    aliases: {},
    localOnlySecrets: [],
  },
  'cloudflare-webhook-agent-ingest': {
    baseSecrets: ['CALLBACK_TOKEN_SECRET', 'NEXTAUTH_SECRET'],
    productionSecrets: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET'],
    aliases: {},
    localOnlySecrets: [],
  },
  'session-ingest': {
    baseSecrets: ['NEXTAUTH_SECRET', 'SESSION_SHARE_JWT_SECRET'],
    productionSecrets: [],
    aliases: {},
    localOnlySecrets: [],
  },
  'session-sync': {
    baseSecrets: ['NEXTAUTH_SECRET', 'SESSION_SYNC_SECRET', 'CLIENT_GEO_HASH_KEY'],
    productionSecrets: [],
    aliases: {},
    localOnlySecrets: [],
  },
  kiloclaw: {
    baseSecrets: ['NEXTAUTH_SECRET'],
    productionSecrets: [],
    aliases: {},
    localOnlySecrets: [],
  },
  'latency-ingest': {
    baseSecrets: ['NEXTAUTH_SECRET'],
    productionSecrets: [],
    aliases: {},
    localOnlySecrets: [],
  },
  'user-data-export': {
    baseSecrets: ['NEXTAUTH_SECRET', 'USER_DATA_EXPORT_DISPATCH_SECRET', 'CLIENT_GEO_HASH_KEY'],
    productionSecrets: [],
    aliases: {},
    localOnlySecrets: ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
  },
} as const;
