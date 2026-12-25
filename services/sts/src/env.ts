import {
  DbMigrationLeaseTargetSchema,
  MANAGER_AUTH_PATH,
  MANAGER_JWKS_PATH,
  StsEnvironmentSchema,
  buildManagerLoginClaims,
  type DbMigrationLeaseTarget,
  type ManagerConfig,
  type ManagerLoginClaims,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import type { FeedReaderBinding } from '@kilocode/uts-contracts';
import {
  DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
  DB_MIGRATION_ISSUER_UTS_PASSWORD_SECRET,
} from './constants';
import { isLoopbackHost, type DbMigrationTargetConfig } from './db-migration-leases/postgres';
import type { DbMigrationLeaseDO } from './dos/DbMigrationLeaseDO';
import { z } from 'zod';
import type { BundleDO } from './dos/BundleDO';
import { parseJwksSnapshotPins } from './jwks-snapshot';
import type { DenialDO } from './dos/DenialDO';
import type { DeployTokenDO } from './dos/DeployTokenDO';
import type { GithubAppTokenDO } from './dos/GithubAppTokenDO';
import type { RefresherDO } from './dos/RefresherDO';
import type { SignerDO } from './dos/SignerDO';
import type { TokenKeySetDO } from './dos/TokenKeySetDO';
import type { TokenSignerDO } from './dos/TokenSignerDO';
import type { SecretCrudDO } from './dos/SecretCrudDO';

function withoutTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

/** An Ed25519 key's RFC 7638 thumbprint: SHA-256, base64url without padding. */
export const KidSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * The `version_metadata` binding Cloudflare fills for the deployed Worker version: its id, and the
 * deploy tag. `--tag` on this Worker carries a sha256- bundle fingerprint, not a git SHA. Absent
 * under a plain `wrangler dev`. `tag: ''` is valid in Miniflare / Wrangler 4.170.0 and must not
 * discard the id, so each field is parsed on its own.
 */
const VersionMetadataSchema = z.looseObject({ id: z.unknown(), tag: z.unknown() });
const VersionIdSchema = z.string().min(1).max(128);
const BuildTagSchema = z.string().min(1).max(128);
const GitShaSchema = z.string().regex(/^[0-9a-f]{40}$/i);

/** The deploy/build attribution an audit row carries, from the Worker's own version metadata. */
export type BuildAttribution = {
  attributionSource: 'worker-version-metadata' | 'unspecified';
  scriptVersionId?: string;
  gitSha?: string;
  buildTag?: string;
};

/** A comma list of token-signing key ids pulled out of service; empty by default (README). */
const RevokedKidsSchema = z
  .string()
  .transform(value =>
    value
      .split(',')
      .map(kid => kid.trim())
      .filter(kid => kid.length > 0)
  )
  .pipe(z.array(KidSchema));

/**
 * Base URL of `services/github-app-relay` for GitHub App installation calls (e.g.
 * `https://github-app-relay.kiloapps.io/sts-github-app`), whose fixed address is on the Kilo-Org IP
 * allow list. Empty calls `https://api.github.com` directly (local dev and tests only).
 */
const GithubAppRelayUrlSchema = z.union([
  z.literal(''),
  z.url({ protocol: /^https$/ }).transform(withoutTrailingSlash),
]);

const SUPABASE_POOLER_HOST_PATTERN = /(^|\.)pooler\.supabase\.(com|co)$/i;

const DbMigrationTargetConfigSchema = z
  .discriminatedUnion('mode', [
    z.strictObject({
      mode: z.literal('hyperdrive'),
      binding: z.string().regex(/^DB_MIGRATION_LEASE_[A-Z0-9_]{1,40}$/),
      clientHost: z.string().min(1).max(255),
      clientPort: z.number().int().min(1).max(65535).default(5432),
      clientDatabase: z.string().min(1).max(63).default('postgres'),
      sslMode: z.enum(['verify-full', 'require', 'disable']).default('verify-full'),
    }),
    z.strictObject({
      mode: z.literal('direct'),
      host: z.string().min(1).max(255),
      port: z.number().int().min(1).max(65535).default(5432),
      database: z.string().min(1).max(63).default('postgres'),
      user: z.string().min(1).max(128),
      passwordSecret: z.enum([
        DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
        DB_MIGRATION_ISSUER_UTS_PASSWORD_SECRET,
      ]),
      clientHost: z.string().min(1).max(255).optional(),
      clientPort: z.number().int().min(1).max(65535).optional(),
      sslMode: z.enum(['verify-full', 'require', 'disable']).default('verify-full'),
    }),
  ])
  .refine(
    target => {
      const clientHost =
        target.mode === 'hyperdrive' ? target.clientHost : (target.clientHost ?? target.host);
      const issuerLoopback = target.mode === 'hyperdrive' ? true : isLoopbackHost(target.host);
      return target.sslMode === 'verify-full' || (isLoopbackHost(clientHost) && issuerLoopback);
    },
    { message: 'sslMode must be verify-full for non-loopback hosts' }
  )
  .refine(
    target => {
      const clientHost =
        target.mode === 'hyperdrive' ? target.clientHost : (target.clientHost ?? target.host);
      const issuerHost = target.mode === 'direct' ? target.host : null;
      return (
        !SUPABASE_POOLER_HOST_PATTERN.test(clientHost) &&
        (issuerHost === null || !SUPABASE_POOLER_HOST_PATTERN.test(issuerHost))
      );
    },
    {
      message: 'DB migration lease targets must connect directly, not through a Supabase pooler',
    }
  );

const DbMigrationTargetsMapSchema = z.partialRecord(
  DbMigrationLeaseTargetSchema,
  DbMigrationTargetConfigSchema
);

/**
 * JSON map of configured DB migration lease targets (`{ "app": ..., "uts": ... }`), or empty when
 * no target is enabled in this environment yet.
 */
const DbMigrationLeaseTargetsSchema = z
  .string()
  .default('')
  .transform((value, ctx): Partial<Record<DbMigrationLeaseTarget, DbMigrationTargetConfig>> => {
    const trimmed = value.trim();
    if (trimmed === '') return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'DB_MIGRATION_LEASE_TARGETS must be valid JSON' });
      return z.NEVER;
    }
    const result = DbMigrationTargetsMapSchema.safeParse(parsed);
    if (!result.success) {
      ctx.addIssue({
        code: 'custom',
        message: `DB_MIGRATION_LEASE_TARGETS is invalid: ${result.error.message}`,
      });
      return z.NEVER;
    }
    return result.data;
  });
