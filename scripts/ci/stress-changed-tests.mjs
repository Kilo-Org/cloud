#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { wiringSuiteParts } from '../ci-wiring-suites.mjs';
import { EXTRA_CLOSURES } from './run-packed-tests.mjs';
import { isMainModule } from '../validate.mjs';

export const DEFAULT_RUNS = 10;
export const DEFAULT_BUDGET_MS = 35_000;
export const DEFAULT_PER_RUN_TIMEOUT_MS = 180_000;
export const DEFAULT_LIMIT = 5;
export const SKIP_MESSAGE = 'No changed pure unit test files; skipping flake stress gate.';

const SCRIPT_ENTRY = {
  pattern: /^scripts\/(?:[^/]+\/)*[^/]+\.test\.mjs$/,
  workspaceDir: '.',
  packageName: null,
  config: null,
};

// Only verified workspaces with a single default Vitest (or node --test) runner are listed.
// apps/mobile is omitted until the workflow builds the harness-sdk dist its vitest config imports.
const WORKSPACE_ENTRIES = [
  {
    pattern: /^services\/sts\/test\/worker\/(?:[^/]+\/)*[^/]+\.test\.ts$/,
    workspaceDir: 'services/sts',
    packageName: 'cloudflare-sts',
    config: null,
  },
  {
    pattern: /^services\/sts\/test\/repo\/(?:[^/]+\/)*[^/]+\.test\.ts$/,
    workspaceDir: 'services/sts',
    packageName: 'cloudflare-sts',
    config: 'vitest.node.config.ts',
  },
  {
    pattern: /^services\/internal-read-proxy\/test\/worker\/(?:[^/]+\/)*[^/]+\.test\.ts$/,
    workspaceDir: 'services/internal-read-proxy',
    packageName: 'cloudflare-internal-read-proxy',
    config: null,
  },
  {
    pattern: /^packages\/app-shared\/src\/(?:[^/]+\/)*[^/]+\.test\.tsx?$/,
    workspaceDir: 'packages/app-shared',
    packageName: '@kilocode/app-shared',
    config: null,
  },
  {
    pattern: /^packages\/worker-utils\/src\/(?:[^/]+\/)*[^/]+\.test\.ts$/,
    workspaceDir: 'packages/worker-utils',
    packageName: '@kilocode/worker-utils',
    config: null,
  },
  {
    pattern: /^packages\/sts-contracts\/src\/(?:[^/]+\/)*[^/]+\.test\.ts$/,
    workspaceDir: 'packages/sts-contracts',
    packageName: '@kilocode/sts-contracts',
    config: null,
  },
  {
    pattern: /^packages\/uts-contracts\/src\/(?:[^/]+\/)*[^/]+\.test\.ts$/,
    workspaceDir: 'packages/uts-contracts',
    packageName: '@kilocode/uts-contracts',
    config: null,
  },
];

const RUNNER_ENTRIES = [SCRIPT_ENTRY, ...WORKSPACE_ENTRIES];

// DB, Postgres, E2E, Playwright, Docker, browser-ACL, migration and live suites
// need infrastructure or shared cluster roles and never run in this fast gate.
const DENIED_SEGMENT =
  /(?:^|[/._-])(?:db|database|postgres|postgresql|pg|pg\d+|e2e|integration|playwright|docker|migrations?|live|browser[-_]?acl)(?:[/._-]|$)/i;

// Pre-sharded ci-wiring suites run huge fixtures, need the wiring job's extra
// workspace installs, and already run across the eight ci-wiring shards.
const PRE_SHARDED_WIRING_SUITES = new Set(Object.keys(wiringSuiteParts));

const SHA_RE = /^[0-9a-f]{40}$/;

