import { StsEnvironmentSchema, type StsEnvironment } from '@kilocode/sts-contracts';
import type { DbMigrationLeaseTarget } from '@kilocode/sts-contracts';
import {
  DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
  DB_MIGRATION_ISSUER_UTS_PASSWORD_SECRET,
} from './constants';
import { isLoopbackHost, type DbMigrationTargetConfig } from './db-migration-leases/postgres';
import type { DbMigrationLeaseDO } from './dos/DbMigrationLeaseDO';
import { z } from 'zod';
import type { BundleDO } from './dos/BundleDO';
import type { DenialDO } from './dos/DenialDO';
import type { DeployTokenDO } from './dos/DeployTokenDO';
import type { GithubAppTokenDO } from './dos/GithubAppTokenDO';
import type { LeaseDO } from './dos/LeaseDO';
import type { RefresherDO } from './dos/RefresherDO';
import type { SignerDO } from './dos/SignerDO';
import type { TokenKeySetDO } from './dos/TokenKeySetDO';
import type { TokenSignerDO } from './dos/TokenSignerDO';

function withoutTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

/** An Ed25519 key's RFC 7638 thumbprint: SHA-256, base64url without padding. */
export const KidSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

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

/**
 * The Hyperdrive bindings of the replicas the lease object sweeps (README "Replica sessions"): a
 * comma list of binding names, each `LEASE_SWEEP_` and capitals, digits or `_`; empty sweeps none.
 * Each named binding must exist in the same block of `wrangler.jsonc` (repo check).
 */
const ReplicaSweepBindingsSchema = z
  .string()
  .transform(value =>
    value
      .split(',')
      .map(name => name.trim())
      .filter(name => name.length > 0)
  )
  .pipe(z.array(z.string().regex(/^LEASE_SWEEP_[A-Z0-9_]{1,40}$/)))
  .refine(names => new Set(names).size === names.length, { message: 'a binding is listed twice' });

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

const DbMigrationTargetsMapSchema = z.strictObject({
  app: DbMigrationTargetConfigSchema.optional(),
  uts: DbMigrationTargetConfigSchema.optional(),
});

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
export const EnvVarsSchema = z.object({
  STS_ENVIRONMENT: StsEnvironmentSchema,
  STS_ISSUER: z.url().transform(withoutTrailingSlash),
  MANAGER_BASE_URL: z.url().transform(withoutTrailingSlash),
  MANAGER_PROJECT_ID: z.string().min(1),
  /**
   * The project's slug, which the Infisical lease API takes instead of its id. Empty: this
   * environment has no lease (every lease request answers `unavailable`).
   */
  MANAGER_PROJECT_SLUG: z.union([z.literal(''), z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)]),
  MANAGER_ENVIRONMENT_SLUG: z.string().min(1),
  MANAGER_IDENTITY_ID: z.string().min(1),
  /**
   * The identity the deploy-token object reads `/ci/minting` as, one per environment
   * (`sts-minting-production`, `sts-minting-staging`). Empty: those reads log in as
   * `MANAGER_IDENTITY_ID` with the refresher subject, the pre-split behavior (README
   * "Cloudflare deploy tokens").
   */
  MINTING_MANAGER_IDENTITY_ID: z.union([z.literal(''), z.string().min(1)]),
  /**
   * Whether the deploy-token object logs in as `MINTING_MANAGER_IDENTITY_ID`. `off` keeps it on
   * the refresher identity while `SignerDO` already signs for the minting one, so a deploy that
   * stages the id changes no login; a later deploy flips this to `on`. `on` with an empty id is
   * refused (README "Cloudflare deploy tokens").
   */
  MINTING_MANAGER_IDENTITY_MODE: z.enum(['off', 'on']).default('off'),
  DO_JURISDICTION: z.enum(['eu', 'none']),
  TOKEN_SIGNING_KIDS_REVOKED: RevokedKidsSchema,
  /**
   * The Cloudflare account id STS mints CI deploy tokens in (README "Cloudflare deploy tokens").
   * Empty: this environment mints none.
   */
  CF_DEPLOY_ACCOUNT_ID: z.union([z.literal(''), z.string().regex(/^[0-9a-f]{32}$/)]),
  LEASE_REPLICA_SWEEP_BINDINGS: ReplicaSweepBindingsSchema,
  DB_MIGRATION_LEASE_TARGETS: DbMigrationLeaseTargetsSchema,
  GITHUB_APP_RELAY_URL: GithubAppRelayUrlSchema,
  /** Empty or absent: this environment serves no signed key-set snapshot. */
  JWKS_SNAPSHOT_KEY_VERSION: z.union([z.literal(''), JwksSnapshotKeyVersionSchema]).optional(),
  JWKS_SNAPSHOT_SIGNER: z.enum(['worker', 'key-set']).default('worker'),
  JWKS_SNAPSHOT_PUBLIC_KEY: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
});

