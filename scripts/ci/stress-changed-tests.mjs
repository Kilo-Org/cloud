#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export const DEFAULT_RUNS = 10;
export const DEFAULT_BUDGET_MS = 35_000;
export const DEFAULT_LIMIT = 5;
export const SKIP_MESSAGE = 'No changed pure unit test files; skipping flake stress gate.';

const ALLOWED_PATTERNS = [
  /^scripts\/(?:[^/]+\/)*[^/]+\.test\.mjs$/,
  /^packages\/(?:[^/]+\/)*[^/]+\.test\.tsx?$/,
  /^services\/(?:[^/]+\/)*[^/]+\.test\.tsx?$/,
  /^apps\/mobile\/(?:[^/]+\/)*[^/]+\.test\.tsx?$/,
  /^apps\/web\/(?:[^/]+\/)*[^/]+\.test\.tsx?$/,
];

// DB, Postgres, E2E, Playwright, Docker, browser-ACL, migration and live suites
// need infrastructure or shared cluster roles and never run in this fast gate.
const DENIED_SEGMENT =
  /(?:^|[/._-])(?:db|database|postgres|postgresql|pg|pg\d+|e2e|integration|playwright|docker|migrations?|live|browser[-_]?acl)(?:[/._-]|$)/i;

const SHA_RE = /^[0-9a-f]{40}$/;

export function normalizeFilePath(file) {
  return String(file).trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isPureUnitTestFile(file) {
  const path = normalizeFilePath(file);
  if (path === '' || path.startsWith('/') || path.split('/').includes('..')) return false;
  if (DENIED_SEGMENT.test(path)) return false;
  return ALLOWED_PATTERNS.some(pattern => pattern.test(path));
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

export function needsInstall(file) {
  return !normalizeFilePath(file).startsWith('scripts/');
}

function nearestPackageDir(file, root) {
  let dir = dirname(join(root, file));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir || dir === root) return root;
    dir = parent;
  }
}

export function resolveRunner(file, root = process.cwd()) {
  const path = normalizeFilePath(file);
  if (path.startsWith('scripts/')) {
    return { command: process.execPath, args: ['--test', path], cwd: root, env: {} };
  }
  const packageDir = nearestPackageDir(path, root);
  const localFile = relative(packageDir, join(root, path)).split(sep).join('/');
  if (packageDir === join(root, 'apps/web')) {
    return {
      command: 'pnpm',
      args: ['exec', 'jest', localFile],
      cwd: packageDir,
      env: { NODE_ENV: 'test' },
    };
  }
  const args = ['exec', 'vitest', 'run'];
  if (
    existsSync(join(packageDir, 'vitest.node.config.ts')) &&
    /^test\/(?:repo|runtime)\//.test(localFile)
  ) {
    args.push('--config', 'vitest.node.config.ts');
  }
  args.push(localFile);
  return { command: 'pnpm', args, cwd: packageDir, env: {} };
}

export function gitChangedFiles(base, cwd = process.cwd()) {
  return execFileSync('git', ['diff', '--name-only', '--diff-filter=AM', `${base}...HEAD`], {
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
    for (let run = 1; run <= runs; run++) {
      const elapsed = now() - started;
      if (completed > 0 && elapsed >= budgetMs) break;
      const runner = resolve(file);
      const timeout = Math.max(1, budgetMs - elapsed);
      const result = spawn(runner.command, runner.args, {
        cwd: runner.cwd,
        env: { ...process.env, ...runner.env },
        encoding: 'utf8',
        timeout,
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
    const elapsed = now() - started;
    if (completed === 0) {
      stdout.write(`FAIL ${file} could not complete a run within ${budgetMs} ms\n`);
      results.push({ file, ok: false, completed: 0, runs, budgetReached: true });
      return { exitCode: 1, results };
    }
    const suffix = completed < runs ? ` (${(elapsed / 1000).toFixed(1)}s per-file budget)` : '';
    stdout.write(`PASS ${completed}/${runs}${suffix} ${file}\n`);
    results.push({ file, ok: true, completed, runs, budgetReached: completed < runs });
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
    const lines = [`count=${selected.length}`, `needs_install=${selected.some(needsInstall)}`];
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

if (import.meta.main) {
  process.exitCode = main();
}
