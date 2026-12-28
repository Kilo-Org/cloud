/**
 * Runtime-neutral secret contracts for Workers whose secrets are served over STS.
 *
 * Each workload declares its policy's base grants, production-only grants, production aliases,
 * reader binding maps, local-only reader names, and local-only bundle secrets once here. Reader
 * modules and policy tests derive their maps and parity assertions from this module, so a policy
 * and its reader cannot drift apart.
 */

/**
 * The production aliases the UTS mint Worker reads instead of a second copy: each local name
 * references the one canonical row /shared holds, which the web app reads too.
 */
export const UTS_PRODUCTION_ALIASES = {
  SIGNIN_OPENAI_CLIENT_SECRET: 'OPENAI_CLIENT_SECRET',
  SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'CLAUDE_FEDERATION_PRIVATE_KEY',
  UTS_MAILGUN_SENDING_KEY: 'MAILGUN_API_KEY',
  SIGNIN_WORKOS_API_KEY: 'WORKOS_API_KEY',
  SIGNIN_LINKEDIN_CLIENT_SECRET: 'LINKEDIN_CLIENT_SECRET',
  SIGNIN_DISCORD_CLIENT_SECRET: 'DISCORD_OAUTH_CLIENT_SECRET',
} as const;

/**
 * Every runtime secret the sign-in, device grant, mail and attestation readers use, by its STS
 * bundle name (manager folder `/workloads/uts`, policy `services/sts/policy/uts.yaml`).
 * Login rotation has its own binding and never uses this bundle.
 */
export const UTS_SECRET_NAMES = [
  'DEVICE_USER_CODE_KEY',
  'SIGNIN_EMAIL_HASH_KEY',
  'SIGNIN_GOOGLE_CLIENT_SECRET',
  'SIGNIN_OPENAI_CLIENT_SECRET',
  'SIGNIN_ANACONDA_CLIENT_SECRET',
  'SIGNIN_GITHUB_CLIENT_SECRET',
  'SIGNIN_GITLAB_CLIENT_SECRET',
  'SIGNIN_DISCORD_CLIENT_SECRET',
  'SIGNIN_LINKEDIN_CLIENT_SECRET',
  'SIGNIN_APPLE_PRIVATE_KEY',
  'SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY',
  'SIGNIN_WORKOS_API_KEY',
  'UTS_MAILGUN_SENDING_KEY',
  'UTS_TURNSTILE_SECRET_KEY',
  'UTS_RUNTIME_DELEGATION_PEPPER',
  'CLIENT_GEO_HASH_KEY',
  // The privileged-DO RPC caller-auth keys (src/dos/rpc-auth.ts), granted by the `uts` STS policy.
  // DO RPC is unavailable until a usable primary key is provisioned.
  'UTS_DO_RPC_HMAC_KEY',
  'UTS_DO_RPC_HMAC_KEY_PREVIOUS',
] as const;

export type UtsSecretName = (typeof UTS_SECRET_NAMES)[number];

const UTS_PRODUCTION_SECRETS = ['UTS_RUNTIME_DELEGATION_PEPPER'] as const;
const UTS_BASE_SECRETS = UTS_SECRET_NAMES.filter(
  name => !(UTS_PRODUCTION_SECRETS as readonly string[]).includes(name)
);

