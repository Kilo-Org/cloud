/**
 * Every repository path whose change can change the published Cloud Agent
 * runtime (control bundles, runtime helpers, runtime base recipe, target
 * catalog, pinned CLI/wrapper inputs, and publisher scripts). This is the
 * single source of truth for:
 * - `runtime-publication-need.mjs` (decides whether a main push must publish), and
 * - `resolve-runtime-source-sha.mjs` (finds the exact published runtime commit a
 *   deployment uses for its handoff key).
 *
 * Each entry is a repository-relative file or directory prefix. Git treats
 * them as pathspecs and `isRuntimeInputPath` treats directory entries as a
 * recursive prefix. Broad directory entries are intentional: the wrapper
 * bundles its sources and `src/shared` transitively, so a future imported file
 * must be covered without touching this list.
 */
export const RUNTIME_TARGET_CATALOG_PATH = 'services/cloud-agent-next/runtime-targets.json';

export const RUNTIME_INPUT_PATHS = Object.freeze([
  'services/cloud-agent-next/Dockerfile.containers.runtime-free',
  RUNTIME_TARGET_CATALOG_PATH,
  'services/cloud-agent-next/package.json',
  'services/cloud-agent-next/wrapper',
  'services/cloud-agent-next/scripts',
  'services/cloud-agent-next/src/shared',
  'services/cloud-agent-next/src/sandbox-control',
  'packages/sandbox-sdk/src/sandbox-v1-contracts.ts',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package.json',
  'patches',
  '.github/workflows/cloud-agent-runtime-publish.yml',
]);

export function isRuntimeInputPath(file) {
  if (typeof file !== 'string') return false;
  return RUNTIME_INPUT_PATHS.some(path => file === path || file.startsWith(path + '/'));
}