/** The non-empty JWS `kid` of the key that signs `/.well-known/jwks-snapshot`. */
export const JwksSnapshotKeyVersionSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

/** Every plain var STS reads; each deployed block of `wrangler.jsonc` sets all of them (repo check). */
const RawEnvVarsSchema = z.object({
  STS_ENVIRONMENT: StsEnvironmentSchema,
  STS_ISSUER: z.url().transform(withoutTrailingSlash),
  MANAGER_BASE_URL: z.url().transform(withoutTrailingSlash),
  MANAGER_PROJECT_ID: z.string().min(1),
  MANAGER_ENVIRONMENT_SLUG: z.string().min(1),
  MANAGER_IDENTITY_ID: z.string().min(1),
  /**
   * The identity the mint objects read `/ci/minting` as (`sts-minting-production`); every mint
   * read uses it (README
   * "Cloudflare deploy tokens").
   */
  MINTING_MANAGER_IDENTITY_ID: z.string().min(1),
  /**
   * The dedicated Infisical CRUD machine identity for self-serve secret CRUD (Step 14). Empty
   * or absent: every secret-crud route answers `503 not_configured`, so deploys stay safe
   * before the identity is provisioned. Its Infisical role must deny `/ci/minting`.
   */
  CRUD_MANAGER_IDENTITY_ID: z
    .union([z.literal(''), z.string().min(1)])
    .optional()
    .default(''),
  /**
   * Dedicated `dev`-only Infisical machine identity for `/admin/secrets` DEV routes. Empty or
   * absent: every dev secret-crud route answers `503 not_configured` while production routes keep
   * working. Its Infisical role grants `environment == "dev"` only and denies `/ci/minting`.
   */
  DEV_CRUD_MANAGER_IDENTITY_ID: z
    .union([z.literal(''), z.string().min(1)])
    .optional()
    .default(''),
  /**
   * UTS subjects allowed to approve production secret changes (comma list). Empty: nobody can
   * approve (fail closed) until the allowlist is provisioned.
   */
  SECRET_CRUD_SUPER_ADMINS: z
    .string()
    .optional()
    .default('')
    .transform(value =>
      value
        .split(',')
        .map(sub => sub.trim())
        .filter(sub => sub.length > 0)
    ),
  /**
   * UTS subjects allowed to use secret CRUD at all (comma list), in addition to the
   * super-admin approvers. STS checks this itself on every CRUD route, so entitlement never
   * rests on the web app's staff admission. Empty (with empty super-admins): nobody (fail closed).
   */
  SECRET_CRUD_STAFF: z
    .string()
    .optional()
    .default('')
    .transform(value =>
      value
        .split(',')
        .map(sub => sub.trim())
        .filter(sub => sub.length > 0)
    ),
  /** Axiom query token for the delete gate's 30-day zero-read proof; empty fails deletes closed. */
  AXIOM_QUERY_TOKEN: z.string().optional().default(''),
  /**
   * Supported Axiom regional edge query endpoint (the legacy `/v1/datasets/_apl` path retires 2026-12-31).
   * US: `kilo-audit` and `cloudflare-logpush` live in Axiom US (`us-east-1.aws.edge.axiom.co`).
   */
  AXIOM_EDGE_URL: z.url().optional().default('https://us-east-1.aws.edge.axiom.co/v1/query/_apl'),
  /**
   * Explicit delete-gate Axiom dataset / relay script overrides. Empty: derived from
   * the deployment (`kilo-audit`/`audit-relay`, suffixed per environment). Local and
   * test configs set them so a local run never queries the hosted dataset.
   */
  AXIOM_AUDIT_DATASET: z.string().optional().default(''),
  AXIOM_RELAY_SCRIPT: z.string().optional().default(''),
  DO_JURISDICTION: z.enum(['eu', 'none']),
  TOKEN_SIGNING_KIDS_REVOKED: RevokedKidsSchema,
  /**
   * The Cloudflare account id STS mints CI deploy tokens in (README "Cloudflare deploy tokens").
   * Empty: this environment mints none.
   */
  CF_DEPLOY_ACCOUNT_ID: z.union([z.literal(''), z.string().regex(/^[0-9a-f]{32}$/)]),
  DB_MIGRATION_LEASE_TARGETS: DbMigrationLeaseTargetsSchema,
  GITHUB_APP_RELAY_URL: GithubAppRelayUrlSchema,
  /** Empty or absent: this environment serves no signed key-set snapshot. */
  JWKS_SNAPSHOT_KEY_VERSION: z.union([z.literal(''), JwksSnapshotKeyVersionSchema]).optional(),
  JWKS_SNAPSHOT_PUBLIC_KEY: z
    .string()
    .refine(value => parseJwksSnapshotPins(value) !== null, {
      message: 'JWKS_SNAPSHOT_PUBLIC_KEY must hold 1 or 2 Ed25519 or ML-DSA-87 public key pins',
    })
    .optional(),
  /** Optional second pin for ML-DSA-87 → ML-DSA-87 rotation within Cloudflare's 5,120-byte var cap. */
  JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: z
    .union([
      z.literal(''),
      z.string().refine(
        value => {
          const pins = parseJwksSnapshotPins(value);
          return pins !== null && pins.length === 1;
        },
        {
          message: 'JWKS_SNAPSHOT_PUBLIC_KEY_NEXT must hold a single Ed25519 or ML-DSA-87 pin',
        }
      ),
    ])
    .optional(),
});

