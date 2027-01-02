import { WORKLOAD_HARDENED_GIT_CONFIG_ARGS } from './workload-identity.js';

/** LFS filter overrides that keep LFS from running on checkout or clean. */
export const GIT_LFS_DISABLE_ENTRIES = [
  ['filter.lfs.smudge', ''],
  ['filter.lfs.clean', ''],
  ['filter.lfs.process', ''],
  ['filter.lfs.required', 'false'],
] as const;

/** Git environment shared by builder, restore, and preparation paths. */
export const ISOLATED_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_LFS_SKIP_SMUDGE: '1',
} as const;

/**
 * Hardened Git `-c` flags that keep repository-local configuration inert and
 * disable LFS filters. Callers prepend pager/lock options for their path.
 */
export const ISOLATED_GIT_CONFIG_ARGS = [
  ...WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
  '-c',
  'core.attributesFile=/dev/null',
  ...GIT_LFS_DISABLE_ENTRIES.flatMap(([key, value]) => ['-c', `${key}=${value}`]),
] as const;

/**
 * Return a copy of `env` that disables system/global git config and every
 * git-lfs filter, preserving existing enumerated `GIT_CONFIG_*` slots (the
 * platform credential helper, useHttpPath, and personal signing) at their
 * original indices. Re-running it on an environment that already disables
 * git-lfs is a no-op beyond the fixed keys.
 */
export function withGitLfsDisabledEnv(env: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  const rawCount = env.GIT_CONFIG_COUNT;
  const parsedCount = rawCount !== undefined && /^\d+$/.test(rawCount) ? Number(rawCount) : 0;
  const count = Number.isSafeInteger(parsedCount) ? parsedCount : 0;
  const effective = new Map<string, string>();
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    if (key !== undefined) effective.set(key, env[`GIT_CONFIG_VALUE_${index}`] ?? '');
  }
  const missing = GIT_LFS_DISABLE_ENTRIES.filter(([key, value]) => effective.get(key) !== value);
  if (missing.length === 0) return result;
  // Append at the active count so indices stay contiguous. Slots at or above
  // the count are inactive by Git's contract and can be safely reused instead
  // of resurrecting them by raising the count past a stale key.
  let next = count;
  for (const [key, value] of missing) {
    result[`GIT_CONFIG_KEY_${next}`] = key;
    result[`GIT_CONFIG_VALUE_${next}`] = value;
    next += 1;
  }
  result.GIT_CONFIG_COUNT = String(next);
  return result;
}
