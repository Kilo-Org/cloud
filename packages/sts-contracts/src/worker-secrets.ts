/**
 * Runtime-neutral secret contracts for Workers that read their runtime secrets over STS.
 *
 * Each workload declares its reader bindings (STS lookup name -> local binding name), any
 * local-only reader names or folder restrictions, canonical STS lookup overrides, and production
 * grants once. STS policies and Worker readers derive from these contracts so grants, bindings,
 * aliases and local-only restrictions cannot drift apart.
 */
export type WorkerSecretContract = {
  /** STS lookup name -> the binding local development reads instead. */
  readonly readerBindings: Readonly<Record<string, string>>;
  /** Reader names served only outside production (not granted by the shipped policy). */
  readonly localOnlyReaderNames?: readonly string[];
  /** Granted names resolved only from the workload folder, never `/shared`. */
  readonly localOnlySecrets?: readonly string[];
  /** Names granted only to the `production` environment. */
  readonly productionSecrets?: readonly string[];
  /** Production aliases: local name -> canonical `/shared` row. */
  readonly productionAliases?: Readonly<Record<string, string>>;
  /** Reader lookup name -> preferred canonical STS name. */
  readonly canonicalStsNames?: Readonly<Record<string, string>>;
};

export const WORKER_SECRET_CONTRACTS = {
  uts: {
    readerBindings: {
      DEVICE_USER_CODE_KEY: 'DEVICE_USER_CODE_KEY',
      SIGNIN_EMAIL_HASH_KEY: 'SIGNIN_EMAIL_HASH_KEY',
      SIGNIN_GITHUB_CLIENT_SECRET: 'SIGNIN_GITHUB_CLIENT_SECRET',
      SIGNIN_GOOGLE_CLIENT_SECRET: 'SIGNIN_GOOGLE_CLIENT_SECRET',
      SIGNIN_GITLAB_CLIENT_SECRET: 'SIGNIN_GITLAB_CLIENT_SECRET',
      SIGNIN_DISCORD_CLIENT_SECRET: 'SIGNIN_DISCORD_CLIENT_SECRET',
      SIGNIN_LINKEDIN_CLIENT_SECRET: 'SIGNIN_LINKEDIN_CLIENT_SECRET',
      SIGNIN_APPLE_PRIVATE_KEY: 'SIGNIN_APPLE_PRIVATE_KEY',
      SIGNIN_OPENAI_CLIENT_SECRET: 'SIGNIN_OPENAI_CLIENT_SECRET',
      SIGNIN_ANACONDA_CLIENT_SECRET: 'SIGNIN_ANACONDA_CLIENT_SECRET',
      SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY',
      SIGNIN_WORKOS_API_KEY: 'SIGNIN_WORKOS_API_KEY',
      UTS_MAILGUN_SENDING_KEY: 'UTS_MAILGUN_SENDING_KEY',
      UTS_TURNSTILE_SECRET_KEY: 'UTS_TURNSTILE_SECRET_KEY',
      UTS_RUNTIME_DELEGATION_PEPPER: 'UTS_RUNTIME_DELEGATION_PEPPER',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
      UTS_DO_RPC_HMAC_KEY: 'UTS_DO_RPC_HMAC_KEY',
      UTS_DO_RPC_HMAC_KEY_PREVIOUS: 'UTS_DO_RPC_HMAC_KEY_PREVIOUS',
    },
    productionSecrets: ['UTS_RUNTIME_DELEGATION_PEPPER'],
    productionAliases: {
      SIGNIN_OPENAI_CLIENT_SECRET: 'OPENAI_CLIENT_SECRET',
      SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'CLAUDE_FEDERATION_PRIVATE_KEY',
      UTS_MAILGUN_SENDING_KEY: 'MAILGUN_API_KEY',
      SIGNIN_WORKOS_API_KEY: 'WORKOS_API_KEY',
      SIGNIN_LINKEDIN_CLIENT_SECRET: 'LINKEDIN_CLIENT_SECRET',
      SIGNIN_DISCORD_CLIENT_SECRET: 'DISCORD_OAUTH_CLIENT_SECRET',
    },
  },
  'security-auto-analysis': {
    readerBindings: {
      CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
    },
    canonicalStsNames: {
      CALLBACK_TOKEN_SECRET: 'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
    },
    productionSecrets: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET'],
  },
  'session-ingest': {
    readerBindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET_PROD',
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
      SESSION_SHARE_JWT_SECRET: 'SESSION_SHARE_JWT_SECRET_PROD',
    },
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
  },
  'session-sync': {
    readerBindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      SESSION_SYNC_SECRET: 'SESSION_SYNC_SECRET',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
    },
  },
  'user-data-export': {
    readerBindings: {
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      USER_DATA_EXPORT_DISPATCH_SECRET: 'USER_DATA_EXPORT_DISPATCH_SECRET',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
      R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
      R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
    },
    localOnlyReaderNames: ['INTERNAL_API_SECRET'],
    localOnlySecrets: ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
  },
} as const satisfies Readonly<Record<string, WorkerSecretContract>>;

export type WorkerSecretContractWorkload = keyof typeof WORKER_SECRET_CONTRACTS;

/**
 * The base policy secret names a contract declares, excluding local-only and environment-only rows.
 */
export function workerSecretContractBaseSecrets(contract: WorkerSecretContract): string[] {
  const deferred = new Set<string>([
    ...(contract.localOnlyReaderNames ?? []),
    ...(contract.localOnlySecrets ?? []),
    ...(contract.productionSecrets ?? []),
  ]);
  return Object.keys(contract.readerBindings).filter(name => !deferred.has(name));
}