export const EnvVarsSchema = RawEnvVarsSchema.superRefine((vars, ctx) => {
  const next = vars.JWKS_SNAPSHOT_PUBLIC_KEY_NEXT;
  if (next === undefined || next === '') return;
  if (vars.JWKS_SNAPSHOT_PUBLIC_KEY === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['JWKS_SNAPSHOT_PUBLIC_KEY_NEXT'],
      message: 'JWKS_SNAPSHOT_PUBLIC_KEY_NEXT requires JWKS_SNAPSHOT_PUBLIC_KEY',
    });
    return;
  }
  if (parseJwksSnapshotPins(vars.JWKS_SNAPSHOT_PUBLIC_KEY, next) === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['JWKS_SNAPSHOT_PUBLIC_KEY_NEXT'],
      message:
        'JWKS_SNAPSHOT_PUBLIC_KEY and JWKS_SNAPSHOT_PUBLIC_KEY_NEXT together must hold at most 2 distinct pins',
    });
  }
});

/** The manager identities that serve secret CRUD: production `crud` and the `dev`-only `dev-crud`. */
export const CRUD_MANAGER_PRINCIPALS = ['crud', 'dev-crud'] as const;

/**
 * Every manager identity STS logs in as: `refresher` for every folder read but `/ci/minting`,
 * `minting` for the deploy-token object's `/ci/minting` read alone (README "Cloudflare deploy
 * tokens"), plus the secret-CRUD identities above.
 */
