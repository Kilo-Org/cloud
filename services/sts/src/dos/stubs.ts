import { TOKEN_SIGNER_SHARDS } from '../constants';
import type { Env, StsConfig } from '../env';
import type { BundleDO } from './BundleDO';
import type { DbMigrationLeaseDO } from './DbMigrationLeaseDO';
import type { DenialDO } from './DenialDO';
import type { DeployTokenDO } from './DeployTokenDO';
import type { GithubAppTokenDO } from './GithubAppTokenDO';
import type { RefresherDO } from './RefresherDO';
import type { SignerDO } from './SignerDO';
import type { TokenKeySetDO } from './TokenKeySetDO';
import type { TokenSignerDO } from './TokenSignerDO';
import type { SecretCrudDO } from './SecretCrudDO';

/** Durable Object names carry the environment so a development object can never serve production. */
export function bundleObjectName(environment: string, workload: string): string {
  return `${environment}:${workload}`;
}

/**
 * Secret-holding objects live in the `eu` jurisdiction in production.
 * workerd enforces no residency, so local development and tests set `DO_JURISDICTION`
 * to `none` and address the same names in the default jurisdiction.
 */
function scoped<Instance extends Rpc.DurableObjectBranded | undefined>(
  config: StsConfig,
  namespace: DurableObjectNamespace<Instance>
): DurableObjectNamespace<Instance> {
  return config.jurisdiction === 'eu' ? namespace.jurisdiction('eu') : namespace;
}

export function getBundleStub(
  env: Env,
  config: StsConfig,
  workload: string,
  options?: DurableObjectNamespaceGetDurableObjectOptions
): DurableObjectStub<BundleDO> {
  const namespace = scoped(config, env.STS_BUNDLE_DO);
  return namespace.getByName(bundleObjectName(config.environment, workload), options);
}

export function getBundleId(env: Env, config: StsConfig, workload: string): DurableObjectId {
  return scoped(config, env.STS_BUNDLE_DO).idFromName(
    bundleObjectName(config.environment, workload)
  );
}

export function getRefresherStub(
  env: Env,
  config: StsConfig,
  options?: DurableObjectNamespaceGetDurableObjectOptions
): DurableObjectStub<RefresherDO> {
  const namespace = scoped(config, env.STS_REFRESHER_DO);
  return namespace.getByName(config.environment, options);
}

export function getSignerStub(
  env: Env,
  config: StsConfig,
  options?: DurableObjectNamespaceGetDurableObjectOptions
): DurableObjectStub<SignerDO> {
  const namespace = scoped(config, env.STS_SIGNER_DO);
  return namespace.getByName(config.environment, options);
}

/** The secret-CRUD ledger object's name; capability tokens for its RPC methods bind it. */
export function secretCrudObjectName(config: StsConfig): string {
  return `secret-crud:${config.environment}`;
}

/** The environment's secret-CRUD approval ledger (one object, EU-scoped like the rest). */
export function getSecretCrudStub(env: Env, config: StsConfig): DurableObjectStub<SecretCrudDO> {
  const namespace = scoped(config, env.STS_SECRET_CRUD_DO);
  return namespace.getByName(secretCrudObjectName(config));
}

export function getDenialStub(env: Env, config: StsConfig): DurableObjectStub<DenialDO> {
  const namespace = scoped(config, env.STS_DENIAL_DO);
  return namespace.getByName(config.environment);
}

/**
 * The environment's deploy-token object: its token ledger, the reaper, and the
 * `sts:<environment>:deploy-tokens` stream.
 */
export function getDeployTokenStub(
  env: Env,
  config: StsConfig,
  options?: DurableObjectNamespaceGetDurableObjectOptions
): DurableObjectStub<DeployTokenDO> {
  const namespace = scoped(config, env.STS_DEPLOY_TOKEN_DO);
  return namespace.getByName(config.environment, options);
}

/**
 * The environment's GitHub App token object: its mint ledger and the
 * `sts:<environment>:github-app-tokens` stream.
 */
export function getGithubAppTokenStub(
  env: Env,
  config: StsConfig
): DurableObjectStub<GithubAppTokenDO> {
  const namespace = scoped(config, env.STS_GITHUB_APP_TOKEN_DO);
  return namespace.getByName(config.environment);
}

/**
 * The environment's DB migration lease object: its ephemeral login ledger, expiry drop alarm, and
 * the `sts:<environment>:db-migration-leases` stream.
 */
export function getDbMigrationLeaseStub(
  env: Env,
  config: StsConfig,
  options?: DurableObjectNamespaceGetDurableObjectOptions
): DurableObjectStub<DbMigrationLeaseDO> {
  const namespace = scoped(config, env.STS_DB_MIGRATION_LEASE_DO);
  return namespace.getByName(config.environment, options);
}

/**
 * The token signer shard one mint call uses: chosen at random per call, so the instances of one
 * workload spread over every shard however large its fleet is. Any shard can sign for any
 * workload; the key set lists the keys of every shard.
 */
export function pickTokenSignerShard(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] % TOKEN_SIGNER_SHARDS;
}

/** One token signer shard's object name; capability tokens for its RPC methods bind it. */
export function tokenSignerObjectName(config: StsConfig, shard: number): string {
  return `${config.environment}:${shard}`;
}

export function getTokenSignerId(env: Env, config: StsConfig, shard: number): DurableObjectId {
  return scoped(config, env.STS_TOKEN_SIGNER_DO).idFromName(tokenSignerObjectName(config, shard));
}

/**
 * One token signer shard of the environment: its own key ring and its
 * `sts:<environment>:tokens:<shard>` audit stream.
 */
export function getTokenSignerStub(
  env: Env,
  config: StsConfig,
  shard: number
): DurableObjectStub<TokenSignerDO> {
  const namespace = scoped(config, env.STS_TOKEN_SIGNER_DO);
  return namespace.getByName(tokenSignerObjectName(config, shard));
}

/** The environment's service-token key set: one document of every shard's public keys. */
export function getTokenKeySetStub(
  env: Env,
  config: StsConfig,
  options?: DurableObjectNamespaceGetDurableObjectOptions
): DurableObjectStub<TokenKeySetDO> {
  const namespace = scoped(config, env.STS_TOKEN_KEY_SET_DO);
  return namespace.getByName(config.environment, options);
}

export function getTokenKeySetId(env: Env, config: StsConfig): DurableObjectId {
  return scoped(config, env.STS_TOKEN_KEY_SET_DO).idFromName(config.environment);
}