export function normalizeFilePath(file) {
  return String(file).trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

function entryForFile(file) {
  return RUNNER_ENTRIES.find(entry => entry.pattern.test(file));
}

export function isPureUnitTestFile(file) {
  const path = normalizeFilePath(file);
  if (path === '' || path.startsWith('/') || path.split('/').includes('..')) return false;
  if (DENIED_SEGMENT.test(path) || PRE_SHARDED_WIRING_SUITES.has(path)) return false;
  return entryForFile(path) !== undefined;
}

export function selectStressFiles(changedFiles, { limit = DEFAULT_LIMIT } = {}) {
  const selected = [];
  const seen = new Set();
  for (const raw of changedFiles) {
    if (typeof raw !== 'string') continue;
    const file = normalizeFilePath(raw);
    if (seen.has(file) || !isPureUnitTestFile(file)) continue;
    seen.add(file);
    selected.push(file);
    if (selected.length >= limit) break;
  }
  return selected;
}

export function installFiltersFor(selectedFiles) {
  if (selectedFiles.length === 0) return '';
  // Root script tests run under the root manifest's install, which does not
  // declare every workspace package they resolve (eas-cli, wrangler, jest,
  // workspace sources). Fall back to a full workspace install for them.
  if (selectedFiles.some(file => entryForFile(normalizeFilePath(file)) === SCRIPT_ENTRY)) return '';
  // pnpm only expands `...` transitively for package-name filters; a directory filter selects
  // just that project, leaving its workspace dependencies' own dependencies uninstalled.
  const filters = new Set(['{.}']);
  for (const raw of selectedFiles) {
    const entry = entryForFile(normalizeFilePath(raw));
    if (entry === undefined) continue;
    filters.add(`${entry.packageName}...`);
    for (const extra of EXTRA_CLOSURES[entry.packageName] ?? []) filters.add(extra);
  }
  return [...filters].map(filter => `--filter ${filter}`).join(' ');
}

export function resolveRunner(file, root = process.cwd()) {
  const path = normalizeFilePath(file);
  const entry = entryForFile(path);
  if (entry === undefined) throw new Error(`unsupported test file: ${path}`);
  if (entry === SCRIPT_ENTRY) {
    return { command: process.execPath, args: ['--test', path], cwd: root, env: {} };
  }
  const localFile = path.slice(`${entry.workspaceDir}/`.length);
  const args = ['--filter', entry.packageName, 'exec', 'vitest', 'run'];
  if (entry.config !== null) args.push('--config', entry.config);
  args.push(localFile);
  return { command: 'pnpm', args, cwd: root, env: {} };
}

export function gitChangedFiles(base, cwd = process.cwd()) {
  return execFileSync('git', ['diff', '--name-only', '--diff-filter=AMR', `${base}...HEAD`], {
    cwd,
    encoding: 'utf8',
  });
}

function formatFailure({ file, run, runs, status, signal, error, stdout, stderr }) {
  const reason = error?.code === 'ETIMEDOUT' ? 'timed out' : `exit ${status}`;
  const detail = signal ? `${reason}, signal ${signal}` : reason;
  return [
    `FLAKE ${file} failed on run ${run}/${runs} (${detail}):`,
    '--- stdout ---',
    stdout || '(empty)',
    '--- stderr ---',
    stderr || '(empty)',
    '',
  ].join('\n');
}

export function runStress({
  changedFiles,
  root = process.cwd(),
  runs = DEFAULT_RUNS,
  budgetMs = DEFAULT_BUDGET_MS,
  perRunTimeoutMs = Number(process.env.STRESS_PER_RUN_TIMEOUT_MS) || DEFAULT_PER_RUN_TIMEOUT_MS,
  limit = DEFAULT_LIMIT,
  spawn = spawnSync,
  now = () => Date.now(),
  stdout = process.stdout,
  resolve = file => resolveRunner(file, root),
}) {
  const selected = selectStressFiles(changedFiles, { limit });
  if (selected.length === 0) {
    stdout.write(`${SKIP_MESSAGE}\n`);
    return { exitCode: 0, results: [] };
  }
  const results = [];
  for (const file of selected) {
    const started = now();
    let completed = 0;
    let budgetReached = false;
    for (let run = 1; run <= runs; run++) {
      const elapsed = now() - started;
      if (completed > 0) {
        const avgRunMs = elapsed / completed;
        if (elapsed + avgRunMs * 1.5 > budgetMs) {
          budgetReached = true;
          break;
        }
      }
      const runner = resolve(file);
      const result = spawn(runner.command, runner.args, {
        cwd: runner.cwd,
        env: { ...process.env, ...runner.env, BLACKSMITH_TEST_SELECTION: '0' },
        encoding: 'utf8',
        timeout: Math.max(budgetMs, perRunTimeoutMs),
        maxBuffer: 16 * 1024 * 1024,
      });
      const failed = Boolean(result.error) || result.status !== 0 || Boolean(result.signal);
      if (failed) {
        stdout.write(
          formatFailure({
            file,
            run,
            runs,
            status: result.status,
            signal: result.signal,
            error: result.error,
            stdout: result.stdout,
            stderr: result.stderr,
          })
        );
        const failure = {
          file,
          ok: false,
          completed,
          runs,
          runNumber: run,
          status: result.status,
          signal: result.signal,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? '',
        };
        results.push(failure);
        return { exitCode: 1, results };
      }
      completed++;
    }
    if (completed === 0) {
      stdout.write(`FAIL ${file} could not complete a run within ${budgetMs} ms\n`);
      results.push({ file, ok: false, completed: 0, runs, budgetReached: true });
      return { exitCode: 1, results };
    }
    const stopped = budgetReached || completed < runs;
    const suffix = stopped ? ' (budget reached)' : '';
    stdout.write(`PASS ${completed}/${runs}${suffix} ${file}\n`);
    results.push({ file, ok: true, completed, runs, budgetReached: stopped });
  }
  return { exitCode: 0, results };
}

export function parseArgs(argv) {
  const options = {
    base: null,
    root: process.cwd(),
    runs: DEFAULT_RUNS,
    budgetMs: DEFAULT_BUDGET_MS,
    limit: DEFAULT_LIMIT,
    plan: false,
    githubOutput: null,
    files: [],
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') {
      options.files.push(...argv.slice(index + 1));
      break;
    }
    if (arg === '--plan') {
      options.plan = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const readValue = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      return value;
    };
    const readPositiveInt = () => {
      const value = Number(readValue());
      if (!Number.isInteger(value) || value < 1) throw new Error(`invalid value for ${arg}`);
      return value;
    };
    if (arg === '--base') options.base = readValue();
    else if (arg === '--root') options.root = readValue();
    else if (arg === '--runs') options.runs = readPositiveInt();
    else if (arg === '--budget-ms') options.budgetMs = readPositiveInt();
    else if (arg === '--limit') options.limit = readPositiveInt();
    else if (arg === '--github-output') options.githubOutput = readValue();
    else if (arg.startsWith('-')) throw new Error(`unknown argument: ${arg}`);
    else options.files.push(arg);
  }
  return options;
}