export const MANAGER_PRINCIPALS = ['refresher', 'minting', ...CRUD_MANAGER_PRINCIPALS] as const;

export type CrudManagerPrincipal = (typeof CRUD_MANAGER_PRINCIPALS)[number];
export type ManagerPrincipal = (typeof MANAGER_PRINCIPALS)[number];

export type { ManagerConfig, ManagerLoginClaims };

export type StsConfig = {
  environment: StsEnvironment;
  issuer: string;
  jurisdiction: 'eu' | 'none';
  /** The refresher identity's login: every folder read but `/ci/minting`. */
  manager: ManagerConfig;
  /** The mint objects' own login, the `/ci/minting` read alone. */
  minting: ManagerConfig;
  /** The secret-CRUD identity's login (production slug), or null when not provisioned. */
  crud: ManagerConfig | null;
  /** The `dev`-only secret-CRUD identity's login, or null when not provisioned. */
  devCrud: ManagerConfig | null;
  /** UTS subjects on the secret-CRUD super-admin approver allowlist. */
  secretCrudSuperAdmins: readonly string[];
  /** UTS subjects on the secret-CRUD staff allowlist (approvers are staff too). */
  secretCrudStaff: readonly string[];
  /** Axiom query token for the delete gate, or null when deletes must fail closed. */
  axiomQueryToken: string | null;
  /** The Axiom edge query endpoint the delete gate queries. */
  axiomEdgeUrl: string;
  /** Explicit Axiom dataset override for the delete gate, or null to derive it. */
  axiomAuditDataset: string | null;
  /** Explicit audit-relay script override for the delete gate, or null to derive it. */
  axiomRelayScript: string | null;
  /** Token-signing key ids never used again and dropped from the key set (emergency removal). */
  revokedTokenKids: readonly string[];
  /** Relay base URL for GitHub App calls, or null for direct `https://api.github.com` (local/test). */
  githubAppRelayUrl: string | null;
  /**
   * The Cloudflare account STS mints CI deploy tokens in, or null when this environment mints
   * none (every deploy-token request answers `unavailable`).
   */
  cloudflareDeployAccountId: string | null;
  /** Per-target connection config for CI database migration leases; empty when disabled. */
  dbMigrationLeaseTargets: Readonly<
    Partial<Record<DbMigrationLeaseTarget, DbMigrationTargetConfig>>
  >;
  /**
   * The JWS `kid` of the dedicated key that signs the key-set snapshot, or null when this
   * environment serves no snapshot (the route answers 404).
   */
  jwksSnapshotKeyVersion: string | null;
  /** The public half of the snapshot signing key; the object pins a bootstrap import to it. */
  jwksSnapshotPublicKey: string | undefined;
  /** Optional second snapshot public key pin for ML-DSA-87 → ML-DSA-87 rotation. */
  jwksSnapshotPublicKeyNext: string | undefined;
  /** Which Worker version, and which git commit when its deploy tag carried one, wrote a row. */
  buildAttribution: BuildAttribution;
};

