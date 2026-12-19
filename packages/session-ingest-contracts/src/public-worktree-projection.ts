export function projectKnownCloudAgentPath(
  path: string,
  publicDirectory: string
): string | undefined {
  const root =
    /^\/workspace\/(?:(?:[^/]+\/){1,2}(?:sessions|worktrees)\/(?:ses_|sess_|agent_|workspace_|worktree_)[^/]+|app)(?=\/|$)/.exec(
      path
    )?.[0];
  if (!root || path.split('/').includes('..')) return undefined;
  return publicDirectory + path.slice(root.length);
}

const PRIVATE_DIRECTORY_PATTERN =
  /^\/.*\/worktrees\/worktree_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKTREE_MARKER_PATTERN = /\/worktrees\/worktree_/i;

function isPrivateWorktreeDirectory(directory: unknown): directory is string {
  return typeof directory === 'string' && PRIVATE_DIRECTORY_PATTERN.test(directory);
}

function projectStrings(
  target: object,
  pattern: RegExp,
  minimumLength: number,
  replacement: string
): void {
  if (Array.isArray(target)) {
    const items: unknown[] = target;
    for (let index = 0; index < items.length; index += 1) {
      const current = items[index];
      if (typeof current === 'string') {
        if (current.length < minimumLength || !WORKTREE_MARKER_PATTERN.test(current)) continue;
        const replaced = current.replace(pattern, replacement);
        if (replaced !== current) items[index] = replaced;
      } else if (typeof current === 'object' && current !== null) {
        projectStrings(current, pattern, minimumLength, replacement);
      }
    }
    return;
  }

  for (const key in target) {
    if (!Object.hasOwn(target, key)) continue;
    const current = (target as Record<string, unknown>)[key];
    if (typeof current === 'string') {
      if (current.length < minimumLength || !WORKTREE_MARKER_PATTERN.test(current)) continue;
      const replaced = current.replace(pattern, replacement);
      if (replaced !== current) (target as Record<string, unknown>)[key] = replaced;
    } else if (typeof current === 'object' && current !== null) {
      projectStrings(current, pattern, minimumLength, replacement);
    }
  }
}

export function projectPrivateWorktreePaths<T extends object>(
  value: T,
  metadata: readonly unknown[],
  publicDirectory: string
): T {
  const privateDirectories = new Set<string>();
  const addDirectory = (directory: unknown) => {
    if (isPrivateWorktreeDirectory(directory)) privateDirectories.add(directory);
  };

  for (const info of metadata) {
    if (typeof info !== 'object' || info === null) continue;
    if ('directory' in info) addDirectory(info.directory);
    if (
      'role' in info &&
      info.role === 'assistant' &&
      'path' in info &&
      typeof info.path === 'object' &&
      info.path !== null
    ) {
      if ('cwd' in info.path) addDirectory(info.path.cwd);
      if ('root' in info.path) addDirectory(info.path.root);
    }
  }

  const projected = structuredClone(value);
  if (privateDirectories.size === 0) return projected;

  // The directory set is complete before the walk: escape every collected
  // directory once, combine them into one pattern with the longest directory
  // first, and reuse that pattern for the whole walk.
  const orderedDirectories = [...privateDirectories].sort((a, b) => b.length - a.length);
  const privatePattern = new RegExp(
    orderedDirectories.map(directory => directory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
    'gi'
  );
  // A string replacement treats `$` sequences specially, so escape them once
  // to keep the substituted public directory literal.
  const replacement = publicDirectory.split('$').join('$$');

  projectStrings(
    projected,
    privatePattern,
    orderedDirectories[orderedDirectories.length - 1]?.length ?? 0,
    replacement
  );
  return projected;
}
