// Usage: node deploy-identical-inputs.mjs <admitted> <dispatch> <newline-separated roots>
// Exit 0: identical (stdout: admitted SHA). Exit 1: differences (stderr: paths).
// Exit 2: invalid arguments, missing evidence or Git failure. Every root is mandatory:
// absence on one side is a difference; absence on both is a configuration error.
import { execFileSync } from 'node:child_process';

// The action verifies this checkout and changes into it before invoking us.
const trustedRoot = process.cwd();
const gitOptions = [
  '-c',
  `safe.directory=${trustedRoot}`,
  '--no-replace-objects',
  '--literal-pathspecs',
];

function git(...args) {
  return execFileSync('git', [...gitOptions, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

function compare(admitted, dispatch, paths) {
  if (!trustedRoot.startsWith('/') || trustedRoot.includes('*')) {
    throw new Error('Expected an absolute trusted checkout without wildcards');
  }
  const roots = paths
    .replace(/\n$/, '')
    .split('\n')
    .map(root => root.replace(/\/$/, ''));
  for (const root of roots) {
    if (
      root.trim() !== root ||
      /[\p{Cc}:*?[\]\\]/u.test(root) ||
      root.split('/').some(part => !part || part === '.' || part === '..')
    ) {
      throw new Error('Expected literal repository-relative input roots');
    }
  }
  for (const sha of [admitted, dispatch]) {
    if (!/^[0-9a-f]{40}$/.test(sha) || git('cat-file', '-t', sha) !== 'commit\n') {
      throw new Error('Expected full commit IDs');
    }
  }
  for (const root of roots) {
    if (
      !git('ls-tree', '-z', admitted, '--', root) &&
      !git('ls-tree', '-z', dispatch, '--', root)
    ) {
      throw new Error(`Missing input root: ${JSON.stringify(root)}`);
    }
  }

  // Compare tree entries (object IDs and modes), never checkout contents or rename similarity.
  const changed = git(
    'diff',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=none',
    '--name-only',
    '-z',
    admitted,
    dispatch,
    '--',
    ...roots
  );
  if (!changed) {
    console.log(admitted);
    return 0;
  }
  console.error(
    `Main dispatch ${dispatch} differs from admitted commit ${admitted} in these inputs:`
  );
  for (const path of changed.slice(0, -1).split('\0')) console.error('  %s', JSON.stringify(path));
  console.error(
    'Wait for an admitted main commit containing the same inputs, then dispatch again.'
  );
  return 1;
}

try {
  if (process.argv.length !== 5) throw new Error('Expected two commits and an input list');
  process.exitCode = compare(...process.argv.slice(2));
} catch (error) {
  console.error(
    'Input comparison failed: %s',
    error.status === undefined ? error.message : 'Git failed'
  );
  process.exitCode = 2;
}