/** The plain vars as the runtime hands them in, before `readConfig` checks them. */
export type Env = z.input<typeof EnvVarsSchema> & {
  /** Filled by the `version_metadata` binding when the platform provides it. */
  CF_VERSION_METADATA?: unknown;
  /** The deployed commit, set explicitly by the deploy workflow; `--tag` is a bundle fingerprint. */
  STS_BUILD_GIT_SHA?: string;
  /** Bootstrap the pinned Ed25519 signing key into private key-set DO storage. */
  JWKS_SNAPSHOT_SIGNING_KEY_PKCS8?: string;
  /**
   * STS's own Worker secret keying internal Durable Object RPC capability tokens
   * (`dos/capability-auth.ts`). Absent until provisioned; the previous key verifies only,
   * during a rotation. Never an Infisical bundle value: no workload may read it.
   */
  STS_DO_CAPABILITY_KEY?: string;
  STS_DO_CAPABILITY_KEY_PREVIOUS?: string;
  /**
   * Per-workload `SecretsBroker` caller HMAC keys (`src/broker-auth.ts`) as JSON
   * `{"<workload>": "<key>" | ["<current>", "<previous>"]}`. A Worker secret, never an
   * Infisical bundle value. Required in every environment: without it every broker call refuses.
   */
  STS_BROKER_CALLER_HMAC_KEYS?: string;
  STS_BUNDLE_DO: DurableObjectNamespace<BundleDO>;
  STS_REFRESHER_DO: DurableObjectNamespace<RefresherDO>;
  STS_SIGNER_DO: DurableObjectNamespace<SignerDO>;
  STS_DENIAL_DO: DurableObjectNamespace<DenialDO>;
  STS_TOKEN_SIGNER_DO: DurableObjectNamespace<TokenSignerDO>;
  STS_TOKEN_KEY_SET_DO: DurableObjectNamespace<TokenKeySetDO>;
  STS_DEPLOY_TOKEN_DO: DurableObjectNamespace<DeployTokenDO>;
  STS_GITHUB_APP_TOKEN_DO: DurableObjectNamespace<GithubAppTokenDO>;
  STS_DB_MIGRATION_LEASE_DO: DurableObjectNamespace<DbMigrationLeaseDO>;
  STS_SECRET_CRUD_DO: DurableObjectNamespace<SecretCrudDO>;
  /**
   * The `uts-feed` Worker's `FeedReader` entrypoint: the key set and signed revocation feed the
   * staff-token verifier reads. Absent: every staff-token check answers unavailable.
   */
  UTS_FEED?: FeedReaderBinding;
  DB_MIGRATION_LEASE_APP?: Hyperdrive;
  DB_MIGRATION_LEASE_UTS?: Hyperdrive;
  AUDIT_QUEUE: Queue;
};

export { MANAGER_AUTH_PATH, MANAGER_JWKS_PATH };

/** The manager config one identity logs in with, or null when an optional identity is unconfigured. */
export function managerConfigFor(
  config: StsConfig,
  principal: ManagerPrincipal
): ManagerConfig | null {
  switch (principal) {
    case 'refresher':
      return config.manager;
    case 'minting':
      return config.minting;
    case 'crud':
      return config.crud;
    case 'dev-crud':
      return config.devCrud;
  }
}

/** The manager config one identity logs in with; its subject names the principal that signs. */
function managerConfig(
  vars: z.infer<typeof EnvVarsSchema>,
  identityId: string,
  principal: ManagerPrincipal
): ManagerConfig {
  return {
    baseUrl: vars.MANAGER_BASE_URL,
    projectId: vars.MANAGER_PROJECT_ID,
    environmentSlug: vars.MANAGER_ENVIRONMENT_SLUG,
    identityId,
    login: buildManagerLoginClaims({
      issuerOrigin: vars.STS_ISSUER,
      subject: `sts:${vars.STS_ENVIRONMENT}:${principal}`,
      managerBaseUrl: vars.MANAGER_BASE_URL,
      identityId,
    }),
  };
}

