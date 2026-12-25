/**
 * Canonical Durable Object topology for the STS Worker.
 *
 * `wrangler.jsonc` (production and `local`) and `wrangler.test.jsonc` mirror these bindings and
 * migrations; `test/repo/wrangler-topology.test.ts` fails if any config drifts.
 */
export const DURABLE_OBJECT_BINDINGS = [
  { name: 'STS_BUNDLE_DO', class_name: 'BundleDO' },
  { name: 'STS_REFRESHER_DO', class_name: 'RefresherDO' },
  { name: 'STS_SIGNER_DO', class_name: 'SignerDO' },
  { name: 'STS_DENIAL_DO', class_name: 'DenialDO' },
  { name: 'STS_TOKEN_SIGNER_DO', class_name: 'TokenSignerDO' },
  { name: 'STS_TOKEN_KEY_SET_DO', class_name: 'TokenKeySetDO' },
  { name: 'STS_DEPLOY_TOKEN_DO', class_name: 'DeployTokenDO' },
  { name: 'STS_GITHUB_APP_TOKEN_DO', class_name: 'GithubAppTokenDO' },
  { name: 'STS_DB_MIGRATION_LEASE_DO', class_name: 'DbMigrationLeaseDO' },
  { name: 'STS_SECRET_CRUD_DO', class_name: 'SecretCrudDO' },
];

export const DURABLE_OBJECT_MIGRATIONS = [
  { tag: 'v1', new_sqlite_classes: ['BundleDO', 'RefresherDO', 'SignerDO'] },
  { tag: 'v2', new_sqlite_classes: ['DenialDO'] },
  { tag: 'v3', new_sqlite_classes: ['TokenSignerDO'] },
  { tag: 'v4', new_sqlite_classes: ['LeaseDO'] },
  { tag: 'v5', new_sqlite_classes: ['DeployTokenDO'] },
  { tag: 'v6', new_sqlite_classes: ['TokenKeySetDO'] },
  { tag: 'v7', new_sqlite_classes: ['GithubAppTokenDO'] },
  { tag: 'v8', new_sqlite_classes: ['DbMigrationLeaseDO'] },
  { tag: 'v9', deleted_classes: ['LeaseDO'] },
  { tag: 'v10', new_sqlite_classes: ['SecretCrudDO'] },
];