function changedFilesFor(options, deps) {
  if (options.files.length > 0) return options.files;
  if (options.base === null) throw new Error('pass changed files or --base <sha>');
  if (!SHA_RE.test(options.base)) throw new Error(`invalid base SHA: ${options.base}`);
  const git = deps.gitChangedFiles ?? gitChangedFiles;
  return git(options.base, options.root)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }
  if (options.help) {
    stdout.write(
      'Usage: stress-changed-tests.mjs [--base <sha> | <files...>] [--plan] [--runs N] [--budget-ms MS] [--limit N] [--github-output PATH]\n'
    );
    return 0;
  }
  let changedFiles;
  try {
    changedFiles = changedFilesFor(options, deps);
  } catch (error) {
    stderr.write(`stress-changed-tests: ${error.message}\n`);
    return 1;
  }
  const selected = selectStressFiles(changedFiles, { limit: options.limit });
  if (options.githubOutput !== null) {
    const lines = [`count=${selected.length}`, `install_filters=${installFiltersFor(selected)}`];
    writeFileSync(options.githubOutput, `${lines.join('\n')}\n`, { flag: 'a' });
  }
  if (options.plan) {
    if (selected.length === 0) stdout.write(`${SKIP_MESSAGE}\n`);
    else stdout.write(`${selected.join('\n')}\n`);
    return 0;
  }
  const result = runStress({
    changedFiles,
    root: options.root,
    runs: options.runs,
    budgetMs: options.budgetMs,
    limit: options.limit,
    spawn: deps.spawn,
    now: deps.now,
    stdout,
    resolve: deps.resolve,
  });
  return result.exitCode;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = main();
}