type EnvCacheSnapshot = {
  STS_ENVIRONMENT: Env['STS_ENVIRONMENT'];
  STS_ISSUER: Env['STS_ISSUER'];
  MANAGER_BASE_URL: Env['MANAGER_BASE_URL'];
  MANAGER_PROJECT_ID: Env['MANAGER_PROJECT_ID'];
  MANAGER_ENVIRONMENT_SLUG: Env['MANAGER_ENVIRONMENT_SLUG'];
  MANAGER_IDENTITY_ID: Env['MANAGER_IDENTITY_ID'];
  MINTING_MANAGER_IDENTITY_ID: Env['MINTING_MANAGER_IDENTITY_ID'];
  CRUD_MANAGER_IDENTITY_ID: Env['CRUD_MANAGER_IDENTITY_ID'];
  DEV_CRUD_MANAGER_IDENTITY_ID: Env['DEV_CRUD_MANAGER_IDENTITY_ID'];
  SECRET_CRUD_SUPER_ADMINS: Env['SECRET_CRUD_SUPER_ADMINS'];
  SECRET_CRUD_STAFF: Env['SECRET_CRUD_STAFF'];
  AXIOM_QUERY_TOKEN: Env['AXIOM_QUERY_TOKEN'];
  AXIOM_EDGE_URL: Env['AXIOM_EDGE_URL'];
  AXIOM_AUDIT_DATASET: Env['AXIOM_AUDIT_DATASET'];
  AXIOM_RELAY_SCRIPT: Env['AXIOM_RELAY_SCRIPT'];
  DO_JURISDICTION: Env['DO_JURISDICTION'];
  TOKEN_SIGNING_KIDS_REVOKED: Env['TOKEN_SIGNING_KIDS_REVOKED'];
  CF_DEPLOY_ACCOUNT_ID: Env['CF_DEPLOY_ACCOUNT_ID'];
  DB_MIGRATION_LEASE_TARGETS: Env['DB_MIGRATION_LEASE_TARGETS'];
  GITHUB_APP_RELAY_URL: Env['GITHUB_APP_RELAY_URL'];
  JWKS_SNAPSHOT_KEY_VERSION: Env['JWKS_SNAPSHOT_KEY_VERSION'];
  JWKS_SNAPSHOT_PUBLIC_KEY: Env['JWKS_SNAPSHOT_PUBLIC_KEY'];
  JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: Env['JWKS_SNAPSHOT_PUBLIC_KEY_NEXT'];
  STS_BUILD_GIT_SHA: Env['STS_BUILD_GIT_SHA'];
  versionId: unknown;
  versionTag: unknown;
};

let envConfigCache: { snapshot: EnvCacheSnapshot; config: StsConfig } | null = null;

function envSnapshot(env: Env): EnvCacheSnapshot {
  const metadata = env.CF_VERSION_METADATA;
  const meta =
    typeof metadata === 'object' && metadata !== null
      ? (metadata as Record<string, unknown>)
      : undefined;
  return {
    STS_ENVIRONMENT: env.STS_ENVIRONMENT,
    STS_ISSUER: env.STS_ISSUER,
    MANAGER_BASE_URL: env.MANAGER_BASE_URL,
    MANAGER_PROJECT_ID: env.MANAGER_PROJECT_ID,
    MANAGER_ENVIRONMENT_SLUG: env.MANAGER_ENVIRONMENT_SLUG,
    MANAGER_IDENTITY_ID: env.MANAGER_IDENTITY_ID,
    MINTING_MANAGER_IDENTITY_ID: env.MINTING_MANAGER_IDENTITY_ID,
    CRUD_MANAGER_IDENTITY_ID: env.CRUD_MANAGER_IDENTITY_ID,
    DEV_CRUD_MANAGER_IDENTITY_ID: env.DEV_CRUD_MANAGER_IDENTITY_ID,
    SECRET_CRUD_SUPER_ADMINS: env.SECRET_CRUD_SUPER_ADMINS,
    SECRET_CRUD_STAFF: env.SECRET_CRUD_STAFF,
    AXIOM_QUERY_TOKEN: env.AXIOM_QUERY_TOKEN,
    AXIOM_EDGE_URL: env.AXIOM_EDGE_URL,
    AXIOM_AUDIT_DATASET: env.AXIOM_AUDIT_DATASET,
    AXIOM_RELAY_SCRIPT: env.AXIOM_RELAY_SCRIPT,
    DO_JURISDICTION: env.DO_JURISDICTION,
    TOKEN_SIGNING_KIDS_REVOKED: env.TOKEN_SIGNING_KIDS_REVOKED,
    CF_DEPLOY_ACCOUNT_ID: env.CF_DEPLOY_ACCOUNT_ID,
    DB_MIGRATION_LEASE_TARGETS: env.DB_MIGRATION_LEASE_TARGETS,
    GITHUB_APP_RELAY_URL: env.GITHUB_APP_RELAY_URL,
    JWKS_SNAPSHOT_KEY_VERSION: env.JWKS_SNAPSHOT_KEY_VERSION,
    JWKS_SNAPSHOT_PUBLIC_KEY: env.JWKS_SNAPSHOT_PUBLIC_KEY,
    JWKS_SNAPSHOT_PUBLIC_KEY_NEXT: env.JWKS_SNAPSHOT_PUBLIC_KEY_NEXT,
    STS_BUILD_GIT_SHA: env.STS_BUILD_GIT_SHA,
    versionId: meta?.id,
    versionTag: meta?.tag,
  };
}

