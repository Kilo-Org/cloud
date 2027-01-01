/**
 * Runtime-neutral secret contracts for Workers whose secrets are served over STS.
 *
 * Each workload's policy-owned grants (base grants, production-only grants, production aliases, and
 * local-only bundle secrets) are generated from `services/sts/policy/*.yaml` into
 * `worker-secrets.generated.ts`. Reader binding maps, canonical lookup names, and local-only reader
 * names remain declared here; reader modules and policy tests derive their maps and parity
 * assertions from this module, so a policy and its reader cannot drift apart.
 */

import { WORKER_SECRET_POLICY_GRANTS } from './worker-secrets.generated';

/**
 * The production aliases the UTS mint Worker reads instead of a second copy: each local name
 * references the one canonical row /shared holds, which the web app reads too.
 */
export const UTS_PRODUCTION_ALIASES = WORKER_SECRET_POLICY_GRANTS.uts.aliases;

/**
 * Every runtime secret the sign-in, device grant, mail and attestation readers use, by its STS
 * bundle name (manager folder `/workloads/uts`, policy `services/sts/policy/uts.yaml`).
 * Login rotation has its own binding and never uses this bundle.
 */
export const UTS_SECRET_NAMES = [
  ...WORKER_SECRET_POLICY_GRANTS.uts.baseSecrets,
  ...WORKER_SECRET_POLICY_GRANTS.uts.productionSecrets,
] as const;

export type UtsSecretName = (typeof UTS_SECRET_NAMES)[number];

/**
 * The production alias the internal-read-proxy Worker reads instead of a second copy: its local
 * name references the one canonical row /shared holds, which the web app reads too.
 */
export const INTERNAL_READ_PROXY_PRODUCTION_ALIASES =
  WORKER_SECRET_POLICY_GRANTS['internal-read-proxy'].aliases;

/**
 * Every read-only upstream credential the internal-read-proxy Worker uses, by its STS bundle name
 * (manager folder `/workloads/internal-read-proxy`, policy
 * `services/sts/policy/internal-read-proxy.yaml`).
 */
export const INTERNAL_READ_PROXY_SECRET_NAMES = [
  ...WORKER_SECRET_POLICY_GRANTS['internal-read-proxy'].baseSecrets,
  ...WORKER_SECRET_POLICY_GRANTS['internal-read-proxy'].productionSecrets,
] as const;

export type InternalReadProxySecretName = (typeof INTERNAL_READ_PROXY_SECRET_NAMES)[number];

export const WORKER_SECRET_CONTRACTS = {
  'auto-routing': {
    ...WORKER_SECRET_POLICY_GRANTS['auto-routing'],
    bindings: {
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
      OPENROUTER_API_KEY: 'OPENROUTER_API_KEY',
      O11Y_CF_AE_API_TOKEN: 'O11Y_CF_AE_API_TOKEN',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      AUTO_ROUTING_DECISION_SECRET: 'AUTO_ROUTING_DECISION_SECRET',
      AI_GATEWAY_PROVIDER_API_KEY: 'AI_GATEWAY_PROVIDER_API_KEY',
    },
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
  o11y: {
    ...WORKER_SECRET_POLICY_GRANTS.o11y,
    bindings: {
      CF_ANALYTICS_ENGINE_TOKEN: 'CF_ANALYTICS_ENGINE_TOKEN',
      KWF_O11Y_INTAKE_TOKEN: 'KWF_O11Y_INTAKE_TOKEN',
      O11Y_AXIOM_QUERY_TOKEN: 'O11Y_AXIOM_QUERY_TOKEN',
      O11Y_CF_AE_API_TOKEN: 'O11Y_CF_AE_API_TOKEN',
      O11Y_CF_CONTAINERS_API_TOKEN: 'O11Y_CF_CONTAINERS_API_TOKEN',
      O11Y_SLACK_WEBHOOK_PAGE: 'O11Y_SLACK_WEBHOOK_PAGE',
      O11Y_SLACK_WEBHOOK_TICKET: 'O11Y_SLACK_WEBHOOK_TICKET',
    },
    localOnlyReaderNames: ['O11Y_CF_AE_API_TOKEN'],
  },
  uts: {
    ...WORKER_SECRET_POLICY_GRANTS.uts,
    localOnlyReaderNames: [],
  },
  'internal-read-proxy': {
    ...WORKER_SECRET_POLICY_GRANTS['internal-read-proxy'],
    localOnlyReaderNames: [],
  },
  'kilo-ai-attribution': {
    ...WORKER_SECRET_POLICY_GRANTS['kilo-ai-attribution'],
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      AI_ATTRIBUTION_ADMIN_SECRET: 'ADMIN_SECRET',
    },
    localOnlyReaderNames: ['AI_ATTRIBUTION_ADMIN_SECRET'],
  },
  'security-auto-analysis': {
    ...WORKER_SECRET_POLICY_GRANTS['security-auto-analysis'],
    bindings: {
      CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
    },
    localOnlyReaderNames: ['CALLBACK_TOKEN_SECRET'],
  },
  'cloudflare-webhook-agent-ingest': {
    ...WORKER_SECRET_POLICY_GRANTS['cloudflare-webhook-agent-ingest'],
    bindings: {
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
      CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
    },
    canonicalStsNames: {
      CALLBACK_TOKEN_SECRET: 'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
    },
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
  'session-ingest': {
    ...WORKER_SECRET_POLICY_GRANTS['session-ingest'],
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET_PROD',
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
      SESSION_SHARE_JWT_SECRET: 'SESSION_SHARE_JWT_SECRET_PROD',
    },
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
  'session-sync': {
    ...WORKER_SECRET_POLICY_GRANTS['session-sync'],
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      SESSION_SYNC_SECRET: 'SESSION_SYNC_SECRET',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
    },
    localOnlyReaderNames: [],
  },
  kiloclaw: {
    ...WORKER_SECRET_POLICY_GRANTS.kiloclaw,
    bindings: { NEXTAUTH_SECRET: 'NEXTAUTH_SECRET' },
    localOnlyReaderNames: [],
  },
  'latency-ingest': {
    ...WORKER_SECRET_POLICY_GRANTS['latency-ingest'],
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
    },
    localOnlyReaderNames: [],
  },
  'user-data-export': {
    ...WORKER_SECRET_POLICY_GRANTS['user-data-export'],
    bindings: {
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      USER_DATA_EXPORT_DISPATCH_SECRET: 'USER_DATA_EXPORT_DISPATCH_SECRET',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
      R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
      R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
    },
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
  'git-token-service': {
    ...WORKER_SECRET_POLICY_GRANTS['git-token-service'],
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: 'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
      BITBUCKET_CLIENT_SECRET: 'BITBUCKET_CLIENT_SECRET',
      GITHUB_APP_PRIVATE_KEY: 'GITHUB_APP_PRIVATE_KEY',
      GITHUB_LITE_APP_PRIVATE_KEY: 'GITHUB_LITE_APP_PRIVATE_KEY',
      GITHUB_APP_CLIENT_SECRET: 'GITHUB_APP_CLIENT_SECRET',
      GITLAB_CLIENT_SECRET: 'GITLAB_CLIENT_SECRET',
    },
    localOnlyReaderNames: ['NEXTAUTH_SECRET'],
  },
} as const;

export type WorkerSecretContractWorkload = keyof typeof WORKER_SECRET_CONTRACTS;

export {
  BOUNCER_APP_POLICY_SCOPES,
  WEB_PRODUCTION_SECRET_NAMES,
  type WebProductionSecretName,
} from './worker-secrets.generated';
