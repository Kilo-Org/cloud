/**
 * The migration proxy's GitHub relay identities (services/github-relay): the read-only App its
 * installation-token mint serves, and the STS props caller whose policy holds the relay scopes.
 */

/** The props caller of the migration proxy's STS binding. */
export const MIGRATION_PROXY_WORKLOAD = 'migration-proxy';

export const MIGRATION_PROXY_GITHUB_MINT_PROOF = {
  path: '/migration-proxy/mint-proof',
  appId: '5952011',
  installationId: '186479258',
  repositoryId: 1145038391,
  assertionLifetimeSeconds: 60,
} as const;

export const MIGRATION_PROXY_GITHUB_MINT = {
  ...MIGRATION_PROXY_GITHUB_MINT_PROOF,
  path: '/migration-proxy/mint',
} as const;

export const MIGRATION_PROXY_GITHUB_PERMISSIONS = {
  contents: 'read',
  pull_requests: 'read',
} as const;