/** Validates every plain configuration var. Called at the start of each entry. */
export function readConfig(env: Env): StsConfig {
  const cached = envConfigCache;
  if (cached !== null) {
    const s = cached.snapshot;
    if (
      env.STS_ENVIRONMENT === s.STS_ENVIRONMENT &&
      env.STS_ISSUER === s.STS_ISSUER &&
      env.MANAGER_BASE_URL === s.MANAGER_BASE_URL &&
      env.MANAGER_PROJECT_ID === s.MANAGER_PROJECT_ID &&
      env.MANAGER_ENVIRONMENT_SLUG === s.MANAGER_ENVIRONMENT_SLUG &&
      env.MANAGER_IDENTITY_ID === s.MANAGER_IDENTITY_ID &&
      env.MINTING_MANAGER_IDENTITY_ID === s.MINTING_MANAGER_IDENTITY_ID &&
      env.CRUD_MANAGER_IDENTITY_ID === s.CRUD_MANAGER_IDENTITY_ID &&
      env.DEV_CRUD_MANAGER_IDENTITY_ID === s.DEV_CRUD_MANAGER_IDENTITY_ID &&
      env.SECRET_CRUD_SUPER_ADMINS === s.SECRET_CRUD_SUPER_ADMINS &&
      env.SECRET_CRUD_STAFF === s.SECRET_CRUD_STAFF &&
      env.AXIOM_QUERY_TOKEN === s.AXIOM_QUERY_TOKEN &&
      env.AXIOM_EDGE_URL === s.AXIOM_EDGE_URL &&
      env.AXIOM_AUDIT_DATASET === s.AXIOM_AUDIT_DATASET &&
      env.AXIOM_RELAY_SCRIPT === s.AXIOM_RELAY_SCRIPT &&
      env.DO_JURISDICTION === s.DO_JURISDICTION &&
      env.TOKEN_SIGNING_KIDS_REVOKED === s.TOKEN_SIGNING_KIDS_REVOKED &&
      env.CF_DEPLOY_ACCOUNT_ID === s.CF_DEPLOY_ACCOUNT_ID &&
      env.DB_MIGRATION_LEASE_TARGETS === s.DB_MIGRATION_LEASE_TARGETS &&
      env.GITHUB_APP_RELAY_URL === s.GITHUB_APP_RELAY_URL &&
      env.JWKS_SNAPSHOT_KEY_VERSION === s.JWKS_SNAPSHOT_KEY_VERSION &&
      env.JWKS_SNAPSHOT_PUBLIC_KEY === s.JWKS_SNAPSHOT_PUBLIC_KEY &&
      env.JWKS_SNAPSHOT_PUBLIC_KEY_NEXT === s.JWKS_SNAPSHOT_PUBLIC_KEY_NEXT &&
      env.STS_BUILD_GIT_SHA === s.STS_BUILD_GIT_SHA &&
      envVersionId(env) === s.versionId &&
      envVersionTag(env) === s.versionTag
    ) {
      return cached.config;
    }
  }
  const vars = EnvVarsSchema.parse(env);
  const config: StsConfig = {
    environment: vars.STS_ENVIRONMENT,
    issuer: vars.STS_ISSUER,
    jurisdiction: vars.DO_JURISDICTION,
    manager: managerConfig(vars, vars.MANAGER_IDENTITY_ID, 'refresher'),
    minting: managerConfig(vars, vars.MINTING_MANAGER_IDENTITY_ID, 'minting'),
    crud:
      vars.CRUD_MANAGER_IDENTITY_ID === ''
        ? null
        : managerConfig(vars, vars.CRUD_MANAGER_IDENTITY_ID, 'crud'),
    devCrud:
      vars.DEV_CRUD_MANAGER_IDENTITY_ID === ''
        ? null
        : managerConfig(vars, vars.DEV_CRUD_MANAGER_IDENTITY_ID, 'dev-crud'),
    secretCrudSuperAdmins: vars.SECRET_CRUD_SUPER_ADMINS,
    secretCrudStaff: vars.SECRET_CRUD_STAFF,
    axiomQueryToken: vars.AXIOM_QUERY_TOKEN === '' ? null : vars.AXIOM_QUERY_TOKEN,
    axiomEdgeUrl: vars.AXIOM_EDGE_URL,
    axiomAuditDataset: vars.AXIOM_AUDIT_DATASET === '' ? null : vars.AXIOM_AUDIT_DATASET,
    axiomRelayScript: vars.AXIOM_RELAY_SCRIPT === '' ? null : vars.AXIOM_RELAY_SCRIPT,
    revokedTokenKids: vars.TOKEN_SIGNING_KIDS_REVOKED,
    githubAppRelayUrl: vars.GITHUB_APP_RELAY_URL === '' ? null : vars.GITHUB_APP_RELAY_URL,
    cloudflareDeployAccountId: vars.CF_DEPLOY_ACCOUNT_ID === '' ? null : vars.CF_DEPLOY_ACCOUNT_ID,
    dbMigrationLeaseTargets: vars.DB_MIGRATION_LEASE_TARGETS,
    jwksSnapshotKeyVersion:
      vars.JWKS_SNAPSHOT_KEY_VERSION === undefined || vars.JWKS_SNAPSHOT_KEY_VERSION === ''
        ? null
        : vars.JWKS_SNAPSHOT_KEY_VERSION,
    jwksSnapshotPublicKey: vars.JWKS_SNAPSHOT_PUBLIC_KEY,
    jwksSnapshotPublicKeyNext:
      vars.JWKS_SNAPSHOT_PUBLIC_KEY_NEXT === '' ? undefined : vars.JWKS_SNAPSHOT_PUBLIC_KEY_NEXT,
    buildAttribution: buildAttribution(env.CF_VERSION_METADATA, env.STS_BUILD_GIT_SHA),
  };
  envConfigCache = { snapshot: envSnapshot(env), config };
  return config;
}

