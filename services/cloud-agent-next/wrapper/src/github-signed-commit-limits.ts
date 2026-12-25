/**
 * Mirrors MAX_GITHUB_LEGACY_GRAPHQL_BYTES in @kilocode/worker-utils/scm-capability-contract.
 * The isolated wrapper bundle cannot resolve worker-utils values, so a parity test enforces
 * equality instead of importing it here. Kept in a dependency-free leaf module so the parity
 * test can read the runtime value without pulling the wrapper's Bun-only dependency graph into
 * the cloud-agent-next typecheck program.
 */
export const MAX_SIGNED_COMMIT_GRAPHQL_BYTES = 6 * 1024 * 1024;
