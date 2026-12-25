/**
 * Runtime-neutral secret contracts shared by the Worker readers, the STS policy schema and the
 * repo verification tests. Keeping this module free of Node and Worker APIs lets every consumer
 * import it from `@kilocode/sts-contracts` without pulling runtime dependencies into its bundle.
 *
 * Each workload declares its reader names and mappings once. `workerSecretPolicyGrants` derives
 * the exact policy grant shape from that declaration, and services/sts/src/policy/schema.ts
 * rejects any drift between a production worker-binding policy and this contract.
 */

export type WorkerSecretContract = {
  /** Every secret name the Worker's STS reader declares, in the reader's order. */
  readonly secrets: readonly string[];
  /** Reader lookup name -> local development binding name. */
  readonly bindings?: Readonly<Record<string, string>>;
  /** Reader lookup name -> canonical STS name preferred in production. */
  readonly canonicalStsNames?: Readonly<Record<string, string>>;
  /** Secret names granted only in production (`environmentGrants.production.secrets`). */
  readonly productionSecrets?: readonly string[];
  /** Secret names granted for own-folder reads only (`localOnlySecrets`). */
  readonly localOnlySecrets?: readonly string[];
  /** Production aliases from a Worker name to its canonical shared row. */
  readonly productionAliases?: Readonly<Record<string, string>>;
  /**
   * Reader-declared names whose binding serves a non-production path only, so the production
   * policy grants no such secret.
   */
  readonly nonProductionReaderNames?: readonly string[];
};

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
  // The privileged-DO RPC caller-auth keys (services/uts/src/dos/rpc-auth.ts), granted by the
  // `uts` STS policy. DO RPC is unavailable until a usable primary key is provisioned.
  'UTS_DO_RPC_HMAC_KEY',
  'UTS_DO_RPC_HMAC_KEY_PREVIOUS',
] as const;

export type UtsSecretName = (typeof UTS_SECRET_NAMES)[number];

/**
 * The production aliases the UTS Worker reads instead of a second copy: each local name
 * references the one canonical row `/shared` holds, which the web app reads too.
 */
export const UTS_SECRET_ALIASES = {
  SIGNIN_OPENAI_CLIENT_SECRET: 'OPENAI_CLIENT_SECRET',
  SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'CLAUDE_FEDERATION_PRIVATE_KEY',
  UTS_MAILGUN_SENDING_KEY: 'MAILGUN_API_KEY',
  SIGNIN_WORKOS_API_KEY: 'WORKOS_API_KEY',
  SIGNIN_LINKEDIN_CLIENT_SECRET: 'LINKEDIN_CLIENT_SECRET',
  SIGNIN_DISCORD_CLIENT_SECRET: 'DISCORD_OAUTH_CLIENT_SECRET',
} as const;

const SECURITY_AUTO_ANALYSIS_BINDINGS = {
  CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
} as const;

export const WORKER_SECRET_CONTRACTS = {
  uts: {
    secrets: UTS_SECRET_NAMES,
    productionSecrets: ['UTS_RUNTIME_DELEGATION_PEPPER'],
    productionAliases: UTS_SECRET_ALIASES,
  },
  'security-auto-analysis': {
    secrets: ['CALLBACK_TOKEN_SECRET', 'NEXTAUTH_SECRET'],
    bindings: SECURITY_AUTO_ANALYSIS_BINDINGS,
    canonicalStsNames: {
      CALLBACK_TOKEN_SECRET: 'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
    },
    productionSecrets: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET'],
  },
  'session-ingest': {
    secrets: ['NEXTAUTH_SECRET', 'INTERNAL_API_SECRET', 'SESSION_SHARE_JWT_SECRET'],
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET_PROD',
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
      SESSION_SHARE_JWT_SECRET: 'SESSION_SHARE_JWT_SECRET_PROD',
    },
    nonProductionReaderNames: ['INTERNAL_API_SECRET'],
  },
  'session-sync': {
    secrets: ['NEXTAUTH_SECRET', 'SESSION_SYNC_SECRET', 'CLIENT_GEO_HASH_KEY'],
    bindings: {
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      SESSION_SYNC_SECRET: 'SESSION_SYNC_SECRET',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
    },
  },
  'user-data-export': {
    secrets: [
      'INTERNAL_API_SECRET',
      'NEXTAUTH_SECRET',
      'USER_DATA_EXPORT_DISPATCH_SECRET',
      'CLIENT_GEO_HASH_KEY',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
    ],
    bindings: {
      INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
      NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
      USER_DATA_EXPORT_DISPATCH_SECRET: 'USER_DATA_EXPORT_DISPATCH_SECRET',
      CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
      R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
      R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
    },
    localOnlySecrets: ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
    nonProductionReaderNames: ['INTERNAL_API_SECRET'],
  },
} as const satisfies Readonly<Record<string, WorkerSecretContract>>;

export type WorkerSecretWorkload = keyof typeof WORKER_SECRET_CONTRACTS;

export type WorkerSecretPolicyGrants = {
  readonly secrets: string[];
  readonly localOnlySecrets?: string[];
  readonly environmentGrants: {
    readonly production?: {
      readonly secrets?: string[];
      readonly aliases?: Record<string, string>;
    };
  };
};

/**
 * Derives the exact STS policy grant shape from the workload's single contract declaration.
 * Base secrets are every reader-declared name that is not production-only, own-folder-only, or a
 * non-production reader exclusion; the remaining fields map one-to-one to the policy YAML.
 */
export function workerSecretPolicyGrants(workload: WorkerSecretWorkload): WorkerSecretPolicyGrants {
  const contract: WorkerSecretContract = WORKER_SECRET_CONTRACTS[workload];
  const productionSecrets = contract.productionSecrets ?? [];
  const localOnlySecrets = contract.localOnlySecrets;
  const excluded = new Set<string>([
    ...productionSecrets,
    ...(localOnlySecrets ?? []),
    ...(contract.nonProductionReaderNames ?? []),
  ]);
  const secrets = contract.secrets.filter(name => !excluded.has(name));
  const aliases = contract.productionAliases;
  const production =
    productionSecrets.length > 0 || aliases !== undefined
      ? {
          ...(productionSecrets.length > 0 ? { secrets: [...productionSecrets] } : {}),
          ...(aliases === undefined ? {} : { aliases: { ...aliases } }),
        }
      : undefined;

  return {
    secrets: [...secrets],
    ...(localOnlySecrets === undefined ? {} : { localOnlySecrets: [...localOnlySecrets] }),
    environmentGrants: production === undefined ? {} : { production },
  };
}