export const WORKER_SECRET_CONTRACTS = {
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
    bindings: {
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
      OPENROUTER_API_KEY: 'OPENROUTER_API_KEY',
      O11Y_CF_AE_API_TOKEN: 'O11Y_CF_AE_API_TOKEN',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      AUTO_ROUTING_DECISION_SECRET: 'AUTO_ROUTING_DECISION_SECRET',
      AI_GATEWAY_PROVIDER_API_KEY: 'AI_GATEWAY_PROVIDER_API_KEY',
    },
    localOnlySecrets: [],
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
  o11y: {
    baseSecrets: [
      'KWF_O11Y_INTAKE_TOKEN',
      'O11Y_AXIOM_QUERY_TOKEN',
      'O11Y_CF_CONTAINERS_API_TOKEN',
      'O11Y_SLACK_WEBHOOK_PAGE',
      'O11Y_SLACK_WEBHOOK_TICKET',
    ],
    productionSecrets: ['CF_ANALYTICS_ENGINE_TOKEN'],
    aliases: {},
    bindings: {
      CF_ANALYTICS_ENGINE_TOKEN: 'CF_ANALYTICS_ENGINE_TOKEN',
      KWF_O11Y_INTAKE_TOKEN: 'KWF_O11Y_INTAKE_TOKEN',
      O11Y_AXIOM_QUERY_TOKEN: 'O11Y_AXIOM_QUERY_TOKEN',
      O11Y_CF_AE_API_TOKEN: 'O11Y_CF_AE_API_TOKEN',
      O11Y_CF_CONTAINERS_API_TOKEN: 'O11Y_CF_CONTAINERS_API_TOKEN',
      O11Y_SLACK_WEBHOOK_PAGE: 'O11Y_SLACK_WEBHOOK_PAGE',
      O11Y_SLACK_WEBHOOK_TICKET: 'O11Y_SLACK_WEBHOOK_TICKET',
    },
    localOnlySecrets: [],
    localOnlyReaderNames: ['O11Y_CF_AE_API_TOKEN'],
  },
  uts: {
    baseSecrets: UTS_BASE_SECRETS,
    productionSecrets: UTS_PRODUCTION_SECRETS,
    aliases: UTS_PRODUCTION_ALIASES,
    localOnlySecrets: [],
    localOnlyReaderNames: [],
  },
  'kilo-ai-attribution': {
    baseSecrets: ['NEXTAUTH_SECRET'],
    productionSecrets: [],
    aliases: {},
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      AI_ATTRIBUTION_ADMIN_SECRET: 'ADMIN_SECRET',
    },
    localOnlySecrets: [],
    localOnlyReaderNames: ['AI_ATTRIBUTION_ADMIN_SECRET'],
  },
  'security-auto-analysis': {
    baseSecrets: ['CALLBACK_TOKEN_SECRET', 'NEXTAUTH_SECRET'],
    productionSecrets: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET'],
    aliases: {},
    bindings: {
      CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
    },
    canonicalStsNames: {
      CALLBACK_TOKEN_SECRET: 'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
    },
    localOnlySecrets: [],
    localOnlyReaderNames: [],
  },
  'cloudflare-webhook-agent-ingest': {
    baseSecrets: ['CALLBACK_TOKEN_SECRET', 'NEXTAUTH_SECRET'],
    productionSecrets: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET'],
    aliases: {},
    bindings: {
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
      CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
    },
    canonicalStsNames: {
      CALLBACK_TOKEN_SECRET: 'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
    },
    localOnlySecrets: [],
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
  'session-ingest': {
    baseSecrets: ['NEXTAUTH_SECRET', 'SESSION_SHARE_JWT_SECRET'],
    productionSecrets: [],
    aliases: {},
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET_PROD',
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
      SESSION_SHARE_JWT_SECRET: 'SESSION_SHARE_JWT_SECRET_PROD',
    },
    localOnlySecrets: [],
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
  'session-sync': {
    baseSecrets: ['NEXTAUTH_SECRET', 'SESSION_SYNC_SECRET', 'CLIENT_GEO_HASH_KEY'],
    productionSecrets: [],
    aliases: {},
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      SESSION_SYNC_SECRET: 'SESSION_SYNC_SECRET',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
    },
    localOnlySecrets: [],
    localOnlyReaderNames: [],
  },
  kiloclaw: {
    baseSecrets: ['NEXTAUTH_SECRET'],
    productionSecrets: [],
    aliases: {},
    bindings: { NEXTAUTH_SECRET: 'NEXTAUTH_SECRET' },
    localOnlySecrets: [],
    localOnlyReaderNames: [],
  },
  'latency-ingest': {
    baseSecrets: ['NEXTAUTH_SECRET'],
    productionSecrets: [],
    aliases: {},
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
    },
    localOnlySecrets: [],
    localOnlyReaderNames: [],
  },
  'user-data-export': {
    baseSecrets: ['NEXTAUTH_SECRET', 'USER_DATA_EXPORT_DISPATCH_SECRET', 'CLIENT_GEO_HASH_KEY'],
    productionSecrets: [],
    aliases: {},
    bindings: {
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      USER_DATA_EXPORT_DISPATCH_SECRET: 'USER_DATA_EXPORT_DISPATCH_SECRET',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
      R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
      R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
    },
    localOnlySecrets: ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
} as const;

export type WorkerSecretContractWorkload = keyof typeof WORKER_SECRET_CONTRACTS;