function envVersionId(env: Env): unknown {
  const metadata = env.CF_VERSION_METADATA;
  if (typeof metadata !== 'object' || metadata === null) return undefined;
  return (metadata as Record<string, unknown>).id;
}

function envVersionTag(env: Env): unknown {
  const metadata = env.CF_VERSION_METADATA;
  if (typeof metadata !== 'object' || metadata === null) return undefined;
  return (metadata as Record<string, unknown>).tag;
}

/**
 * The Worker version that runs this code, plus the deployed commit when the deployment names it
 * explicitly. The version id and the deploy tag are reported as they are: CI passes a
 * sha256- bundle fingerprint as `--tag`, so a tag is never read as a git SHA. Without the binding
 * (a plain `wrangler dev`) the row says so rather than guessing.
 */
function buildAttribution(metadata: unknown, explicitGitSha: unknown): BuildAttribution {
  const version = VersionMetadataSchema.safeParse(metadata).data;
  const scriptVersionId = VersionIdSchema.safeParse(version?.id).data;
  const buildTag = BuildTagSchema.safeParse(version?.tag).data;
  const gitSha = GitShaSchema.safeParse(explicitGitSha).data;
  if (scriptVersionId === undefined && buildTag === undefined && gitSha === undefined) {
    return { attributionSource: 'unspecified' };
  }
  return {
    attributionSource: scriptVersionId === undefined ? 'unspecified' : 'worker-version-metadata',
    ...(scriptVersionId === undefined ? {} : { scriptVersionId }),
    ...(gitSha === undefined ? {} : { gitSha }),
    ...(buildTag === undefined ? {} : { buildTag }),
  };
}
