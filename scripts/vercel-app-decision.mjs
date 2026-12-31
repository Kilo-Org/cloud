#!/usr/bin/env node
// Decide whether one Vercel app's build inputs changed between the commit that
// serves its environment and the release candidate.
//
// Prints one JSON document on stdout:
//   { "role": "app", "workspace": "apps/web", "deploy": true, "reason": "..." }
// and a human line on stderr. The decision always succeeds: every failure
// (unreadable diff, detector failure, unreadable selection) prints
// `deploy: true`, so a broken read costs a rebuild rather than a skipped one.
//
// Inputs are the attributes `scripts/affected-workspaces.mjs` resolves for CI —
// a file in the workspace, a relative reference into it, a dependency-manifest
// change whose closure reaches it, a root build input — plus the inputs the
// detector cannot see:
// - Markdown pages under apps/web: next.config.mjs compiles `*.md`/`*.mdx`
//   pages into routes, while the detector treats Markdown as documentation;
// - the root `.gitattributes`: the web checkout materializes LFS objects with
//   it, so a change can change the build;
// - the stage workflow and its CLI installer: they produce the staged
//   deployment for both apps, so a change to either can change the artifacts.
// A workspace whose own changes are all test files is not an input (its built
// output cannot change), unless something else selects it.
//
// Every diff runs with `--no-renames`, so both sides of a move count: a module
// moved out of an app still changes what that app builds.
//
// Usage: node scripts/vercel-app-decision.mjs --role <app|ai_gateway> \
//          --live <sha> --target <sha>
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMIT = /^[0-9a-f]{40}$/;
const DETECTOR = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
const ENV_CONFIG_CLI = fileURLToPath(new URL('../packages/env-config/src/cli.ts', import.meta.url));
const TSX_BIN = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));
const STAGE_WORKFLOWS = [
  '.github/workflows/stage-vercel-deployment.yml',
  '.github/workflows/install-vercel-cli.yml',
];

// Global paths that only affect CI checks and cache setup, never the inputs a
// Vercel app builds from. A diff made solely of these files does not need to
// stage either app even though the workspace detector widens to every workspace.
// Anything else, including mixed diffs, fails closed and stages.
const CI_ONLY_GLOBAL_PATHS = [
  '.github/workflows/ci.yml',
  '.github/actions/ci-tools/',
  '.github/actions/pnpm-store/',
  '.github/actions/ttsc-plugin-cache/',
  'scripts/affected-workspaces.mjs',
  'scripts/changed-dependencies.mjs',
  'scripts/build-key-inputs.mjs',
  'scripts/ttsc-plugin-key.mjs',
];

const isCiOnlyGlobalPath = path =>
  CI_ONLY_GLOBAL_PATHS.some(allowed =>
    allowed.endsWith('/') ? path.startsWith(allowed) : path === allowed
  );

/** Whether every path in the diff is an allowed CI-only global path. */
function ciOnlyGlobalDiff(cwd, live, target) {
  const paths = git(cwd, 'diff', '--no-renames', '--name-only', live, target)
    .split('\n')
    .filter(Boolean);
  return paths.length > 0 && paths.every(isCiOnlyGlobalPath);
}

const ROLES = {
  app: {
    workspace: 'apps/web',
    envConfigTarget: 'vercel:kilocode-app',
    extra: [
      ['Markdown page under apps/web', [':(glob)apps/web/**/*.md', ':(glob)apps/web/**/*.mdx']],
      ['root .gitattributes', ['.gitattributes']],
      ['staged Vercel deployment workflow', STAGE_WORKFLOWS],
    ],
  },
  ai_gateway: {
    workspace: 'apps/ai-gateway',
    envConfigTarget: 'vercel:kilocode-ai-gateway',
    extra: [['staged Vercel deployment workflow', STAGE_WORKFLOWS]],
  },
};

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** The first changed path among the role's extra inputs, or ''. */
function extraInput(cwd, live, target, pathspecs) {
  return (
    git(cwd, 'diff', '--no-renames', '--name-only', live, target, '--', ...pathspecs)
      .split('\n')
      .filter(Boolean)[0] ?? ''
  );
}

/**
 * Computes the resolved production env-var SHA-256 for `targetId` at commit `rev` by reading raw
 * regular-file Git blobs under `config/env` (immune to `.gitattributes` `export-ignore` and
 * rejecting symlinks or special Git entries). Returns null if `config/env` does not exist at `rev`.
 */