/**
 * The two manager identities STS logs in as: `refresher` for every folder read but `/ci/minting`,
 * `minting` for the deploy-token object's `/ci/minting` read alone (README "Cloudflare deploy
 * tokens").
 */
export type ManagerPrincipal = 'refresher' | 'minting';

/** Whether the deploy-token object logs in as its own `minting` identity. */
export type MintingIdentityMode = 'off' | 'on';

/** The claims Infisical JWT Auth checks on the login JWT; every value is exact (design 4.2). */
export type ManagerLoginClaims = {
  issuer: string;
  audience: string;
  subject: string;
};

export type ManagerConfig = {
  baseUrl: string;
  projectId: string;
  /** Null when this environment has no lease. */
  projectSlug: string | null;
  environmentSlug: string;
  identityId: string;
  login: ManagerLoginClaims;
};

export type StsConfig = {
  environment: StsEnvironment;
  issuer: string;
  jurisdiction: 'eu' | 'none';
  /** The refresher identity's login: every folder read but `/ci/minting`. */
  manager: ManagerConfig;
  /**
   * The deploy-token object's own login, the `/ci/minting` read alone. Staged whenever
   * `MINTING_MANAGER_IDENTITY_ID` is set, even while `mintingIdentityMode` is `off`, so
   * `SignerDO` signs for it before any deploy switches the read to it.
   */
  minting: ManagerConfig;
  /** Whether the deploy-token object logs in as `minting` rather than the refresher. */
  mintingIdentityMode: MintingIdentityMode;
  /** Token-signing key ids never used again and dropped from the key set (emergency removal). */
  revokedTokenKids: readonly string[];
  /** Relay base URL for GitHub App calls, or null for direct `https://api.github.com` (local/test). */
  githubAppRelayUrl: string | null;
  /**
   * The Cloudflare account STS mints CI deploy tokens in, or null when this environment mints
   * none (every deploy-token request answers `unavailable`).
   */
  cloudflareDeployAccountId: string | null;
  /** The Hyperdrive binding names of the replicas the lease object sweeps; empty for none. */
  replicaSweepBindings: readonly string[];
  /** Per-target connection config for CI database migration leases; empty when disabled. */
  dbMigrationLeaseTargets: Readonly<
    Partial<Record<DbMigrationLeaseTarget, DbMigrationTargetConfig>>
  >;
  /**
   * The JWS `kid` of the dedicated key that signs the key-set snapshot, or null when this
   * environment serves no snapshot (the route answers 404).
   */
  jwksSnapshotKeyVersion: string | null;
  jwksSnapshotSigner: 'worker' | 'key-set';
  jwksSnapshotPublicKey: string | undefined;
};

export type Env = {
  STS_ENVIRONMENT: string;
  STS_ISSUER: string;
  MANAGER_BASE_URL: string;
  MANAGER_PROJECT_ID: string;
  MANAGER_PROJECT_SLUG: string;
  MANAGER_ENVIRONMENT_SLUG: string;
  MANAGER_IDENTITY_ID: string;
  MINTING_MANAGER_IDENTITY_ID: string;
  MINTING_MANAGER_IDENTITY_MODE: string;
  DO_JURISDICTION: string;
  TOKEN_SIGNING_KIDS_REVOKED: string;
  GITHUB_APP_RELAY_URL: string;
  CF_DEPLOY_ACCOUNT_ID: string;
  LEASE_REPLICA_SWEEP_BINDINGS: string;
  DB_MIGRATION_LEASE_TARGETS?: string;
  JWKS_SNAPSHOT_KEY_VERSION?: string;
  JWKS_SNAPSHOT_SIGNER?: string;
  JWKS_SNAPSHOT_PUBLIC_KEY?: string;
  /** Bootstrap the pinned Ed25519 signing key into private key-set DO storage. */
  JWKS_SNAPSHOT_SIGNING_KEY_PKCS8?: string;
  STS_BUNDLE_DO: DurableObjectNamespace<BundleDO>;
  STS_REFRESHER_DO: DurableObjectNamespace<RefresherDO>;
  STS_SIGNER_DO: DurableObjectNamespace<SignerDO>;
  STS_DENIAL_DO: DurableObjectNamespace<DenialDO>;
  STS_TOKEN_SIGNER_DO: DurableObjectNamespace<TokenSignerDO>;
  STS_TOKEN_KEY_SET_DO: DurableObjectNamespace<TokenKeySetDO>;
  STS_LEASE_DO: DurableObjectNamespace<LeaseDO>;
  STS_DEPLOY_TOKEN_DO: DurableObjectNamespace<DeployTokenDO>;
  STS_GITHUB_APP_TOKEN_DO: DurableObjectNamespace<GithubAppTokenDO>;
  STS_DB_MIGRATION_LEASE_DO: DurableObjectNamespace<DbMigrationLeaseDO>;
  DB_MIGRATION_LEASE_APP?: Hyperdrive;
  DB_MIGRATION_LEASE_UTS?: Hyperdrive;
  AUDIT_QUEUE: Queue;
};

