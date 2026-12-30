import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { RUNTIME_INPUT_PATHS } from './runtime-input-paths.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const gitFailure = (message, result) => {
  const status = result?.status;
  const detail = typeof status === 'number' ? ` (git exited ${status})` : '';
  return new Error(message + detail);
};

function runGit(repo, args, message) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) throw gitFailure(message, result);
  return result.stdout;
}

/**
 * Resolve the exact runtime-source commit for `sourceSha`: the last commit in
 * its history that touched any runtime input path. The result must be an
 * ancestor of `sourceSha` with byte-identical runtime inputs (tree comparison,
 * no renames). Any missing history, shallow clone, or non-empty runtime diff
 * fails closed instead of returning a stale or unverified runtime SHA.
 */
export function resolveRuntimeSourceSha({ repo = process.cwd(), sourceSha, git = runGit }) {
  if (!shaPattern.test(sourceSha ?? ''))
    throw new Error('Runtime source resolution requires an exact 40-hex commit SHA');
  const top = git(
    repo,
    ['rev-parse', '--show-toplevel'],
    'Could not read git repository root'
  ).trim();
  const shallow = git(top, ['rev-parse', '--is-shallow-repository'], 'Could not read git history');
  if (shallow.trim() !== 'false')
    throw new Error('Runtime source resolution requires complete git history (not shallow)');
  const resolved = git(
    top,
    ['rev-parse', '--verify', `${sourceSha}^{commit}`],
    'Runtime source commit is unavailable in this checkout'
  ).trim();
  if (resolved !== sourceSha)
    throw new Error('Runtime source resolution requires the exact commit object');
  const candidate = git(
    top,
    ['log', '-1', '--format=%H', '--full-history', sourceSha, '--', ...RUNTIME_INPUT_PATHS],
    'Could not read runtime input history'
  ).trim();
  if (!shaPattern.test(candidate))
    throw new Error('No runtime input commit exists in the history of ' + sourceSha);
  assertRuntimeSourceCandidate({ repo: top, sourceSha, runtimeSourceSha: candidate });
  return candidate;
}

/** Verify the selected runtime source commit is an ancestor with identical runtime inputs. */
export function assertRuntimeSourceCandidate({
  repo = process.cwd(),
  sourceSha,
  runtimeSourceSha,
}) {
  if (!shaPattern.test(runtimeSourceSha ?? ''))
    throw new Error('Runtime source candidate must be an exact 40-hex commit SHA');
  const root = spawnSync('git', ['-C', repo, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (root.error || root.status !== 0) throw gitFailure('Could not read git repository root', root);
  const top = root.stdout.trim();
  const ancestor = spawnSync(
    'git',
    ['-C', top, 'merge-base', '--is-ancestor', runtimeSourceSha, sourceSha],
    { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] }
  );
  if (ancestor.error || ancestor.status !== 0)
    throw gitFailure(
      `Runtime source ${runtimeSourceSha} is not an ancestor of ${sourceSha}`,
      ancestor
    );
  const diff = spawnSync(
    'git',
    [
      '-C',
      top,
      'diff',
      '--quiet',
      '--no-renames',
      runtimeSourceSha,
      sourceSha,
      '--',
      ...RUNTIME_INPUT_PATHS,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] }
  );
  if (diff.error || diff.status !== 0)
    throw gitFailure(`Runtime inputs differ between ${runtimeSourceSha} and ${sourceSha}`, diff);
  return runtimeSourceSha;
}

function parseArgs(argv) {
  let repo = process.cwd();
  let sourceSha;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--repo') {
      repo = argv[++index];
      if (!repo) throw new Error('--repo requires a directory');
    } else if (arg.startsWith('--')) {
      throw new Error('Unknown option ' + arg);
    } else if (sourceSha === undefined) {
      sourceSha = arg;
    } else {
      throw new Error('Unexpected argument ' + arg);
    }
  }
  return { repo, sourceSha };
}

function main() {
  const { repo, sourceSha } = parseArgs(process.argv.slice(2));
  console.log(resolveRuntimeSourceSha({ repo, sourceSha }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