function hashEnvConfigTargetAtRev(cwd, rev, targetId) {
  const rawTree = execFileSync('git', ['ls-tree', '-r', '-z', rev, '--', 'config/env'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const entries = rawTree.split('\0').filter(Boolean);
  if (entries.length === 0) return null;

  const tmp = mkdtempSync(join(tmpdir(), 'vercel-env-hash-'));
  try {
    for (const entry of entries) {
      const tabIdx = entry.indexOf('\t');
      if (tabIdx === -1) throw new Error('Malformed git ls-tree entry');
      const [mode, type, oid] = entry.slice(0, tabIdx).split(' ');
      const relPath = entry.slice(tabIdx + 1);
      if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
        throw new Error(`Unsupported Git entry mode '${mode}' at '${relPath}'`);
      }
      const norm = normalize(relPath);
      if (norm.startsWith('..') || norm.startsWith(sep)) {
        throw new Error(`Unsafe manifest path '${relPath}'`);
      }
      const dest = join(tmp, norm);
      mkdirSync(dirname(dest), { recursive: true });
      const blob = execFileSync('git', ['cat-file', 'blob', oid], {
        cwd,
        maxBuffer: 16 * 1024 * 1024,
      });
      writeFileSync(dest, blob);
    }

    const manifestDir = join(tmp, 'config', 'env');
    if (!existsSync(manifestDir)) return null;
    const digest = execFileSync(
      TSX_BIN,
      [
        ENV_CONFIG_CLI,
        'hash-target',
        '--allow-missing',
        '--repo-root',
        tmp,
        '--manifest',
        manifestDir,
        '--target',
        targetId,
      ],
      { encoding: 'utf8', maxBuffer: 1024 * 1024 }
    ).trim();
    return digest === 'absent' ? null : digest;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The detector's selection for `live..HEAD` in `cwd`, or null. */
function detect(cwd, live) {
  const stdout = execFileSync(process.execPath, [DETECTOR, live], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  for (const line of stdout.trim().split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The decision for one app. `cwd` is a checkout whose HEAD is the candidate and
 * whose full history includes `live`.
 */
export function decide({ role, live, target, cwd = process.cwd() }) {
  const spec = ROLES[role];
  const stage = reason => ({ role, workspace: spec?.workspace ?? '', deploy: true, reason });
  const skip = reason => ({ role, workspace: spec?.workspace ?? '', deploy: false, reason });
  if (!spec) return { role, workspace: '', deploy: true, reason: 'unknown-role' };

  if (!COMMIT.test(String(target))) return stage('target commit is not a SHA');
  if (!live) return stage('no serving commit');
  if (!COMMIT.test(String(live))) return stage('serving commit is not a SHA');
  if (live === target) return skip(`inputs unchanged since ${live}`);

  for (const [name, pathspecs] of spec.extra) {
    let path = '';
    try {
      path = extraInput(cwd, live, target, pathspecs);
    } catch (error) {
      return stage(`${name}: diff failed (${error?.message ?? error})`);
    }
    if (path) return stage(`${name}: \`${path}\``);
  }

  // If centralized env-config changed between live and target, compare this app's resolved
  // production env var digest so var-only PRs rebuild ONLY the affected Vercel app(s).
  let envConfigChanged = '';
  try {
    envConfigChanged = extraInput(cwd, live, target, ['config/env']);
  } catch (error) {
    return stage(`env-config diff failed (${error?.message ?? error})`);
  }
  if (envConfigChanged && spec.envConfigTarget) {
    try {
      const liveHash = hashEnvConfigTargetAtRev(cwd, live, spec.envConfigTarget);
      const targetHash = hashEnvConfigTargetAtRev(cwd, target, spec.envConfigTarget);
      if (liveHash !== targetHash) {
        return stage(`env-config production vars changed for ${spec.envConfigTarget}`);
      }
    } catch (error) {
      return stage(`env-config hash check failed (${error?.message ?? error})`);
    }
  }

  let selection;
  try {
    selection = detect(cwd, live);
  } catch (error) {
    return stage(`workspace detector failed (${error?.message ?? error})`);
  }
  if (!selection) return stage('workspace detector printed no selection');
  if (selection.base_valid !== true) {
    return stage('workspace detector could not read the serving commit');
  }
  if (selection.full !== false) {
    try {
      if (ciOnlyGlobalDiff(cwd, live, target)) {
        return skip(`only CI-only global paths changed since ${live}`);
      }
    } catch (error) {
      return stage(`CI-only path diff failed (${error?.message ?? error})`);
    }
    return stage(
      `workspace detector widened (${(selection.reasons ?? []).slice(0, 3).join('; ') || 'no attribution'})`
    );
  }

  const dirs = Array.isArray(selection.dirs) ? selection.dirs : [];
  if (!dirs.includes(spec.workspace)) return skip(`inputs unchanged since ${live}`);
  const ownTestOnly = Array.isArray(selection.own_test_only_dirs)
    ? selection.own_test_only_dirs
    : [];
  if (ownTestOnly.includes(spec.workspace)) {
    return skip(`only tests changed in ${spec.workspace}`);
  }
  return stage(`inputs changed in ${spec.workspace}`);
}

function main(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (!argv[index].startsWith('--')) continue;
    const name = argv[index].slice(2);
    const value = argv[index + 1];
    if (value !== undefined && !value.startsWith('--')) {
      options[name] = value;
      index += 1;
    }
  }
  if (!options.role) {
    console.error(
      'usage: vercel-app-decision.mjs --role <app|ai_gateway> --live <sha> --target <sha>'
    );
    return 2;
  }

  const decision = decide({
    role: options.role,
    live: options.live ?? '',
    target: options.target ?? '',
  });
  console.error(
    `${decision.workspace}: ${decision.deploy ? 'stage' : 'skip'} (${decision.reason})`
  );
  process.stdout.write(`${JSON.stringify(decision)}\n`);
  return 0;
}

// A checkout reached through a symlink has a different argv path from the
// module's real path; compare the real paths so the script still runs.
const real = path => {
  try {
    return realpathSync(path);
  } catch {
    return '';
  }
};
if (real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