/** Path under `STS_ISSUER` that publishes the manager login key set. */
export const MANAGER_AUTH_PATH = '/manager-auth';
export const MANAGER_JWKS_PATH = `${MANAGER_AUTH_PATH}/.well-known/jwks.json`;

/** The manager config one identity logs in with; its subject names the principal that signs. */
function managerConfig(
  vars: z.infer<typeof EnvVarsSchema>,
  identityId: string,
  principal: ManagerPrincipal
): ManagerConfig {
  return {
    baseUrl: vars.MANAGER_BASE_URL,
    projectId: vars.MANAGER_PROJECT_ID,
    projectSlug: vars.MANAGER_PROJECT_SLUG === '' ? null : vars.MANAGER_PROJECT_SLUG,
    environmentSlug: vars.MANAGER_ENVIRONMENT_SLUG,
    identityId,
    login: {
      issuer: `${vars.STS_ISSUER}${MANAGER_AUTH_PATH}`,
      audience: `${vars.MANAGER_BASE_URL}/identities/${identityId}`,
      subject: `sts:${vars.STS_ENVIRONMENT}:${principal}`,
    },
  };
}

/** Validates every plain configuration var. Called at the start of each entry. */
export function readConfig(env: Env): StsConfig {
  const vars = EnvVarsSchema.parse(env);
  if (vars.MINTING_MANAGER_IDENTITY_MODE === 'on' && vars.MINTING_MANAGER_IDENTITY_ID === '') {
    throw new Error('MINTING_MANAGER_IDENTITY_MODE is on but MINTING_MANAGER_IDENTITY_ID is empty');
  }
  const manager = managerConfig(vars, vars.MANAGER_IDENTITY_ID, 'refresher');
  return {
    environment: vars.STS_ENVIRONMENT,
    issuer: vars.STS_ISSUER,
    jurisdiction: vars.DO_JURISDICTION,
    manager,
    // Empty: one identity and login subject for both reads, the pre-split behavior. Non-empty
    // stages the minting login in `SignerDO` whether the mode below is on or off.
    minting:
      vars.MINTING_MANAGER_IDENTITY_ID === ''
        ? manager
        : managerConfig(vars, vars.MINTING_MANAGER_IDENTITY_ID, 'minting'),
    mintingIdentityMode: vars.MINTING_MANAGER_IDENTITY_MODE,
    revokedTokenKids: vars.TOKEN_SIGNING_KIDS_REVOKED,
    githubAppRelayUrl: vars.GITHUB_APP_RELAY_URL === '' ? null : vars.GITHUB_APP_RELAY_URL,
    cloudflareDeployAccountId: vars.CF_DEPLOY_ACCOUNT_ID === '' ? null : vars.CF_DEPLOY_ACCOUNT_ID,
    replicaSweepBindings: vars.LEASE_REPLICA_SWEEP_BINDINGS,
    dbMigrationLeaseTargets: vars.DB_MIGRATION_LEASE_TARGETS,
    jwksSnapshotKeyVersion:
      vars.JWKS_SNAPSHOT_KEY_VERSION === undefined || vars.JWKS_SNAPSHOT_KEY_VERSION === ''
        ? null
        : vars.JWKS_SNAPSHOT_KEY_VERSION,
    jwksSnapshotSigner: vars.JWKS_SNAPSHOT_SIGNER,
    jwksSnapshotPublicKey: vars.JWKS_SNAPSHOT_PUBLIC_KEY,
  };
}
